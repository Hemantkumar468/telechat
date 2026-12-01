const express = require('express');
const mongoose = require('mongoose');
const Group = require('../models/Group');
const Message = require('../models/Message');
const User = require('../models/User');
const {
  getGroupRoomName,
  getMemberEntry,
  assertGroupMember,
  assertGroupAdmin,
  populateRawGroupById,
  sanitizeGroupForViewer,
  emitSanitizedGroupEvent,
  resolveValidNewMembers,
  createSystemMessageAndEmit,
} = require('../utils/groupHelpers');
const { getBlockedUserIdsFor } = require('../utils/relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const { hydrateAvatarUrls, hydrateMessagesList } = require('../utils/s3Media');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const assertValidObjectId = (id, label = 'ID') => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw createHttpError(
      400,
      `The ${label} looks wrong. Please try again.`,
      ERROR_CODES.VALIDATION_ERROR
    );
  }
};

const validateGroupAvatar = (avatar) => {
  if (avatar === undefined) return undefined;
  if (typeof avatar !== 'string') {
    throw createHttpError(400, 'Please enter a valid photo link.', ERROR_CODES.VALIDATION_ERROR);
  }
  const trimmed = avatar.trim();
  if (!trimmed) return '';
  if (trimmed.length > 500 || !/^https?:\/\//i.test(trimmed)) {
    throw createHttpError(400, 'Please enter a valid web link starting with http or https.', ERROR_CODES.VALIDATION_ERROR);
  }
  return trimmed;
};

// @route   POST /api/groups
// @desc    Creates a new group (creator becomes admin; memberIds must be accepted contacts)
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const myId = req.user._id.toString();
    const { name, description = '', avatar = '', memberIds = [] } = req.body || {};

    if (typeof name !== 'string' || !name.trim()) {
      throw createHttpError(400, 'Please enter a group name.', ERROR_CODES.VALIDATION_ERROR);
    }
    const trimmedName = name.trim();
    if (trimmedName.length > Group.MAX_GROUP_NAME_LENGTH) {
      throw createHttpError(
        400,
        `Group name cannot be longer than ${Group.MAX_GROUP_NAME_LENGTH} characters.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    if (typeof description !== 'string') {
      throw createHttpError(400, 'Please enter a valid description.', ERROR_CODES.VALIDATION_ERROR);
    }
    const trimmedDescription = description.trim();
    if (trimmedDescription.length > Group.MAX_GROUP_DESCRIPTION_LENGTH) {
      throw createHttpError(
        400,
        `Group description cannot be longer than ${Group.MAX_GROUP_DESCRIPTION_LENGTH} characters.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const validatedAvatar = validateGroupAvatar(avatar) ?? '';

    if (!Array.isArray(memberIds)) {
      throw createHttpError(
        400,
        'Please pick the contacts you want to add.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const validMemberIds = await resolveValidNewMembers(myId, memberIds, new Set(), myId);

    if (1 + validMemberIds.length > Group.MAX_GROUP_MEMBERS) {
      throw createHttpError(
        400,
        `A group can have at most ${Group.MAX_GROUP_MEMBERS} members.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const now = new Date();
    const members = [
      { user: req.user._id, role: 'admin', joinedAt: now },
      ...validMemberIds.map((uid) => ({
        user: uid,
        role: 'member',
        joinedAt: now,
      })),
    ];

    const group = await Group.create({
      name: trimmedName,
      description: trimmedDescription,
      avatar: validatedAvatar,
      members,
      createdBy: req.user._id,
    });

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);

    // Join all connected sockets of every member to the new group room live
    if (io) {
      const allMemberIds = [myId, ...validMemberIds];
      await Promise.all(allMemberIds.map((uid) => io.in(uid).socketsJoin(roomName)));
    }

    const lastMessage = await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} created the group`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const rawGroupWithMeta = { ...rawGroup, lastMessage };
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedForCreator = await sanitizeGroupForViewer(
      rawGroupWithMeta,
      req.user._id,
      viewerPrivacy
    );

    if (io) {
      await emitSanitizedGroupEvent(io, rawGroupWithMeta, 'group:created', (g) => ({
        group: g,
      }));
    }

    res.status(201).json({
      success: true,
      group: sanitizedForCreator,
    });
  })
);

// @route   GET /api/groups
// @desc    Lists all groups the logged-in user belongs to, with lastMessage sorted newest first
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const groups = await Group.find({ 'members.user': req.user._id })
      .populate('members.user', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate('createdBy', 'name username bio email avatar avatarKey lastSeen settings')
      .lean();

    if (groups.length === 0) {
      return res.status(200).json({ success: true, groups: [] });
    }

    const groupIds = groups.map((g) => g._id);

    const lastMessagesAgg = await Message.aggregate([
      { $match: { group: { $in: groupIds } } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $group: { _id: '$group', lastMessage: { $first: '$$ROOT' } } },
    ]);

    const lastDocs = lastMessagesAgg.map((item) => item.lastMessage);
    await User.populate(lastDocs, {
      path: 'sender',
      select: 'name username bio email avatar avatarKey lastSeen settings',
    });

    const lastMessageByGroupId = new Map();
    lastMessagesAgg.forEach((item) => {
      lastMessageByGroupId.set(item._id.toString(), item.lastMessage);
    });

    const enrichedGroups = groups
      .map((group) => ({
        ...group,
        lastMessage: lastMessageByGroupId.get(group._id.toString()) || null,
      }))
      .sort((a, b) => {
        const aTime = new Date(a.lastMessage?.createdAt || a.createdAt).getTime();
        const bTime = new Date(b.lastMessage?.createdAt || b.createdAt).getTime();
        return bTime - aTime;
      });

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const visibleGroups = await Promise.all(
      enrichedGroups.map((g) => sanitizeGroupForViewer(g, req.user._id, viewerPrivacy))
    );

    res.status(200).json({
      success: true,
      groups: visibleGroups,
    });
  })
);

// @route   GET /api/groups/:id
// @desc    Returns group details and populated member list (members only)
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    await assertGroupMember(id, req.user._id);
    const rawGroup = await populateRawGroupById(id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   PATCH /api/groups/:id
// @desc    Renames or edits group description/avatar (admin only)
router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const { name, description, avatar } = req.body || {};

    let hasUpdates = false;
    const prevName = group.name;

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        throw createHttpError(
          400,
          'Group name cannot be empty.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      const trimmedName = name.trim();
      if (trimmedName.length > Group.MAX_GROUP_NAME_LENGTH) {
        throw createHttpError(
          400,
          `Group name cannot be longer than ${Group.MAX_GROUP_NAME_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      group.name = trimmedName;
      hasUpdates = true;
    }

    if (description !== undefined) {
      if (typeof description !== 'string') {
        throw createHttpError(
          400,
          'Please enter a valid description.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      const trimmedDesc = description.trim();
      if (trimmedDesc.length > Group.MAX_GROUP_DESCRIPTION_LENGTH) {
        throw createHttpError(
          400,
          `Group description cannot be longer than ${Group.MAX_GROUP_DESCRIPTION_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      group.description = trimmedDesc;
      hasUpdates = true;
    }

    if (avatar !== undefined) {
      group.avatar = validateGroupAvatar(avatar);
      hasUpdates = true;
    }

    if (!hasUpdates) {
      throw createHttpError(
        400,
        'Please change a name, description, or photo before saving.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    await group.save();

    const io = req.app.get('io');
    if (name !== undefined && group.name !== prevName) {
      await createSystemMessageAndEmit(
        io,
        group._id,
        req.user._id,
        `${req.user.name} renamed the group to "${group.name}"`
      );
    }

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io) {
      await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
        group: g,
      }));
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/members
// @desc    Adds accepted contacts to the group (admin only)
router.post(
  '/:id/members',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);

    const rawMemberIds = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds
      : req.body?.userId
      ? [req.body.userId]
      : null;

    if (!rawMemberIds) {
      throw createHttpError(
        400,
        'Please select at least one contact to add.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const existingMemberSet = new Set(
      group.members.map((m) => m.user.toString())
    );

    const newIds = await resolveValidNewMembers(
      myId,
      rawMemberIds,
      existingMemberSet,
      group.createdBy
    );

    if (newIds.length === 0) {
      throw createHttpError(
        400,
        'These contacts are already in the group.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    if (group.members.length + newIds.length > Group.MAX_GROUP_MEMBERS) {
      throw createHttpError(
        400,
        `A group can have at most ${Group.MAX_GROUP_MEMBERS} members.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const now = new Date();
    newIds.forEach((uid) => {
      group.members.push({ user: uid, role: 'member', joinedAt: now });
    });

    await group.save();

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);

    if (io) {
      await Promise.all(newIds.map((uid) => io.in(uid).socketsJoin(roomName)));
    }

    const addedUsers = await User.find({ _id: { $in: newIds } })
      .select('name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();
    const addedNames = addedUsers.map((u) => u.name).join(', ');

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} added ${addedNames}`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io) {
      const addedSet = new Set(newIds.map((uid) => uid.toString()));
      await emitSanitizedGroupEvent(io, rawGroup, 'group:member:added', (g) => ({
        groupId: id,
        addedUsers: (g.members || [])
          .map((m) => m.user)
          .filter((u) => u && addedSet.has(u._id.toString())),
        group: g,
      }));
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   DELETE /api/groups/:id/members/:userId
// @desc    Removes a member from the group (admin only)
router.delete(
  '/:id/members/:userId',
  asyncHandler(async (req, res) => {
    const { id, userId } = req.params;
    const myId = req.user._id.toString();

    assertValidObjectId(id, 'group ID');
    assertValidObjectId(userId, 'user ID');

    const { group } = await assertGroupAdmin(id, req.user._id);

    if (userId === myId) {
      throw createHttpError(
        400,
        'Use the Leave Group button to exit this group.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const targetEntry = getMemberEntry(group, userId);
    if (!targetEntry) {
      throw createHttpError(404, 'This person is not in the group.', ERROR_CODES.USER_NOT_FOUND);
    }

    group.members = group.members.filter((m) => m.user.toString() !== userId);
    await group.save();

    const removedUser = await User.findById(userId).select('name').lean();
    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} removed ${removedUser?.name || 'a member'}`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io) {
      // Emit privacy-filtered group updates before evicting removed user from the room
      await emitSanitizedGroupEvent(
        io,
        rawGroup,
        'group:member:removed',
        (g) => ({
          groupId: id,
          userId,
          removedBy: myId,
          group: g,
        }),
        [userId]
      );
      await io.in(userId).socketsLeave(roomName);
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/leave
// @desc    Leaves the group; promotes oldest member if last admin leaves, or deletes if empty
router.post(
  '/:id/leave',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();

    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupMember(id, req.user._id);

    group.members = group.members.filter((m) => m.user.toString() !== myId);

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);

    // If no members remain, delete the group and its messages
    if (group.members.length === 0) {
      await Promise.all([
        Group.deleteOne({ _id: id }),
        Message.deleteMany({ group: id }),
      ]);

      if (io) {
        io.to(roomName).to(myId).emit('group:member:removed', {
          groupId: id,
          userId: myId,
          left: true,
          groupDeleted: true,
        });
        await io.in(myId).socketsLeave(roomName);
      }

      return res.status(200).json({
        success: true,
        groupDeleted: true,
        message: 'You left and the empty group was deleted',
      });
    }

    // If the last admin left, promote the oldest remaining member to admin
    let promotedAdminId = null;
    const hasAdmin = group.members.some((m) => m.role === 'admin');
    if (!hasAdmin) {
      let oldestMember = group.members[0];
      for (const candidate of group.members) {
        if (new Date(candidate.joinedAt).getTime() < new Date(oldestMember.joinedAt).getTime()) {
          oldestMember = candidate;
        }
      }
      oldestMember.role = 'admin';
      promotedAdminId = oldestMember.user.toString();
    }

    await group.save();

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} left the group`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io) {
      await emitSanitizedGroupEvent(
        io,
        rawGroup,
        'group:member:removed',
        (g) => ({
          groupId: id,
          userId: myId,
          left: true,
          promotedAdminId,
          group: g,
        }),
        [myId]
      );
      await io.in(myId).socketsLeave(roomName);

      if (promotedAdminId) {
        await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
          group: g,
        }));
      }
    }

    res.status(200).json({
      success: true,
      groupDeleted: false,
      promotedAdminId,
      group: sanitizedGroup,
    });
  })
);

// @route   PATCH /api/groups/:id/admins/:userId
// @desc    Promotes a member to admin or demotes an admin to member (admin only)
router.patch(
  '/:id/admins/:userId',
  asyncHandler(async (req, res) => {
    const { id, userId } = req.params;

    assertValidObjectId(id, 'group ID');
    assertValidObjectId(userId, 'user ID');

    const { group } = await assertGroupAdmin(id, req.user._id);

    const targetEntry = getMemberEntry(group, userId);
    if (!targetEntry) {
      throw createHttpError(404, 'This person is not in the group.', ERROR_CODES.USER_NOT_FOUND);
    }

    let nextRole;
    if (req.body?.role === 'admin' || req.body?.role === 'member') {
      nextRole = req.body.role;
    } else if (typeof req.body?.isAdmin === 'boolean') {
      nextRole = req.body.isAdmin ? 'admin' : 'member';
    } else {
      nextRole = targetEntry.role === 'admin' ? 'member' : 'admin';
    }

    if (nextRole === targetEntry.role) {
      const currentRaw = await populateRawGroupById(group._id);
      const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
      const sanitizedCurrent = await sanitizeGroupForViewer(
        currentRaw,
        req.user._id,
        viewerPrivacy
      );
      return res.status(200).json({ success: true, group: sanitizedCurrent });
    }

    if (nextRole === 'member' && targetEntry.role === 'admin') {
      const adminCount = group.members.filter((m) => m.role === 'admin').length;
      if (adminCount <= 1) {
        throw createHttpError(
          400,
          'Every group must keep at least one admin.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
    }

    targetEntry.role = nextRole;
    await group.save();

    const targetUser = await User.findById(userId).select('name').lean();
    const io = req.app.get('io');

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      nextRole === 'admin'
        ? `${req.user.name} made ${targetUser?.name || 'a member'} an admin`
        : `${req.user.name} removed ${targetUser?.name || 'a member'} from admins`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io) {
      await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
        group: g,
      }));
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   GET /api/groups/:id/messages?page=1&limit=30
// @desc    Loads paginated group chat history (members only, populated sender info)
router.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    await assertGroupMember(id, req.user._id);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const skip = (page - 1) * limit;

    const filter = { group: id };

    const [totalMessages, messagesDesc, contactSet, blockedIds] = await Promise.all([
      Message.countDocuments(filter),
      Message.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate('sender', 'name username bio email avatar avatarKey lastSeen settings')
        .lean(),
      getAcceptedContactIdSet(req.user._id),
      getBlockedUserIdsFor(req.user._id),
    ]);

    const myIdStr = req.user._id.toString();
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const blockedSet = new Set(blockedIds);
    const sanitizedMessages = messagesDesc.reverse().map((msg) => {
      if (!msg.sender || !msg.sender._id) return msg;
      const senderId = msg.sender._id.toString();
      return {
        ...msg,
        sender:
          senderId === myIdStr
            ? formatUserForViewer(msg.sender, { isSelf: true })
            : formatUserForViewer(msg.sender, {
                isContact: contactSet.has(senderId),
                isBlocked: blockedSet.has(senderId),
                viewerPrivacy,
              }),
      };
    });

    const hydratedMessages = await hydrateMessagesList(sanitizedMessages);

    const totalPages = Math.ceil(totalMessages / limit) || 1;
    const hasMore = skip + messagesDesc.length < totalMessages;

    res.status(200).json({
      success: true,
      messages: hydratedMessages,
      pagination: {
        page,
        limit,
        totalMessages,
        totalPages,
        hasMore,
      },
    });
  })
);

module.exports = router;
