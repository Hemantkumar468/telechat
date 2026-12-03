const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Group = require('../models/Group');
const Message = require('../models/Message');
const User = require('../models/User');
const {
  getGroupRoomName,
  generateInviteToken,
  isValidInviteToken,
  getGroupMuteStatusForUser,
  normalizeGroupSettings,
  getMemberEntry,
  assertGroupMember,
  assertGroupAdmin,
  assertCanEditGroupInfo,
  assertCanPinGroupMessage,
  populateRawGroupById,
  sanitizeGroupForViewer,
  emitSanitizedGroupEvent,
  resolveValidNewMembers,
  createSystemMessageAndEmit,
  permanentlyDeleteGroupResources,
} = require('../utils/groupHelpers');
const {
  USER_POPULATE_FIELDS,
  REPLY_SELECT_FIELDS,
  formatMessagesForViewer,
  markGroupMessagesSeenForUser,
} = require('../utils/messageHelpers');
const {
  isS3Configured,
  buildGroupAvatarObjectKey,
  uploadBufferToS3,
  deleteObjectFromS3,
} = require('../config/s3');
const { validateUploadedFile } = require('../utils/mediaValidation');
const { getBlockedUserIdsFor } = require('../utils/relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const { hydrateMessagesList } = require('../utils/s3Media');
const { evictMemberFromGroupCall } = require('../socket/groupCallManager');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

const MAX_GROUP_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB max for group photos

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

// Multer in-memory upload parser for group photos (5 MB max)
const parseGroupPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_GROUP_PHOTO_BYTES,
    files: 1,
  },
}).fields([
  { name: 'photo', maxCount: 1 },
  { name: 'file', maxCount: 1 },
  { name: 'avatar', maxCount: 1 },
]);

// Run multer only when client submits multipart/form-data (preserves JSON API callers)
const optionalGroupPhotoMiddleware = (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return parseGroupPhotoUpload(req, res, next);
  }
  return next();
};

const getUploadedPhotoFile = (req) =>
  req.files?.photo?.[0] || req.files?.file?.[0] || req.files?.avatar?.[0] || req.file || null;

const validateGroupPhotoFile = (uploadedFile) => {
  if (!isS3Configured()) {
    throw createHttpError(
      500,
      'Group photo upload is not ready right now. Please try again later.',
      ERROR_CODES.UPLOAD_FAILED
    );
  }

  const { category, ext, mimeType, size } = validateUploadedFile(uploadedFile);
  if (category !== 'image') {
    throw createHttpError(
      400,
      'Please choose an image file (JPG, PNG, or WEBP).',
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }
  if (size > MAX_GROUP_PHOTO_BYTES) {
    throw createHttpError(
      413,
      'Group photo must be 5 MB or less.',
      ERROR_CODES.FILE_TOO_LARGE
    );
  }

  return { ext, mimeType, buffer: uploadedFile.buffer };
};

const validateGroupAvatar = (avatar) => {
  if (avatar === undefined) return undefined;
  if (typeof avatar !== 'string') {
    throw createHttpError(400, 'Please enter a valid photo link.', ERROR_CODES.VALIDATION_ERROR);
  }
  const trimmed = avatar.trim();
  if (!trimmed) return '';
  if (trimmed.length > 500 || !/^https?:\/\//i.test(trimmed)) {
    throw createHttpError(
      400,
      'Please enter a valid web link starting with http or https.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  return trimmed;
};

const parseMemberIdsInput = (rawMemberIds) => {
  if (rawMemberIds === undefined) return [];
  if (Array.isArray(rawMemberIds)) return rawMemberIds;
  if (typeof rawMemberIds === 'string') {
    const trimmed = rawMemberIds.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        throw createHttpError(
          400,
          'Please pick the contacts you want to add.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
    }
    return [trimmed];
  }
  throw createHttpError(
    400,
    'Please pick the contacts you want to add.',
    ERROR_CODES.VALIDATION_ERROR
  );
};

const parseSettingsInput = (rawSettings) => {
  if (rawSettings === undefined) return undefined;
  if (typeof rawSettings === 'string') {
    try {
      return JSON.parse(rawSettings);
    } catch {
      throw createHttpError(
        400,
        'Group settings look invalid. Please try again.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
  }
  if (rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)) {
    return rawSettings;
  }
  throw createHttpError(
    400,
    'Group settings look invalid. Please try again.',
    ERROR_CODES.VALIDATION_ERROR
  );
};

// @route   POST /api/groups
// @desc    Creates a new group (JSON or multipart/form-data with optional S3 photo; creator is admin)
router.post(
  '/',
  optionalGroupPhotoMiddleware,
  asyncHandler(async (req, res) => {
    const myId = req.user._id.toString();
    const body = req.body || {};
    const { name, description = '', avatar = '' } = body;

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
    const uploadedFile = getUploadedPhotoFile(req);
    const validatedPhoto = uploadedFile ? validateGroupPhotoFile(uploadedFile) : null;

    const rawMemberIds = parseMemberIdsInput(body.memberIds);
    const validMemberIds = await resolveValidNewMembers(myId, rawMemberIds, new Set());

    if (1 + validMemberIds.length > Group.MAX_GROUP_MEMBERS) {
      throw createHttpError(
        400,
        `A group can have at most ${Group.MAX_GROUP_MEMBERS} members.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const rawSettings = parseSettingsInput(body.settings);
    const settings = normalizeGroupSettings(rawSettings);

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
      avatar: validatedPhoto ? '' : validatedAvatar,
      settings,
      members,
      createdBy: req.user._id,
    });

    if (validatedPhoto) {
      const avatarKey = buildGroupAvatarObjectKey(group._id, validatedPhoto.ext);
      try {
        await uploadBufferToS3({
          key: avatarKey,
          buffer: validatedPhoto.buffer,
          contentType: validatedPhoto.mimeType,
        });
        group.avatarKey = avatarKey;
        group.avatar = '';
        await group.save();
      } catch (uploadErr) {
        await Group.deleteOne({ _id: group._id }).catch(() => {});
        throw uploadErr;
      }
    }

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
// @desc    Lists all groups the logged-in user belongs to, sorted by latest activity
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const groups = await Group.find({ 'members.user': req.user._id })
      .populate('members.user', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate('createdBy', 'name username bio email avatar avatarKey lastSeen settings')
      .populate('joinRequests.user', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate({
        path: 'pinnedMessages.message',
        select: 'sender type text file deletedForEveryone deletedFor createdAt',
        populate: {
          path: 'sender',
          select: 'name username bio email avatar avatarKey lastSeen settings createdAt',
        },
      })
      .populate('pinnedMessages.pinnedBy', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();

    if (groups.length === 0) {
      return res.status(200).json({ success: true, groups: [] });
    }

    const groupIds = groups.map((g) => g._id);

    const [lastMessagesAgg, unreadAgg, contactSet, blockedIds] = await Promise.all([
      Message.aggregate([
        { $match: { group: { $in: groupIds }, deletedFor: { $ne: req.user._id } } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $group: { _id: '$group', lastMessage: { $first: '$$ROOT' } } },
      ]),
      Message.aggregate([
        {
          $match: {
            group: { $in: groupIds },
            sender: { $ne: req.user._id },
            type: { $ne: 'system' },
            deletedForEveryone: { $ne: true },
            deletedFor: { $ne: req.user._id },
            'seenBy.user': { $ne: req.user._id },
          },
        },
        {
          $group: {
            _id: '$group',
            unreadCount: { $sum: 1 },
            mentionCount: {
              $sum: {
                $cond: [{ $in: [req.user._id, { $ifNull: ['$mentions', []] }] }, 1, 0],
              },
            },
          },
        },
      ]),
      getAcceptedContactIdSet(req.user._id),
      getBlockedUserIdsFor(req.user._id),
    ]);
    const blockedSet = new Set(blockedIds);

    const lastDocs = lastMessagesAgg.map((item) => item.lastMessage);
    await User.populate(lastDocs, {
      path: 'sender',
      select: 'name username bio email avatar avatarKey lastSeen settings',
    });

    const lastMessageByGroupId = new Map();
    lastMessagesAgg.forEach((item) => {
      lastMessageByGroupId.set(item._id.toString(), item.lastMessage);
    });

    const statsByGroupId = new Map();
    (unreadAgg || []).forEach((item) => {
      statsByGroupId.set(item._id.toString(), {
        unreadCount: item.unreadCount || 0,
        mentionCount: item.mentionCount || 0,
      });
    });

    const enrichedGroups = groups
      .map((group) => ({
        ...group,
        settings: normalizeGroupSettings(group.settings),
        lastMessage: lastMessageByGroupId.get(group._id.toString()) || null,
      }))
      .sort((a, b) => {
        const aTime = new Date(a.lastMessage?.createdAt || a.createdAt).getTime();
        const bTime = new Date(b.lastMessage?.createdAt || b.createdAt).getTime();
        return bTime - aTime;
      });

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const viewerSets = { contactSet, blockedSet };
    const sanitizedList = await Promise.all(
      enrichedGroups.map((g) =>
        sanitizeGroupForViewer(g, req.user._id, viewerPrivacy, viewerSets)
      )
    );
    const visibleGroups = sanitizedList.map((g) => {
      const stats = statsByGroupId.get(g._id.toString()) || { unreadCount: 0, mentionCount: 0 };
      return {
        ...g,
        unreadCount: stats.unreadCount,
        mentionCount: stats.mentionCount,
        mute: getGroupMuteStatusForUser(req.user, g._id),
      };
    });

    res.status(200).json({
      success: true,
      groups: visibleGroups,
    });
  })
);

// Shared helper to persist notices, re-populate group, and broadcast group:updated
const broadcastGroupUpdate = async (req, groupId, notices = [], eventName = 'group:updated') => {
  const io = req.app.get('io');
  for (const notice of notices) {
    await createSystemMessageAndEmit(io, groupId, req.user._id, notice);
  }

  const rawGroup = await populateRawGroupById(groupId);
  const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
  const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

  if (io && rawGroup) {
    await emitSanitizedGroupEvent(io, rawGroup, eventName, (g) => ({
      group: g,
    }));
  }

  return sanitizedGroup;
};

// @route   POST /api/groups/invite/:token/join
// @desc    Joins a group via active invite link (or submits a join request if admin approval is ON)
router.post(
  '/invite/:token/join',
  asyncHandler(async (req, res) => {
    const token = typeof req.params.token === 'string' ? req.params.token.trim() : '';
    const myId = req.user._id.toString();

    if (!isValidInviteToken(token)) {
      throw createHttpError(
        404,
        'This invite link is invalid or has been turned off.',
        ERROR_CODES.NOT_FOUND
      );
    }

    const group = await Group.findOne({ inviteCode: token, inviteEnabled: true });
    if (!group) {
      throw createHttpError(
        404,
        'This invite link is invalid or has been turned off.',
        ERROR_CODES.NOT_FOUND
      );
    }

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;

    // Idempotent check: already a member -> do not duplicate
    if (getMemberEntry(group, myId)) {
      if (io) {
        await io.in(myId).socketsJoin(roomName);
      }
      const rawGroup = await populateRawGroupById(group._id);
      const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);
      return res.status(200).json({
        success: true,
        status: 'already_member',
        alreadyMember: true,
        group: sanitizedGroup,
      });
    }

    if ((group.members || []).length >= Group.MAX_GROUP_MEMBERS) {
      throw createHttpError(
        400,
        `This group is full (${Group.MAX_GROUP_MEMBERS} members max).`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const settings = normalizeGroupSettings(group.settings);
    if (settings.requireAdminApproval) {
      const existingReq = (group.joinRequests || []).find(
        (r) => (r.user?._id || r.user).toString() === myId
      );
      if (existingReq) {
        return res.status(200).json({
          success: true,
          status: 'pending_approval',
          alreadyRequested: true,
          message: 'Request already sent. Waiting for a group admin to approve.',
        });
      }

      group.joinRequests = group.joinRequests || [];
      group.joinRequests.push({ user: req.user._id, requestedAt: new Date() });
      await group.save();

      const rawGroup = await populateRawGroupById(group._id);
      if (io && rawGroup) {
        await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
          group: g,
        }));
        const adminIds = (rawGroup.members || [])
          .filter((m) => m.role === 'admin' && (m.user?._id || m.user))
          .map((m) => (m.user?._id || m.user).toString());
        adminIds.forEach((adminId) => {
          io.to(adminId).emit('group:join_request', {
            groupId: group._id.toString(),
            groupName: group.name,
            requester: { _id: myId, name: req.user.name },
          });
        });
      }

      return res.status(202).json({
        success: true,
        status: 'pending_approval',
        message: 'Request sent. You will join as soon as a group admin approves.',
      });
    }

    // Direct join: clear any stale join request, add member, join Socket room, post system message
    group.joinRequests = (group.joinRequests || []).filter(
      (r) => (r.user?._id || r.user).toString() !== myId
    );
    group.members.push({ user: req.user._id, role: 'member', joinedAt: new Date() });
    await group.save();

    if (io) {
      await io.in(myId).socketsJoin(roomName);
    }

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} joined via invite link`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io && rawGroup) {
      await emitSanitizedGroupEvent(io, rawGroup, 'group:member:added', (g) => ({
        groupId: group._id.toString(),
        addedUsers: (g.members || [])
          .map((m) => m.user)
          .filter((u) => u && u._id.toString() === myId),
        joinedViaInvite: true,
        group: g,
      }));
    }

    return res.status(200).json({
      success: true,
      status: 'joined',
      group: sanitizedGroup,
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
      group: {
        ...sanitizedGroup,
        mute: getGroupMuteStatusForUser(req.user, id),
      },
    });
  })
);

// @route   PATCH /api/groups/:id/mute
// @desc    Mutes or unmutes group notifications for the logged-in member (8h | 1w | always | off)
router.patch(
  '/:id/mute',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');
    await assertGroupMember(id, req.user._id);

    const duration = String(req.body?.duration || '').trim().toLowerCase();
    const validDurations = new Set(['8h', '1w', 'always', 'off']);
    if (!validDurations.has(duration)) {
      throw createHttpError(
        400,
        'Please pick 8 hours, 1 week, Always, or Unmute.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    let mutedUntil = null;
    if (duration === '8h') {
      mutedUntil = new Date(Date.now() + 8 * 60 * 60 * 1000);
    } else if (duration === '1w') {
      mutedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    } else if (duration === 'always') {
      mutedUntil = null;
    }

    await User.findByIdAndUpdate(req.user._id, {
      $pull: { mutedGroups: { group: id } },
    });

    let updatedUser = req.user;
    if (duration !== 'off') {
      updatedUser = await User.findByIdAndUpdate(
        req.user._id,
        { $push: { mutedGroups: { group: id, mutedUntil } } },
        { new: true }
      );
    } else {
      updatedUser = await User.findById(req.user._id);
    }

    res.status(200).json({
      success: true,
      groupId: id,
      mute: getGroupMuteStatusForUser(updatedUser, id),
    });
  })
);

// @route   GET /api/groups/:id/media
// @desc    Lists shared media, files, and voice notes for a group (members only)
router.get(
  '/:id/media',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');
    await assertGroupMember(id, req.user._id);

    const [mediaDocs, contactSet, blockedIds] = await Promise.all([
      Message.find({
        group: id,
        type: { $in: ['image', 'video', 'document', 'audio'] },
        deletedForEveryone: { $ne: true },
        deletedFor: { $ne: req.user._id },
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(60)
        .populate('sender', USER_POPULATE_FIELDS)
        .lean(),
      getAcceptedContactIdSet(req.user._id),
      getBlockedUserIdsFor(req.user._id),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const formatted = await formatMessagesForViewer(mediaDocs, req.user._id, {
      contactSet,
      blockedSet: new Set(blockedIds),
      viewerPrivacy,
    });

    const media = formatted.map((m) => ({
      _id: m._id,
      type: m.type,
      file: m.file,
      duration: m.duration || m.file?.duration || 0,
      createdAt: m.createdAt,
      sender: m.sender,
    }));

    res.status(200).json({
      success: true,
      media,
    });
  })
);

// @route   DELETE /api/groups/:id
// @desc    Permanently deletes a group, all its messages, and all S3 files (admin only)
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const result = await permanentlyDeleteGroupResources({
      group,
      io: req.app.get('io'),
      deletedByUser: req.user,
    });

    res.status(200).json({
      success: true,
      deletedGroupId: result.deletedGroupId,
      deletedS3KeysCount: result.deletedS3KeysCount,
      message: 'Group permanently deleted.',
    });
  })
);

// Shared helper to update group settings (admin only) and return emitted system notices
const applyGroupSettingsChanges = (group, rawSettings, actorName) => {
  const notices = [];
  if (!group.settings) {
    group.settings = normalizeGroupSettings();
  }

  if (typeof rawSettings.onlyAdminsCanMessage === 'boolean') {
    const prev = Boolean(group.settings.onlyAdminsCanMessage);
    if (prev !== rawSettings.onlyAdminsCanMessage) {
      group.settings.onlyAdminsCanMessage = rawSettings.onlyAdminsCanMessage;
      notices.push(
        rawSettings.onlyAdminsCanMessage
          ? `${actorName} set messages to admins only`
          : `${actorName} allowed all members to send messages`
      );
    }
  }

  if (typeof rawSettings.onlyAdminsCanEditInfo === 'boolean') {
    const prev = Boolean(group.settings.onlyAdminsCanEditInfo);
    if (prev !== rawSettings.onlyAdminsCanEditInfo) {
      group.settings.onlyAdminsCanEditInfo = rawSettings.onlyAdminsCanEditInfo;
      notices.push(
        rawSettings.onlyAdminsCanEditInfo
          ? `${actorName} restricted editing group info to admins`
          : `${actorName} allowed all members to edit group info`
      );
    }
  }

  if (typeof rawSettings.onlyAdminsCanPin === 'boolean') {
    const prev = Boolean(group.settings.onlyAdminsCanPin);
    if (prev !== rawSettings.onlyAdminsCanPin) {
      group.settings.onlyAdminsCanPin = rawSettings.onlyAdminsCanPin;
      notices.push(
        rawSettings.onlyAdminsCanPin
          ? `${actorName} restricted pinning messages to admins`
          : `${actorName} allowed all members to pin messages`
      );
    }
  }

  if (typeof rawSettings.requireAdminApproval === 'boolean') {
    const prev = Boolean(group.settings.requireAdminApproval);
    if (prev !== rawSettings.requireAdminApproval) {
      group.settings.requireAdminApproval = rawSettings.requireAdminApproval;
      notices.push(
        rawSettings.requireAdminApproval
          ? `${actorName} turned on admin approval to join`
          : `${actorName} turned off admin approval to join`
      );
    }
  }

  return notices;
};

// @route   PATCH /api/groups/:id
// @desc    Edits group name/description/avatar (respects onlyAdminsCanEditInfo) and/or settings (admin only)
router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { name, description, avatar, settings } = req.body || {};
    const hasInfoChange = name !== undefined || description !== undefined || avatar !== undefined;
    const hasSettingsChange = settings !== undefined;

    if (!hasInfoChange && !hasSettingsChange) {
      throw createHttpError(
        400,
        'Please change a name, description, photo, or setting before saving.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    // Settings ALWAYS require admin; info edits check onlyAdminsCanEditInfo
    const { group } = hasSettingsChange
      ? await assertGroupAdmin(id, req.user._id)
      : await assertCanEditGroupInfo(id, req.user._id);

    const systemNotices = [];
    let changed = false;

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        throw createHttpError(400, 'Group name cannot be empty.', ERROR_CODES.VALIDATION_ERROR);
      }
      const trimmedName = name.trim();
      if (trimmedName.length > Group.MAX_GROUP_NAME_LENGTH) {
        throw createHttpError(
          400,
          `Group name cannot be longer than ${Group.MAX_GROUP_NAME_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      if (trimmedName !== group.name) {
        group.name = trimmedName;
        changed = true;
        systemNotices.push(`${req.user.name} changed the group name to "${trimmedName}"`);
      }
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
      if (trimmedDesc !== (group.description || '')) {
        group.description = trimmedDesc;
        changed = true;
        systemNotices.push(`${req.user.name} updated the group description`);
      }
    }

    if (avatar !== undefined) {
      const nextAvatar = validateGroupAvatar(avatar);
      if (nextAvatar !== group.avatar || (!nextAvatar && group.avatarKey)) {
        const oldAvatarKey = group.avatarKey || '';
        group.avatar = nextAvatar;
        if (!nextAvatar) group.avatarKey = '';
        changed = true;
        if (oldAvatarKey && !nextAvatar) {
          await deleteObjectFromS3(oldAvatarKey).catch(() => {});
        }
        systemNotices.push(
          nextAvatar
            ? `${req.user.name} updated the group photo`
            : `${req.user.name} removed the group photo`
        );
      }
    }

    if (settings !== undefined) {
      const parsedSettings = parseSettingsInput(settings);
      const settingNotices = applyGroupSettingsChanges(group, parsedSettings, req.user.name);
      if (settingNotices.length > 0) {
        changed = true;
        systemNotices.push(...settingNotices);
      }
    }

    if (changed) {
      await group.save();
    }

    const io = req.app.get('io');
    for (const notice of systemNotices) {
      await createSystemMessageAndEmit(io, group._id, req.user._id, notice);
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

// @route   PATCH /api/groups/:id/settings
// @desc    Updates admin-only group settings
router.patch(
  '/:id/settings',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const parsedSettings = parseSettingsInput(req.body);
    const notices = applyGroupSettingsChanges(group, parsedSettings, req.user.name);

    if (notices.length > 0) {
      await group.save();
    }

    const io = req.app.get('io');
    for (const notice of notices) {
      await createSystemMessageAndEmit(io, group._id, req.user._id, notice);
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

// @route   POST /api/groups/:id/invite
// @desc    Generates (or returns existing active) group invite token (admin only)
router.post(
  '/:id/invite',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const notices = [];

    if (!group.inviteEnabled || !group.inviteCode) {
      group.inviteCode = generateInviteToken();
      group.inviteEnabled = true;
      group.inviteUpdatedAt = new Date();
      await group.save();
      notices.push(`${req.user.name} created a group invite link`);
    }

    const sanitizedGroup = await broadcastGroupUpdate(req, group._id, notices);
    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/invite/reset
// @desc    Replaces the group invite token with a fresh unguessable token, revoking old links (admin only)
router.post(
  '/:id/invite/reset',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    group.inviteCode = generateInviteToken();
    group.inviteEnabled = true;
    group.inviteUpdatedAt = new Date();
    await group.save();

    const sanitizedGroup = await broadcastGroupUpdate(req, group._id, [
      `${req.user.name} reset the group invite link`,
    ]);

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   DELETE /api/groups/:id/invite
// @desc    Disables and clears the group invite link so existing links stop working (admin only)
router.delete(
  '/:id/invite',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const wasActive = Boolean(group.inviteEnabled || group.inviteCode);
    group.inviteEnabled = false;
    group.inviteCode = undefined;
    group.inviteUpdatedAt = new Date();

    if (wasActive) {
      await group.save();
    }

    const sanitizedGroup = await broadcastGroupUpdate(
      req,
      group._id,
      wasActive ? [`${req.user.name} disabled the group invite link`] : []
    );

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/join-requests/:userId/approve
// @desc    Approves a pending invite join request (admin only)
router.post(
  '/:id/join-requests/:userId/approve',
  asyncHandler(async (req, res) => {
    const { id, userId } = req.params;
    assertValidObjectId(id, 'group ID');
    assertValidObjectId(userId, 'user ID');

    const { group } = await assertGroupAdmin(id, req.user._id);

    const hasPending = (group.joinRequests || []).some(
      (r) => (r.user?._id || r.user).toString() === userId
    );
    group.joinRequests = (group.joinRequests || []).filter(
      (r) => (r.user?._id || r.user).toString() !== userId
    );

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    if (getMemberEntry(group, userId)) {
      if (hasPending) await group.save();
      const rawGroup = await populateRawGroupById(group._id);
      const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);
      return res.status(200).json({ success: true, group: sanitizedGroup });
    }

    if (!hasPending) {
      throw createHttpError(
        404,
        'This join request is no longer pending.',
        ERROR_CODES.NOT_FOUND
      );
    }

    const userExists = await User.exists({ _id: userId });
    if (!userExists) {
      await group.save();
      throw createHttpError(404, 'This person could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    if (group.members.length >= Group.MAX_GROUP_MEMBERS) {
      throw createHttpError(
        400,
        `A group can have at most ${Group.MAX_GROUP_MEMBERS} members.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    group.members.push({ user: userId, role: 'member', joinedAt: new Date() });
    await group.save();

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);
    if (io) {
      await io.in(userId).socketsJoin(roomName);
    }

    const approvedUser = await User.findById(userId).select('name').lean();
    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${approvedUser?.name || 'A member'} joined (approved by ${req.user.name})`
    );

    const rawGroup = await populateRawGroupById(group._id);
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io && rawGroup) {
      await emitSanitizedGroupEvent(io, rawGroup, 'group:member:added', (g) => ({
        groupId: id,
        addedUsers: (g.members || [])
          .map((m) => m.user)
          .filter((u) => u && u._id.toString() === userId),
        joinedViaInvite: true,
        group: g,
      }));
      io.to(userId).emit('group:join_request:resolved', {
        groupId: id,
        approved: true,
        groupName: group.name,
      });
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/join-requests/:userId/reject
// @desc    Declines a pending invite join request (admin only)
router.post(
  '/:id/join-requests/:userId/reject',
  asyncHandler(async (req, res) => {
    const { id, userId } = req.params;
    assertValidObjectId(id, 'group ID');
    assertValidObjectId(userId, 'user ID');

    const { group } = await assertGroupAdmin(id, req.user._id);
    const prevLen = (group.joinRequests || []).length;
    group.joinRequests = (group.joinRequests || []).filter(
      (r) => (r.user?._id || r.user).toString() !== userId
    );

    if (group.joinRequests.length !== prevLen) {
      await group.save();
    }

    const io = req.app.get('io');
    const sanitizedGroup = await broadcastGroupUpdate(req, group._id, []);
    if (io && group.joinRequests.length !== prevLen) {
      io.to(userId).emit('group:join_request:resolved', {
        groupId: id,
        approved: false,
        groupName: group.name,
      });
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/photo
// @desc    Uploads a new group photo to S3 (image only, max 5 MB; respects onlyAdminsCanEditInfo)
router.post(
  '/:id/photo',
  asyncHandler(async (req, res, next) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');
    const { group } = await assertCanEditGroupInfo(id, req.user._id);
    req.targetGroup = group;
    next();
  }),
  parseGroupPhotoUpload,
  asyncHandler(async (req, res) => {
    const group = req.targetGroup;
    const uploadedFile = getUploadedPhotoFile(req);
    const validatedPhoto = validateGroupPhotoFile(uploadedFile);

    const oldAvatarKey = group.avatarKey || '';
    const nextAvatarKey = buildGroupAvatarObjectKey(group._id, validatedPhoto.ext);

    await uploadBufferToS3({
      key: nextAvatarKey,
      buffer: validatedPhoto.buffer,
      contentType: validatedPhoto.mimeType,
    });

    group.avatar = '';
    group.avatarKey = nextAvatarKey;
    await group.save();

    if (oldAvatarKey && oldAvatarKey !== nextAvatarKey) {
      await deleteObjectFromS3(oldAvatarKey).catch(() => {});
    }

    const io = req.app.get('io');
    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} updated the group photo`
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

// @route   DELETE /api/groups/:id/photo
// @desc    Removes the group photo from S3 and Group document (respects onlyAdminsCanEditInfo)
router.delete(
  '/:id/photo',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const { group } = await assertCanEditGroupInfo(id, req.user._id);
    const oldAvatarKey = group.avatarKey || '';
    const hadPhoto = Boolean(oldAvatarKey || group.avatar);

    group.avatar = '';
    group.avatarKey = '';
    if (hadPhoto) {
      await group.save();
      if (oldAvatarKey) {
        await deleteObjectFromS3(oldAvatarKey).catch(() => {});
      }
    }

    const io = req.app.get('io');
    if (hadPhoto) {
      await createSystemMessageAndEmit(
        io,
        group._id,
        req.user._id,
        `${req.user.name} removed the group photo`
      );
    }

    const rawGroup = await populateRawGroupById(group._id);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, req.user._id, viewerPrivacy);

    if (io && hadPhoto) {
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
// @desc    Adds accepted contacts to the group (admin only, max 256)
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

    const existingMemberSet = new Set(group.members.map((m) => m.user.toString()));

    const newIds = await resolveValidNewMembers(myId, rawMemberIds, existingMemberSet);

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
    const addedIdSet = new Set(newIds);
    group.joinRequests = (group.joinRequests || []).filter(
      (r) => !addedIdSet.has((r.user?._id || r.user).toString())
    );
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
// @desc    Removes a member from the group (admin only) and evicts them from Socket room immediately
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
      await evictMemberFromGroupCall(io, id, userId, 'removed');
    }

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   POST /api/groups/:id/leave
// @desc    Leaves the group; hands over admin (optional newAdminId or oldest member) if last admin leaves
router.post(
  '/:id/leave',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();
    const requestedNewAdminId =
      typeof req.body?.newAdminId === 'string' ? req.body.newAdminId.trim() : '';

    assertValidObjectId(id, 'group ID');
    if (requestedNewAdminId) {
      assertValidObjectId(requestedNewAdminId, 'new admin user ID');
    }

    const { group } = await assertGroupMember(id, req.user._id);

    group.members = group.members.filter((m) => m.user.toString() !== myId);

    const io = req.app.get('io');
    const roomName = getGroupRoomName(group._id);

    // If no members remain, permanently delete the group, messages, and all S3 files
    if (group.members.length === 0) {
      await permanentlyDeleteGroupResources({
        group,
        io,
        deletedByUser: req.user,
        extraRoomRecipientIds: [myId],
      });

      if (io) {
        io.to(roomName).to(myId).emit('group:member:removed', {
          groupId: id,
          userId: myId,
          left: true,
          groupDeleted: true,
        });
      }

      return res.status(200).json({
        success: true,
        groupDeleted: true,
        message: 'You left and the empty group was deleted.',
      });
    }

    // If the last admin is leaving, either assign requestedNewAdminId or promote oldest remaining member
    let promotedAdminId = null;
    const hasAdmin = group.members.some((m) => m.role === 'admin');
    if (!hasAdmin) {
      let chosenSuccessor = null;
      if (requestedNewAdminId) {
        chosenSuccessor = getMemberEntry(group, requestedNewAdminId);
        if (!chosenSuccessor) {
          throw createHttpError(
            400,
            'Please pick a current group member as the new admin.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }
      } else {
        chosenSuccessor = group.members[0];
        for (const candidate of group.members) {
          if (new Date(candidate.joinedAt).getTime() < new Date(chosenSuccessor.joinedAt).getTime()) {
            chosenSuccessor = candidate;
          }
        }
      }
      chosenSuccessor.role = 'admin';
      promotedAdminId = chosenSuccessor.user.toString();
    }

    await group.save();

    await createSystemMessageAndEmit(
      io,
      group._id,
      req.user._id,
      `${req.user.name} left`
    );

    if (promotedAdminId) {
      const promotedUser = await User.findById(promotedAdminId).select('name').lean();
      await createSystemMessageAndEmit(
        io,
        group._id,
        promotedAdminId,
        `${promotedUser?.name || 'A member'} is now an admin`
      );
    }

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
      await evictMemberFromGroupCall(io, id, myId, 'left');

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
        : `${req.user.name} removed ${targetUser?.name || 'a member'} as admin`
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

// @route   POST /api/groups/:id/pins/:messageId
// @desc    Pins a message in the group (up to 3, enforces onlyAdminsCanPin)
router.post(
  '/:id/pins/:messageId',
  asyncHandler(async (req, res) => {
    const { id, messageId } = req.params;
    assertValidObjectId(id, 'group ID');
    assertValidObjectId(messageId, 'message ID');

    const { group } = await assertCanPinGroupMessage(id, req.user._id);

    const targetMessage = await Message.findById(messageId)
      .select('group type deletedForEveryone deletedFor')
      .lean();
    if (!targetMessage || targetMessage.group?.toString() !== id) {
      throw createHttpError(404, 'This message could not be found in this group.', ERROR_CODES.NOT_FOUND);
    }
    if (targetMessage.type === 'system' || targetMessage.deletedForEveryone) {
      throw createHttpError(400, 'This message cannot be pinned.', ERROR_CODES.VALIDATION_ERROR);
    }
    if (
      Array.isArray(targetMessage.deletedFor) &&
      targetMessage.deletedFor.some((uid) => uid.toString() === req.user._id.toString())
    ) {
      throw createHttpError(400, 'You cannot pin a deleted message.', ERROR_CODES.VALIDATION_ERROR);
    }

    const currentPins = group.pinnedMessages || [];
    const alreadyPinned = currentPins.some(
      (p) => (p.message?._id || p.message).toString() === messageId
    );
    if (alreadyPinned) {
      const sanitizedCurrent = await broadcastGroupUpdate(req, group._id, []);
      return res.status(200).json({ success: true, group: sanitizedCurrent });
    }

    const maxPins = Group.MAX_PINNED_MESSAGES || 3;
    if (currentPins.length >= maxPins) {
      throw createHttpError(
        400,
        `You can pin up to ${maxPins} messages. Unpin one first.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    group.pinnedMessages = [
      ...currentPins,
      { message: targetMessage._id, pinnedBy: req.user._id, pinnedAt: new Date() },
    ];
    await group.save();

    const sanitizedGroup = await broadcastGroupUpdate(req, group._id, [
      `${req.user.name} pinned a message`,
    ]);

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   DELETE /api/groups/:id/pins/:messageId
// @desc    Unpins a message in the group (enforces onlyAdminsCanPin)
router.delete(
  '/:id/pins/:messageId',
  asyncHandler(async (req, res) => {
    const { id, messageId } = req.params;
    assertValidObjectId(id, 'group ID');
    assertValidObjectId(messageId, 'message ID');

    const { group } = await assertCanPinGroupMessage(id, req.user._id);
    const currentPins = group.pinnedMessages || [];
    const filtered = currentPins.filter(
      (p) => (p.message?._id || p.message).toString() !== messageId
    );

    if (filtered.length !== currentPins.length) {
      group.pinnedMessages = filtered;
      await group.save();
    }

    const sanitizedGroup = await broadcastGroupUpdate(
      req,
      group._id,
      filtered.length !== currentPins.length ? [`${req.user.name} unpinned a message`] : []
    );

    res.status(200).json({
      success: true,
      group: sanitizedGroup,
    });
  })
);

// @route   PATCH /api/groups/:id/messages/seen
// @desc    Marks incoming group messages as delivered and seen by the logged-in user
router.patch(
  '/:id/messages/seen',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    const result = await markGroupMessagesSeenForUser({
      groupId: id,
      viewerUserId: req.user._id,
      io: req.app.get('io'),
    });

    res.status(200).json({
      success: true,
      modifiedCount: result.messageIds.length,
      messageIds: result.messageIds,
      seenAt: result.seenAt,
    });
  })
);

// @route   GET /api/groups/:id/messages?page=1&limit=30
// @desc    Loads paginated group chat history (members only, excludes messages deleted for me)
router.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'group ID');

    await assertGroupMember(id, req.user._id);

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    let page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const filter = {
      group: id,
      deletedFor: { $ne: req.user._id },
    };

    if (typeof req.query.around === 'string' && mongoose.Types.ObjectId.isValid(req.query.around)) {
      const targetMsg = await Message.findOne({
        _id: req.query.around,
        group: id,
        deletedFor: { $ne: req.user._id },
      })
        .select('createdAt _id')
        .lean();
      if (targetMsg) {
        const newerCount = await Message.countDocuments({
          ...filter,
          $or: [
            { createdAt: { $gt: targetMsg.createdAt } },
            { createdAt: targetMsg.createdAt, _id: { $gt: targetMsg._id } },
          ],
        });
        page = Math.floor(newerCount / limit) + 1;
      }
    }

    const skip = (page - 1) * limit;

    const [totalMessages, messagesDesc, contactSet, blockedIds] = await Promise.all([
      Message.countDocuments(filter),
      Message.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate('sender', USER_POPULATE_FIELDS)
        .populate('mentions', 'name username')
        .populate({
          path: 'replyTo',
          select: REPLY_SELECT_FIELDS,
          populate: { path: 'sender', select: USER_POPULATE_FIELDS },
        })
        .lean(),
      getAcceptedContactIdSet(req.user._id),
      getBlockedUserIdsFor(req.user._id),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const formattedMessages = await formatMessagesForViewer(messagesDesc.reverse(), req.user._id, {
      contactSet,
      blockedSet: new Set(blockedIds),
      viewerPrivacy,
    });

    // Lazily ensure incoming messages on this page record deliveredTo for this member
    const undeliveredIds = messagesDesc
      .filter(
        (m) =>
          m.sender &&
          (m.sender._id || m.sender).toString() !== req.user._id.toString() &&
          m.type !== 'system' &&
          !m.deletedForEveryone &&
          !(m.deliveredTo || []).some(
            (d) => (d.user?._id || d.user).toString() === req.user._id.toString()
          )
      )
      .map((m) => m._id);
    if (undeliveredIds.length > 0 && typeof Message.updateMany === 'function') {
      Message.updateMany(
        { _id: { $in: undeliveredIds }, 'deliveredTo.user': { $ne: req.user._id } },
        { $push: { deliveredTo: { user: req.user._id, at: new Date() } } }
      ).catch(() => {});
    }

    const totalPages = Math.ceil(totalMessages / limit) || 1;
    const hasMore = skip + messagesDesc.length < totalMessages;

    res.status(200).json({
      success: true,
      messages: formattedMessages,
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
