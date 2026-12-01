const mongoose = require('mongoose');
const Group = require('../models/Group');
const User = require('../models/User');
const Message = require('../models/Message');
const { assertCanChat, getBlockBetween, getBlockedUserIdsFor } = require('./relationship');
const { formatUserForViewer, getAcceptedContactIdSet } = require('./privacy');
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
 * Populates a Group's member user info and createdBy user info.
 */
const populateGroupById = async (groupId) => {
  const populated = await Group.findById(groupId)
    .populate('members.user', 'name username bio email avatar avatarKey lastSeen settings createdAt')
    .populate('createdBy', 'name username bio email avatar avatarKey lastSeen settings')
    .lean();
  return hydrateAvatarUrls(populated);
};

/**
 * Applies viewer privacy rules (profilePhoto, lastSeen, onlineStatus, blocks)
 * to all populated user objects inside a group (and optional lastMessage.sender).
 */
const sanitizeGroupForViewer = async (group, viewerUserId) => {
  if (!group) return null;
  const viewerIdStr = viewerUserId.toString();

  const [contactSet, blockedIds] = await Promise.all([
    getAcceptedContactIdSet(viewerUserId),
    getBlockedUserIdsFor(viewerUserId),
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
 * Validates and deduplicates candidate member IDs:
 * - Valid ObjectIds & existing Users
 * - Accepted contacts of actingUserId with no block either way
 * - No block with groupCreatorId (when different from actingUserId)
 * - Skips duplicates or users already in existingMemberSet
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
      continue; // Deduplicate silently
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

    // Must be an accepted contact of the acting creator/admin with no block either way
    await assertCanChat(actingIdStr, memberId);

    // Also reject anyone who has a block with the group's original creator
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
 * Persists a group system message in MongoDB and broadcasts it to the group room.
 */
const createSystemMessageAndEmit = async (io, groupId, actorUserId, text) => {
  const sysMsg = await Message.create({
    sender: actorUserId,
    group: groupId,
    type: 'system',
    text,
    seen: false,
  });

  await sysMsg.populate('sender', 'name email avatar avatarKey');
  const messageData = sysMsg.toObject();
  await hydrateAvatarUrls(messageData);

  if (io) {
    io.to(getGroupRoomName(groupId)).emit('group:message:receive', messageData);
  }

  return messageData;
};

module.exports = {
  getGroupRoomName,
  getMemberEntry,
  assertGroupMember,
  assertGroupAdmin,
  isUserGroupMember,
  populateGroupById,
  sanitizeGroupForViewer,
  resolveValidNewMembers,
  createSystemMessageAndEmit,
};
