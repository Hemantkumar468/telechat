const mongoose = require('mongoose');
const Group = require('../models/Group');
const User = require('../models/User');
const Message = require('../models/Message');
const { assertCanChat, getBlockBetween, getBlockedUserIdsFor } = require('./relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('./privacy');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('./AppError');
const { hydrateAvatarUrls, hydrateMessageMedia } = require('./s3Media');

const getGroupRoomName = (groupId) => `group:${groupId.toString()}`;

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

/**
 * Finds a member subdocument inside a Group (works whether user is populated or an ObjectId).
 */
const getMemberEntry = (group, userId) => {
  const target = userId.toString();
  return group.members.find((m) => {
    const memberId = m.user?._id ? m.user._id.toString() : m.user.toString();
    return memberId === target;
  });
};

/**
 * Loads a Group and ensures userId is a member (throws 404 or 403 otherwise).
 */
const assertGroupMember = async (groupId, userId) => {
  const group = await Group.findById(groupId);
  if (!group) {
    throw createHttpError(404, 'Group not found.', ERROR_CODES.NOT_FOUND);
  }

  const member = getMemberEntry(group, userId);
  if (!member) {
    throw createHttpError(403, 'You are not a member of this group.', ERROR_CODES.NOT_ALLOWED);
  }

  return { group, member };
};

/**
 * Loads a Group and ensures userId is an admin member (throws 404 or 403 otherwise).
 */
const assertGroupAdmin = async (groupId, userId) => {
  const { group, member } = await assertGroupMember(groupId, userId);
  if (member.role !== 'admin') {
    throw createHttpError(
      403,
      'Only group admins can make this change.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return { group, member };
};

/**
 * Lightweight membership check for Socket.io events.
 */
const isUserGroupMember = async (groupId, userId) => {
  if (!mongoose.Types.ObjectId.isValid(groupId)) return false;
  const exists = await Group.exists({ _id: groupId, 'members.user': userId });
  return Boolean(exists);
};

/**
 * Populates a Group's member user info and createdBy user info without pre-hydrating
 * hidden avatar keys (so privacy filtering can strip them per viewer first).
 */
const populateRawGroupById = async (groupId) =>
  Group.findById(groupId)
    .populate('members.user', 'name username bio email avatar avatarKey lastSeen settings createdAt')
    .populate('createdBy', 'name username bio email avatar avatarKey lastSeen settings createdAt')
    .lean();

const populateGroupById = async (groupId) => {
  const populated = await populateRawGroupById(groupId);
  return hydrateAvatarUrls(populated);
};

/**
 * Applies viewer privacy rules (profilePhoto, bio, email, lastSeen, onlineStatus, blocks)
 * to all populated user objects inside a group (and optional lastMessage.sender).
 */
const sanitizeGroupForViewer = async (group, viewerUserId, viewerPrivacy = null) => {
  if (!group) return null;
  const viewerIdStr = viewerUserId.toString();

  const [contactSet, blockedIds, resolvedViewerPrivacy] = await Promise.all([
    getAcceptedContactIdSet(viewerUserId),
    getBlockedUserIdsFor(viewerUserId),
    viewerPrivacy
      ? Promise.resolve(viewerPrivacy)
      : User.findById(viewerUserId)
          .select('settings')
          .lean()
          .then((doc) => normalizeSettings(doc?.settings).privacy),
  ]);
  const blockedSet = new Set(blockedIds);

  const sanitizeUser = (u) => {
    if (!u || !u._id) return u;
    const uid = u._id.toString();
    if (uid === viewerIdStr) {
      return formatUserForViewer(u, { isSelf: true });
    }
    return formatUserForViewer(u, {
      isContact: contactSet.has(uid),
      isBlocked: blockedSet.has(uid),
      viewerPrivacy: resolvedViewerPrivacy,
    });
  };

  const sanitized = {
    ...group,
    createdBy: sanitizeUser(group.createdBy),
    members: (group.members || []).map((m) => ({
      ...m,
      user: sanitizeUser(m.user),
    })),
  };

  if (group.lastMessage) {
    const hydratedLast = await hydrateMessageMedia(group.lastMessage);
    if (hydratedLast && hydratedLast.sender) {
      hydratedLast.sender = sanitizeUser(hydratedLast.sender);
    }
    sanitized.lastMessage = hydratedLast;
  }

  return hydrateAvatarUrls(sanitized);
};

/**
 * Emits a group socket event to each member's personal room with per-viewer privacy
 * enforcement so hidden member fields (photo, bio, email, lastSeen) never leak.
 */
const emitSanitizedGroupEvent = async (
  io,
  rawGroup,
  eventName,
  buildPayload,
  extraRecipientIds = []
) => {
  if (!io || !rawGroup) return;

  const recipientSet = new Set(extraRecipientIds.map((id) => id.toString()));
  (rawGroup.members || []).forEach((m) => {
    const memberId = m.user?._id ? m.user._id.toString() : m.user?.toString();
    if (memberId) recipientSet.add(memberId);
  });

  await Promise.all(
    Array.from(recipientSet).map(async (viewerId) => {
      const sanitizedGroup = await sanitizeGroupForViewer(rawGroup, viewerId);
      io.to(viewerId).emit(eventName, buildPayload(sanitizedGroup, viewerId));
    })
  );
};

/**
 * Validates and deduplicates candidate member IDs.
 */
const resolveValidNewMembers = async (
  actingUserId,
  candidateIds = [],
  existingMemberSet = new Set(),
  groupCreatorId = actingUserId
) => {
  const actingIdStr = actingUserId.toString();
  const creatorIdStr = groupCreatorId.toString();
  const uniqueNewIds = [];
  const seen = new Set(existingMemberSet);
  seen.add(actingIdStr);

  for (const rawId of candidateIds) {
    if (typeof rawId !== 'string' && !(rawId instanceof mongoose.Types.ObjectId)) {
      throw createHttpError(
        400,
        'Please select valid contacts to add.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    const idStr = rawId.toString().trim();
    if (!mongoose.Types.ObjectId.isValid(idStr)) {
      throw createHttpError(
        400,
        'Please select valid contacts to add.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    if (seen.has(idStr)) {
      continue;
    }
    seen.add(idStr);
    uniqueNewIds.push(idStr);
  }

  for (const memberId of uniqueNewIds) {
    const exists = await User.exists({ _id: memberId });
    if (!exists) {
      throw createHttpError(
        404,
        'One of the selected users could not be found.',
        ERROR_CODES.USER_NOT_FOUND
      );
    }

    await assertCanChat(actingIdStr, memberId);

    if (creatorIdStr !== actingIdStr) {
      const creatorBlock = await getBlockBetween(creatorIdStr, memberId);
      if (creatorBlock) {
        throw createHttpError(403, 'This user is not available.', ERROR_CODES.NOT_ALLOWED);
      }
    }
  }

  return uniqueNewIds;
};

/**
 * Persists a group system message in MongoDB and broadcasts privacy-filtered sender
 * payloads per member.
 */
const createSystemMessageAndEmit = async (io, groupId, actorUserId, text) => {
  const sysMsg = await Message.create({
    sender: actorUserId,
    group: groupId,
    type: 'system',
    text,
    seen: false,
  });

  await sysMsg.populate(
    'sender',
    'name username bio email avatar avatarKey lastSeen settings createdAt'
  );
  const rawMessage = sysMsg.toObject();
  const rawSender = rawMessage.sender;

  if (io) {
    const groupDoc = await Group.findById(groupId).select('members').lean();
    const memberIds = (groupDoc?.members || []).map((m) => m.user.toString());
    const [actorContacts, actorBlockedIds, memberDocs] = await Promise.all([
      getAcceptedContactIdSet(actorUserId),
      getBlockedUserIdsFor(actorUserId),
      User.find({ _id: { $in: memberIds } }).select('settings').lean(),
    ]);
    const blockedSet = new Set(actorBlockedIds);
    const viewerPrivacyById = new Map(
      memberDocs.map((u) => [u._id.toString(), normalizeSettings(u.settings).privacy])
    );

    await Promise.all(
      memberIds.map(async (viewerId) => {
        const senderFormatted =
          viewerId === actorUserId.toString()
            ? formatUserForViewer(rawSender, { isSelf: true })
            : formatUserForViewer(rawSender, {
                isContact: actorContacts.has(viewerId),
                isBlocked: blockedSet.has(viewerId),
                viewerPrivacy: viewerPrivacyById.get(viewerId),
              });
        const msgForViewer = { ...rawMessage, sender: senderFormatted };
        await hydrateAvatarUrls(msgForViewer);
        io.to(viewerId).emit('group:message:receive', msgForViewer);
      })
    );
  }

  const selfMessage = {
    ...rawMessage,
    sender: formatUserForViewer(rawSender, { isSelf: true }),
  };
  await hydrateAvatarUrls(selfMessage);
  return selfMessage;
};

module.exports = {
  getGroupRoomName,
  getMemberEntry,
  assertGroupMember,
  assertGroupAdmin,
  isUserGroupMember,
  populateRawGroupById,
  populateGroupById,
  sanitizeGroupForViewer,
  emitSanitizedGroupEvent,
  resolveValidNewMembers,
  createSystemMessageAndEmit,
};
