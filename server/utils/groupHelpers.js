const crypto = require('crypto');
const mongoose = require('mongoose');
const Group = require('../models/Group');
const User = require('../models/User');
const Message = require('../models/Message');
const Call = require('../models/Call');
const { deleteObjectFromS3 } = require('../config/s3');
const { assertCanChat, getBlockedUserIdsFor } = require('./relationship');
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

const INVITE_TOKEN_FALLBACK_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Generates an unguessable 192-bit URL-safe invite token.
 */
const generateInviteToken = () => crypto.randomBytes(24).toString('base64url');

/**
 * Checks whether an invite token string matches the valid format.
 */
const isValidInviteToken = (token) => {
  if (typeof token !== 'string') return false;
  const regex = Group.INVITE_TOKEN_REGEX || INVITE_TOKEN_FALLBACK_REGEX;
  return regex.test(token.trim());
};

/**
 * Returns the viewer's mute status for a given groupId.
 */
const getGroupMuteStatusForUser = (userOrMutedGroups, groupId) => {
  const list = Array.isArray(userOrMutedGroups)
    ? userOrMutedGroups
    : Array.isArray(userOrMutedGroups?.mutedGroups)
    ? userOrMutedGroups.mutedGroups
    : [];
  const targetIdStr = groupId?.toString?.() || '';
  if (!targetIdStr) return { isMuted: false, mutedUntil: null, mode: 'off' };

  const entry = list.find(
    (m) => (m?.group?._id || m?.group)?.toString?.() === targetIdStr
  );
  if (!entry) return { isMuted: false, mutedUntil: null, mode: 'off' };
  if (entry.mutedUntil === null || entry.mutedUntil === undefined) {
    return { isMuted: true, mutedUntil: null, mode: 'always' };
  }
  const untilMs = new Date(entry.mutedUntil).getTime();
  if (Number.isFinite(untilMs) && untilMs > Date.now()) {
    return { isMuted: true, mutedUntil: entry.mutedUntil, mode: 'timed' };
  }
  return { isMuted: false, mutedUntil: null, mode: 'off' };
};

/**
 * Normalizes group settings with safe defaults for legacy group documents.
 */
const normalizeGroupSettings = (rawSettings = {}) => ({
  onlyAdminsCanMessage: Boolean(rawSettings?.onlyAdminsCanMessage),
  onlyAdminsCanEditInfo: Boolean(rawSettings?.onlyAdminsCanEditInfo),
  onlyAdminsCanPin: Boolean(rawSettings?.onlyAdminsCanPin),
  requireAdminApproval: Boolean(rawSettings?.requireAdminApproval),
});

/**
 * Finds a member subdocument inside a Group (works whether user is populated or an ObjectId).
 */
const getMemberEntry = (group, userId) => {
  const target = userId.toString();
  return (group?.members || []).find((m) => {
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
 * Enforces group edit permission: always allows admins, blocks members when onlyAdminsCanEditInfo is ON.
 */
const assertCanEditGroupInfo = async (groupId, userId) => {
  const { group, member } = await assertGroupMember(groupId, userId);
  const settings = normalizeGroupSettings(group.settings);
  if (settings.onlyAdminsCanEditInfo && member.role !== 'admin') {
    throw createHttpError(
      403,
      'Only group admins can edit group info.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return { group, member };
};

/**
 * Enforces group messaging permission: blocks non-admins when onlyAdminsCanMessage is ON.
 */
const assertCanSendGroupMessage = async (groupId, userId) => {
  const { group, member } = await assertGroupMember(groupId, userId);
  const settings = normalizeGroupSettings(group.settings);
  if (settings.onlyAdminsCanMessage && member.role !== 'admin') {
    throw createHttpError(
      403,
      'Only group admins can send messages in this group.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return { group, member };
};

/**
 * Enforces group pinning permission: blocks non-admins when onlyAdminsCanPin is ON.
 */
const assertCanPinGroupMessage = async (groupId, userId) => {
  const { group, member } = await assertGroupMember(groupId, userId);
  const settings = normalizeGroupSettings(group.settings);
  if (settings.onlyAdminsCanPin && member.role !== 'admin') {
    throw createHttpError(
      403,
      'Only group admins can pin or unpin messages in this group.',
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

const populateGroupById = async (groupId) => {
  const populated = await populateRawGroupById(groupId);
  return hydrateAvatarUrls(populated);
};

/**
 * Applies viewer privacy rules (profilePhoto, bio, email, lastSeen, onlineStatus, blocks)
 * to all populated user objects inside a group (and optional lastMessage.sender),
 * while hydrating the group's own S3 photo key safely and keeping secret invite details admin-only.
 */
const sanitizeGroupForViewer = async (
  group,
  viewerUserId,
  viewerPrivacy = null,
  viewerSets = null
) => {
  if (!group) return null;
  const viewerIdStr = viewerUserId.toString();

  const [contactSet, blockedSet, resolvedViewerPrivacy] = await Promise.all([
    viewerSets?.contactSet
      ? Promise.resolve(viewerSets.contactSet)
      : getAcceptedContactIdSet(viewerUserId),
    viewerSets?.blockedSet
      ? Promise.resolve(viewerSets.blockedSet)
      : getBlockedUserIdsFor(viewerUserId).then((ids) => new Set(ids)),
    viewerPrivacy
      ? Promise.resolve(viewerPrivacy)
      : User.findById(viewerUserId)
          .select('settings')
          .lean()
          .then((doc) => normalizeSettings(doc?.settings).privacy),
  ]);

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

  const viewerEntry = getMemberEntry(group, viewerIdStr);
  const isViewerAdmin = viewerEntry?.role === 'admin';
  const inviteActive = Boolean(group.inviteEnabled && group.inviteCode);

  const sanitized = {
    ...group,
    settings: normalizeGroupSettings(group.settings),
    inviteEnabled: inviteActive,
    inviteCode: isViewerAdmin && inviteActive ? group.inviteCode : '',
    inviteUpdatedAt: isViewerAdmin && inviteActive ? group.inviteUpdatedAt || null : null,
    joinRequests: isViewerAdmin
      ? (group.joinRequests || [])
          .map((reqItem) => ({
            requestedAt: reqItem.requestedAt,
            user: sanitizeUser(reqItem.user),
          }))
          .filter((reqItem) => Boolean(reqItem.user?._id))
      : [],
    pinnedMessages: (group.pinnedMessages || [])
      .map((pin) => {
        const msg = pin?.message;
        if (!msg || !msg._id || msg.deletedForEveryone) return null;
        if (
          Array.isArray(msg.deletedFor) &&
          msg.deletedFor.some((uid) => uid.toString() === viewerIdStr)
        ) {
          return null;
        }
        return {
          pinnedAt: pin.pinnedAt,
          pinnedBy: sanitizeUser(pin.pinnedBy),
          message: {
            _id: msg._id,
            type: msg.type,
            text: msg.text || '',
            fileName: msg.file?.name || '',
            createdAt: msg.createdAt,
            sender: sanitizeUser(msg.sender),
          },
        };
      })
      .filter(Boolean),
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
 * Returns a safe, non-sensitive preview object for an active group invite token.
 */
const buildInvitePreview = async (token, viewerUserId = null) => {
  if (!isValidInviteToken(token)) {
    throw createHttpError(
      404,
      'This invite link is invalid or has been turned off.',
      ERROR_CODES.NOT_FOUND
    );
  }

  const group = await Group.findOne({
    inviteCode: token.trim(),
    inviteEnabled: true,
  })
    .select('name description avatar avatarKey settings members joinRequests')
    .lean();

  if (!group) {
    throw createHttpError(
      404,
      'This invite link is invalid or has been turned off.',
      ERROR_CODES.NOT_FOUND
    );
  }

  const viewerIdStr = viewerUserId ? viewerUserId.toString() : '';
  const memberCount = (group.members || []).length;
  const alreadyMember = viewerIdStr ? Boolean(getMemberEntry(group, viewerIdStr)) : false;
  const pendingApproval = viewerIdStr
    ? (group.joinRequests || []).some((r) => {
        const rid = r.user?._id ? r.user._id.toString() : r.user?.toString();
        return rid === viewerIdStr;
      })
    : false;

  const settings = normalizeGroupSettings(group.settings);

  return hydrateAvatarUrls({
    groupId: group._id.toString(),
    name: group.name,
    description: group.description || '',
    avatar: group.avatar || '',
    avatarKey: group.avatarKey || '',
    memberCount,
    maxMembers: Group.MAX_GROUP_MEMBERS,
    requireAdminApproval: settings.requireAdminApproval,
    isFull: memberCount >= Group.MAX_GROUP_MEMBERS,
    authenticated: Boolean(viewerIdStr),
    alreadyMember,
    pendingApproval,
  });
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

  const recipientIds = Array.from(recipientSet);
  let privacyByUserId = new Map();
  if (recipientIds.length > 0 && typeof User.find === 'function') {
    const userDocs = await User.find({ _id: { $in: recipientIds } })
      .select('settings')
      .lean();
    (userDocs || []).forEach((doc) => {
      if (doc?._id) {
        privacyByUserId.set(
          doc._id.toString(),
          normalizeSettings(doc.settings).privacy
        );
      }
    });
  }

  await Promise.all(
    recipientIds.map(async (viewerId) => {
      const sanitizedGroup = await sanitizeGroupForViewer(
        rawGroup,
        viewerId,
        privacyByUserId.get(viewerId) || null
      );
      io.to(viewerId).emit(eventName, buildPayload(sanitizedGroup, viewerId));
    })
  );
};

/**
 * Validates and deduplicates candidate member IDs against the acting admin's contacts & blocks.
 * Other group members who blocked each other do not break the group.
 */
const resolveValidNewMembers = async (
  actingUserId,
  candidateIds = [],
  existingMemberSet = new Set()
) => {
  const actingIdStr = actingUserId.toString();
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

  if (uniqueNewIds.length === 0) {
    return uniqueNewIds;
  }

  const [existingUsers, blockedIds, contactSet] = await Promise.all([
    User.find({ _id: { $in: uniqueNewIds } }).select('_id').lean(),
    getBlockedUserIdsFor(actingIdStr),
    getAcceptedContactIdSet(actingIdStr),
  ]);

  const existingUserSet = new Set(
    (existingUsers || []).map((u) => (u._id || u).toString())
  );
  const blockedSet = new Set(blockedIds || []);

  for (const memberId of uniqueNewIds) {
    if (!existingUserSet.has(memberId)) {
      throw createHttpError(
        404,
        'One of the selected contacts could not be found.',
        ERROR_CODES.USER_NOT_FOUND
      );
    }
    if (blockedSet.has(memberId)) {
      throw createHttpError(
        403,
        'This person cannot be added right now.',
        ERROR_CODES.NOT_ALLOWED
      );
    }
    if (!contactSet.has(memberId)) {
      throw createHttpError(
        403,
        'You can only add people from your contacts.',
        ERROR_CODES.NOT_ALLOWED
      );
    }
  }

  return uniqueNewIds;
};

/**
 * Persists a group system message in MongoDB and broadcasts privacy-filtered sender
 * payloads per member.
 */
const createSystemMessageAndEmit = async (
  io,
  groupId,
  actorUserId,
  text,
  options = {}
) => {
  const messagePayload = {
    sender: actorUserId,
    group: groupId,
    type: 'system',
    text,
    seen: Boolean(options?.seen),
  };
  if (options?.callMeta) {
    messagePayload.callMeta = options.callMeta;
  }
  if (options?.createdAt) {
    messagePayload.createdAt = options.createdAt;
  }

  const sysMsg = await Message.create(messagePayload);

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

/**
 * Permanently deletes a group, all its messages, its S3 photo and all message S3 files,
 * removes user mute references, emits "group:deleted", and evicts all member sockets.
 */
const permanentlyDeleteGroupResources = async ({
  group,
  io = null,
  deletedByUser = null,
  extraRoomRecipientIds = [],
}) => {
  const groupIdStr = group._id.toString();
  const roomName = getGroupRoomName(group._id);

  try {
    const { endGroupCallForDeletedGroup } = require('../socket/groupCallManager');
    await endGroupCallForDeletedGroup(io, groupIdStr);
  } catch (err) {
    console.error('Failed to end group call on delete:', err?.message);
  }

  const mediaMessages = await Message.find({
    group: group._id,
    'file.key': { $exists: true, $ne: '' },
  })
    .select('file.key')
    .lean();

  const s3KeySet = new Set();
  if (group.avatarKey) s3KeySet.add(group.avatarKey);
  (mediaMessages || []).forEach((m) => {
    if (m?.file?.key) s3KeySet.add(m.file.key);
  });

  const memberIdSet = new Set([
    ...(group.members || []).map((m) => (m.user?._id || m.user).toString()),
    ...extraRoomRecipientIds.map((id) => id.toString()),
  ]);

  await Promise.all([
    Group.deleteOne({ _id: group._id }),
    Message.deleteMany({ group: group._id }),
    Call.deleteMany({ group: group._id }),
    typeof User.updateMany === 'function'
      ? User.updateMany(
          { 'mutedGroups.group': group._id },
          { $pull: { mutedGroups: { group: group._id } } }
        ).catch(() => {})
      : Promise.resolve(),
  ]);

  await Promise.all(
    Array.from(s3KeySet).map((key) =>
      deleteObjectFromS3(key).catch((err) => {
        console.error('Failed to delete group S3 object:', err?.message);
      })
    )
  );

  if (io) {
    const deletePayload = {
      groupId: groupIdStr,
      deletedBy: deletedByUser?._id?.toString?.() || null,
      deletedByName: deletedByUser?.name || '',
    };
    io.to(roomName).emit('group:deleted', deletePayload);
    memberIdSet.forEach((uid) => {
      io.to(uid).emit('group:deleted', deletePayload);
    });
    await Promise.all(
      Array.from(memberIdSet).map((uid) => io.in(uid).socketsLeave(roomName))
    );
  }

  return {
    deletedGroupId: groupIdStr,
    deletedS3KeysCount: s3KeySet.size,
  };
};

module.exports = {
  getGroupRoomName,
  generateInviteToken,
  isValidInviteToken,
  getGroupMuteStatusForUser,
  normalizeGroupSettings,
  getMemberEntry,
  assertGroupMember,
  assertGroupAdmin,
  assertCanEditGroupInfo,
  assertCanSendGroupMessage,
  assertCanPinGroupMessage,
  isUserGroupMember,
  populateRawGroupById,
  populateGroupById,
  sanitizeGroupForViewer,
  buildInvitePreview,
  emitSanitizedGroupEvent,
  resolveValidNewMembers,
  createSystemMessageAndEmit,
  permanentlyDeleteGroupResources,
};
