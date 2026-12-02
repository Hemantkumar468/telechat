const mongoose = require('mongoose');
const Message = require('../models/Message');
const Group = require('../models/Group');
const User = require('../models/User');
const { deleteObjectFromS3 } = require('../config/s3');
const { assertCanChat, getBlockedUserIdsFor } = require('./relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('./privacy');
const {
  getGroupRoomName,
  assertGroupMember,
  populateRawGroupById,
  emitSanitizedGroupEvent,
} = require('./groupHelpers');
const { hydrateMessageMedia, hydrateMessagesList } = require('./s3Media');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('./AppError');

const DELETE_FOR_EVERYONE_WINDOW_MS = 48 * 60 * 60 * 1000;
const DELETED_PLACEHOLDER_TEXT = 'This message was deleted';
const USER_POPULATE_FIELDS =
  'name username bio email avatar avatarKey lastSeen settings createdAt';
const REPLY_SELECT_FIELDS =
  'sender receiver group type text file deletedForEveryone deletedFor createdAt';

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const getIdString = (val) => {
  if (!val) return '';
  if (val._id) return val._id.toString();
  return val.toString();
};

/**
 * Formats a single Message (including sender, replyTo, mentions, receipt counts, and delete state)
 * for a specific viewer without leaking hidden profile fields, deleted content, or internal S3 keys.
 */
const formatMessageForViewer = async (
  rawMsg,
  viewerUserId,
  { contactSet = new Set(), blockedSet = new Set(), viewerPrivacy = null } = {}
) => {
  if (!rawMsg) return null;
  const viewerIdStr = viewerUserId.toString();
  const base = typeof rawMsg.toObject === 'function' ? rawMsg.toObject() : { ...rawMsg };

  const sanitizeUser = (u) => {
    if (!u || typeof u !== 'object' || !u._id) return u;
    const uid = u._id.toString();
    if (uid === viewerIdStr) {
      return formatUserForViewer(u, { isSelf: true });
    }
    return formatUserForViewer(u, {
      isContact: contactSet.has(uid),
      isBlocked: blockedSet.has(uid),
      viewerPrivacy: viewerPrivacy || undefined,
    });
  };

  if (base.sender && typeof base.sender === 'object' && base.sender._id) {
    base.sender = sanitizeUser(base.sender);
  }

  // Format quoted reply preview safely per viewer
  if (base.replyTo && typeof base.replyTo === 'object' && base.replyTo._id) {
    const r = base.replyTo;
    const deletedForViewer =
      Boolean(r.deletedForEveryone) ||
      (Array.isArray(r.deletedFor) &&
        r.deletedFor.some((uid) => uid.toString() === viewerIdStr));

    base.replyTo = {
      _id: r._id,
      sender: sanitizeUser(r.sender),
      type: deletedForViewer ? 'text' : r.type || 'text',
      text: deletedForViewer ? DELETED_PLACEHOLDER_TEXT : r.text || '',
      fileName: deletedForViewer ? '' : r.file?.name || '',
      deletedForEveryone: deletedForViewer,
      createdAt: r.createdAt,
    };
  }

  if (Array.isArray(base.mentions)) {
    base.mentions = base.mentions
      .map((m) =>
        m && typeof m === 'object' && m._id
          ? { _id: m._id, name: m.name, username: m.username || '' }
          : null
      )
      .filter(Boolean);
  } else {
    base.mentions = [];
  }

  const deliveredArr = Array.isArray(base.deliveredTo) ? base.deliveredTo : [];
  const seenArr = Array.isArray(base.seenBy) ? base.seenBy : [];
  base.deliveredCount = deliveredArr.filter(
    (d) => getIdString(d.user) !== getIdString(base.sender)
  ).length;
  base.seenCount = seenArr.filter(
    (s) => getIdString(s.user) !== getIdString(base.sender)
  ).length;

  // Enforce placeholder cleanliness if message was deleted for everyone
  if (base.deletedForEveryone) {
    base.type = 'text';
    base.text = DELETED_PLACEHOLDER_TEXT;
    base.file = undefined;
    base.statusReply = undefined;
    base.duration = 0;
    base.mentions = [];
    base.forwarded = false;
  }

  // Never expose internal deletion or raw receipt arrays in list/socket payloads
  delete base.deletedFor;
  delete base.deliveredTo;
  delete base.seenBy;

  return hydrateMessageMedia(base);
};

/**
 * Formats an array of messages for a single viewer efficiently (fetches viewer privacy/contacts once).
 */
const formatMessagesForViewer = async (messages = [], viewerUserId, preloadedContext = null) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  let ctx = preloadedContext;
  if (!ctx) {
    const [contactSet, blockedIds, viewerDoc] = await Promise.all([
      getAcceptedContactIdSet(viewerUserId),
      getBlockedUserIdsFor(viewerUserId),
      User.findById(viewerUserId).select('settings').lean(),
    ]);
    ctx = {
      contactSet,
      blockedSet: new Set(blockedIds),
      viewerPrivacy: normalizeSettings(viewerDoc?.settings).privacy,
    };
  }

  const hydrated = await hydrateMessagesList(messages);
  return Promise.all(hydrated.map((m) => formatMessageForViewer(m, viewerUserId, ctx)));
};

/**
 * Populates sender, replyTo (with sender), and mentions on a single Mongoose Message document.
 */
const populateMessageRelations = async (messageDoc) => {
  if (!messageDoc) return messageDoc;
  await messageDoc.populate([
    { path: 'sender', select: USER_POPULATE_FIELDS },
    { path: 'mentions', select: 'name username' },
    {
      path: 'replyTo',
      select: REPLY_SELECT_FIELDS,
      populate: { path: 'sender', select: USER_POPULATE_FIELDS },
    },
  ]);
  return messageDoc;
};

/**
 * Validates replyTo target belongs to the active chat and resolves valid group @mentions.
 */
const validateReplyAndMentions = async ({
  replyToId,
  mentionIds = [],
  text = '',
  groupId = null,
  receiverId = null,
  senderId,
  groupMembers = [],
}) => {
  let validatedReplyId = null;

  if (replyToId) {
    if (typeof replyToId !== 'string' && !(replyToId instanceof mongoose.Types.ObjectId)) {
      throw createHttpError(400, 'Please pick a valid message to reply to.', ERROR_CODES.VALIDATION_ERROR);
    }
    const replyStr = replyToId.toString().trim();
    if (!mongoose.Types.ObjectId.isValid(replyStr)) {
      throw createHttpError(400, 'Please pick a valid message to reply to.', ERROR_CODES.VALIDATION_ERROR);
    }

    const target = await Message.findById(replyStr)
      .select('sender receiver group deletedForEveryone deletedFor')
      .lean();
    if (!target) {
      throw createHttpError(404, 'The message you replied to could not be found.', ERROR_CODES.NOT_FOUND);
    }

    const senderStr = senderId.toString();
    const deletedForSender =
      Boolean(target.deletedForEveryone) ||
      (Array.isArray(target.deletedFor) && target.deletedFor.some((uid) => uid.toString() === senderStr));
    if (deletedForSender) {
      throw createHttpError(400, 'You cannot reply to a deleted message.', ERROR_CODES.VALIDATION_ERROR);
    }

    if (groupId) {
      if (!target.group || target.group.toString() !== groupId.toString()) {
        throw createHttpError(403, 'You can only reply to messages inside this group.', ERROR_CODES.NOT_ALLOWED);
      }
    } else if (receiverId) {
      const s = target.sender?.toString();
      const r = target.receiver?.toString();
      const targetPairOk =
        !target.group &&
        ((s === senderStr && r === receiverId.toString()) ||
          (s === receiverId.toString() && r === senderStr));
      if (!targetPairOk) {
        throw createHttpError(403, 'You can only reply to messages inside this chat.', ERROR_CODES.NOT_ALLOWED);
      }
    }

    validatedReplyId = target._id;
  }

  let validatedMentions = [];
  if (groupId && Array.isArray(groupMembers) && groupMembers.length > 0) {
    const memberIdList = groupMembers.map((m) => getIdString(m.user)).filter(Boolean);
    const memberIdSet = new Set(memberIdList);
    const resolvedMentionSet = new Set();

    if (Array.isArray(mentionIds)) {
      for (const rawMid of mentionIds) {
        if (!rawMid) continue;
        const midStr = rawMid.toString().trim();
        if (mongoose.Types.ObjectId.isValid(midStr) && memberIdSet.has(midStr)) {
          resolvedMentionSet.add(midStr);
        }
      }
    }

    if (typeof text === 'string' && text.includes('@')) {
      const memberDocs = await User.find({ _id: { $in: memberIdList } })
        .select('username')
        .lean();
      const idByUsername = new Map();
      memberDocs.forEach((u) => {
        if (u.username) {
          idByUsername.set(u.username.toLowerCase(), u._id.toString());
        }
      });

      const regex = /(?:^|[\s(])@([a-zA-Z0-9_]{2,32})\b/g;
      let match;
      while ((match = regex.exec(text)) !== null) {
        const matchedUid = idByUsername.get(match[1].toLowerCase());
        if (matchedUid) {
          resolvedMentionSet.add(matchedUid);
        }
      }
    }

    validatedMentions = Array.from(resolvedMentionSet);
  }

  return {
    replyTo: validatedReplyId,
    mentions: validatedMentions,
  };
};

/**
 * Verifies userId is allowed to view/act on a Message (DM participant + canChat, or Group member).
 */
const assertCanAccessMessage = async (message, userId) => {
  const myId = userId.toString();

  if (message.group) {
    const { group, member } = await assertGroupMember(message.group, userId);
    return {
      isGroup: true,
      group,
      isGroupAdmin: member.role === 'admin',
      isSender: getIdString(message.sender) === myId,
      partnerId: null,
    };
  }

  const senderId = getIdString(message.sender);
  const receiverId = getIdString(message.receiver);
  if (senderId !== myId && receiverId !== myId) {
    throw createHttpError(403, 'You cannot access this message.', ERROR_CODES.NOT_ALLOWED);
  }

  const partnerId = senderId === myId ? receiverId : senderId;
  await assertCanChat(myId, partnerId);

  return {
    isGroup: false,
    group: null,
    isGroupAdmin: false,
    isSender: senderId === myId,
    partnerId,
  };
};

/**
 * Deletes a message either for the acting user only ("me") or for everyone ("everyone"),
 * removing S3 files and updating group pins atomically, then notifying rooms live.
 */
const deleteMessageForScope = async ({ messageId, scope, actorUser, io }) => {
  if (!mongoose.Types.ObjectId.isValid(messageId)) {
    throw createHttpError(400, 'Please pick a valid message.', ERROR_CODES.VALIDATION_ERROR);
  }
  if (scope !== 'me' && scope !== 'everyone') {
    throw createHttpError(
      400,
      'Please choose Delete for me or Delete for everyone.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const message = await Message.findById(messageId);
  if (!message) {
    throw createHttpError(404, 'This message could not be found.', ERROR_CODES.NOT_FOUND);
  }

  const myId = actorUser._id.toString();
  const { isGroup, group, isGroupAdmin, isSender, partnerId } = await assertCanAccessMessage(
    message,
    actorUser._id
  );

  const conversationType = isGroup ? 'group' : 'direct';
  const groupIdStr = isGroup ? group._id.toString() : null;
  const senderIdStr = getIdString(message.sender);
  const receiverIdStr = getIdString(message.receiver);

  if (scope === 'me') {
    await Message.updateOne(
      { _id: message._id },
      { $addToSet: { deletedFor: actorUser._id } }
    );

    if (io) {
      io.to(myId).emit('message:deleted', {
        messageId: message._id.toString(),
        scope: 'me',
        conversationType,
        groupId: groupIdStr,
        partnerId,
        deletedBy: myId,
      });
    }

    return {
      messageId: message._id.toString(),
      scope: 'me',
      conversationType,
      groupId: groupIdStr,
      partnerId,
    };
  }

  // scope === 'everyone'
  if (message.type === 'system') {
    throw createHttpError(
      400,
      'System notices cannot be deleted for everyone.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  if (message.deletedForEveryone) {
    return {
      messageId: message._id.toString(),
      scope: 'everyone',
      alreadyDeleted: true,
      conversationType,
      groupId: groupIdStr,
      partnerId,
    };
  }

  if (isGroup) {
    if (!isGroupAdmin && !isSender) {
      throw createHttpError(
        403,
        'Only the sender or a group admin can delete this message for everyone.',
        ERROR_CODES.NOT_ALLOWED
      );
    }
    if (!isGroupAdmin && isSender) {
      const ageMs = Date.now() - new Date(message.createdAt).getTime();
      if (ageMs > DELETE_FOR_EVERYONE_WINDOW_MS) {
        throw createHttpError(
          403,
          'You can only delete your own messages for everyone within 48 hours.',
          ERROR_CODES.NOT_ALLOWED
        );
      }
    }
  } else {
    if (!isSender) {
      throw createHttpError(
        403,
        'You can only delete your own messages for everyone.',
        ERROR_CODES.NOT_ALLOWED
      );
    }
    const ageMs = Date.now() - new Date(message.createdAt).getTime();
    if (ageMs > DELETE_FOR_EVERYONE_WINDOW_MS) {
      throw createHttpError(
        403,
        'You can only delete messages for everyone within 48 hours.',
        ERROR_CODES.NOT_ALLOWED
      );
    }
  }

  const s3KeyToDelete = message.file?.key || '';
  message.type = 'text';
  message.text = DELETED_PLACEHOLDER_TEXT;
  message.file = undefined;
  message.duration = 0;
  message.mentions = [];
  message.forwarded = false;
  message.deletedForEveryone = true;
  message.deletedAt = new Date();
  message.deletedBy = actorUser._id;
  await message.save();

  if (s3KeyToDelete) {
    await deleteObjectFromS3(s3KeyToDelete).catch((err) => {
      console.error('Failed to remove deleted message file from S3:', err?.message);
    });
  }

  // If this deleted message was pinned in a group, remove it from pinnedMessages live
  if (isGroup && Array.isArray(group.pinnedMessages) && group.pinnedMessages.length > 0) {
    const prevCount = group.pinnedMessages.length;
    group.pinnedMessages = group.pinnedMessages.filter(
      (p) => getIdString(p.message) !== message._id.toString()
    );
    if (group.pinnedMessages.length !== prevCount) {
      await group.save();
      if (io) {
        const rawGroup = await populateRawGroupById(group._id);
        await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
          group: g,
        }));
      }
    }
  }

  const eventPayload = {
    messageId: message._id.toString(),
    scope: 'everyone',
    conversationType,
    groupId: groupIdStr,
    senderId: senderIdStr,
    receiverId: receiverIdStr,
    deletedBy: myId,
    deletedAt: message.deletedAt,
    text: DELETED_PLACEHOLDER_TEXT,
  };

  if (io) {
    if (isGroup) {
      io.to(getGroupRoomName(group._id)).emit('message:deleted', eventPayload);
    } else {
      io.to(senderIdStr).to(receiverIdStr).emit('message:deleted', eventPayload);
    }
  }

  return eventPayload;
};

/**
 * Marks unread incoming group messages as delivered and seen by viewerUserId and emits receipt event.
 */
const markGroupMessagesSeenForUser = async ({ groupId, viewerUserId, io }) => {
  await assertGroupMember(groupId, viewerUserId);
  const now = new Date();

  const unseenDocs = await Message.find({
    group: groupId,
    sender: { $ne: viewerUserId },
    type: { $ne: 'system' },
    deletedForEveryone: { $ne: true },
    deletedFor: { $ne: viewerUserId },
    'seenBy.user': { $ne: viewerUserId },
  })
    .select('_id deliveredTo seenBy')
    .lean();

  if (unseenDocs.length === 0) {
    return { messageIds: [], seenAt: now };
  }

  const unseenIds = unseenDocs.map((m) => m._id);

  // Add to seenBy for all unseen messages, and ensure deliveredTo also contains viewerUserId
  await Promise.all([
    Message.updateMany(
      { _id: { $in: unseenIds }, 'seenBy.user': { $ne: viewerUserId } },
      { $push: { seenBy: { user: viewerUserId, at: now } } }
    ),
    Message.updateMany(
      { _id: { $in: unseenIds }, 'deliveredTo.user': { $ne: viewerUserId } },
      { $push: { deliveredTo: { user: viewerUserId, at: now } } }
    ),
  ]);

  const messageIdStrings = unseenIds.map((id) => id.toString());

  if (io) {
    io.to(getGroupRoomName(groupId)).emit('group:message:receipt', {
      groupId: groupId.toString(),
      userId: viewerUserId.toString(),
      messageIds: messageIdStrings,
      seenAt: now,
    });
  }

  return { messageIds: messageIdStrings, seenAt: now };
};

module.exports = {
  DELETE_FOR_EVERYONE_WINDOW_MS,
  DELETED_PLACEHOLDER_TEXT,
  USER_POPULATE_FIELDS,
  REPLY_SELECT_FIELDS,
  formatMessageForViewer,
  formatMessagesForViewer,
  populateMessageRelations,
  validateReplyAndMentions,
  assertCanAccessMessage,
  deleteMessageForScope,
  markGroupMessagesSeenForUser,
};
