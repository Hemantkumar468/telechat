const cookie = require('cookie');
const mongoose = require('mongoose');
const Message = require('../models/Message');
const User = require('../models/User');
const Group = require('../models/Group');
const { verifyTokenAndGetUser } = require('../middleware/authMiddleware');
const { canUsersChat, getBlockedUserIdsFor } = require('../utils/relationship');
const { validateOutgoingMessageContent } = require('../utils/mediaValidation');
const { getGroupRoomName, isUserGroupMember } = require('../utils/groupHelpers');
const { hydrateMessageMedia, hydrateAvatarUrls } = require('../utils/s3Media');
const { ERROR_CODES } = require('../utils/AppError');
const {
  normalizeSettings,
  canViewerSeeField,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const {
  registerCallHandlers,
  handleSocketDisconnect,
} = require('./callManager');

// Tracks active socket connections per userId: Map<string, Set<string>>
// Using a Set handles multiple open browser tabs per user accurately.
const onlineUsers = new Map();

/**
 * Emits a standardized { success: false, code, message } error over Socket.io
 * and passes the same object to the acknowledgement callback when provided.
 */
const sendSocketError = (socket, ack, code, message) => {
  const payload = {
    success: false,
    code: code || ERROR_CODES.SERVER_ERROR,
    message: message || 'Something went wrong. Please try again.',
  };
  socket.emit('error:message', payload);
  return ack(payload);
};

/**
 * Validates that a target user ID from a socket payload is a valid ObjectId
 * and is not the same as the authenticated sender.
 */
const isValidTargetUserId = (targetId, ownUserId) =>
  typeof targetId === 'string' &&
  mongoose.Types.ObjectId.isValid(targetId) &&
  targetId !== ownUserId;

/**
 * Broadcasts user:online or user:offline for targetUserId to every currently
 * connected viewer strictly according to targetUserId's privacy.onlineStatus
 * and block rules.
 */
const syncUserPresence = async (io, targetUserId) => {
  if (!io || !targetUserId) return;
  const targetIdStr = targetUserId.toString();

  try {
    const [targetUser, contactSet, blockedIds] = await Promise.all([
      User.findById(targetIdStr).select('settings').lean(),
      getAcceptedContactIdSet(targetIdStr),
      getBlockedUserIdsFor(targetIdStr),
    ]);

    const blockedSet = new Set(blockedIds);
    const isOnline =
      onlineUsers.has(targetIdStr) && onlineUsers.get(targetIdStr).size > 0;
    const onlineSetting = normalizeSettings(targetUser?.settings).privacy.onlineStatus;

    for (const viewerId of onlineUsers.keys()) {
      if (viewerId === targetIdStr) continue;
      const canSee =
        isOnline &&
        canViewerSeeField(
          onlineSetting,
          contactSet.has(viewerId),
          blockedSet.has(viewerId)
        );
      io.to(viewerId).emit(canSee ? 'user:online' : 'user:offline', {
        userId: targetIdStr,
      });
    }
  } catch (err) {
    console.error('Failed to sync user presence:', err.message);
  }
};

/**
 * Notifies non-blocked connected viewers that targetUserId changed their privacy settings
 * so open chats, contact lists, and profile drawers refresh immediately without exposing settings.
 */
const emitPrivacyUpdated = async (io, targetUserId) => {
  if (!io || !targetUserId) return;
  const targetIdStr = targetUserId.toString();

  try {
    const blockedIds = await getBlockedUserIdsFor(targetIdStr);
    const blockedSet = new Set(blockedIds);

    io.to(targetIdStr).emit('privacy:updated', { userId: targetIdStr });

    for (const viewerId of onlineUsers.keys()) {
      if (viewerId === targetIdStr || blockedSet.has(viewerId)) continue;
      io.to(viewerId).emit('privacy:updated', { userId: targetIdStr });
    }
  } catch (err) {
    console.error('Failed to emit privacy:updated:', err.message);
  }
};

/**
 * Sends the initial filtered online-user list to a newly connected socket,
 * respecting each online user's onlineStatus privacy setting and blocks.
 */
const sendFilteredOnlineList = async (socket, viewerId) => {
  try {
    const candidateIds = Array.from(onlineUsers.keys()).filter(
      (id) => id !== viewerId
    );
    if (candidateIds.length === 0) {
      socket.emit('users:online_list', []);
      return;
    }

    const [viewerContacts, viewerBlockedIds, onlineUserDocs] = await Promise.all([
      getAcceptedContactIdSet(viewerId),
      getBlockedUserIdsFor(viewerId),
      User.find({ _id: { $in: candidateIds } }).select('settings').lean(),
    ]);

    const blockedSet = new Set(viewerBlockedIds);
    const visibleOnlineIds = onlineUserDocs
      .filter((doc) => {
        const uid = doc._id.toString();
        const onlineSetting = normalizeSettings(doc.settings).privacy.onlineStatus;
        return canViewerSeeField(
          onlineSetting,
          viewerContacts.has(uid),
          blockedSet.has(uid)
        );
      })
      .map((doc) => doc._id.toString());

    if (socket.connected) {
      socket.emit('users:online_list', visibleOnlineIds);
    }
  } catch (err) {
    console.error('Failed to send online list:', err.message);
  }
};

/**
 * Registers Socket.io authentication middleware and real-time chat events.
 */
const initializeSocket = (io) => {
  // 1. Authenticate every Socket.io handshake using a short-lived socket token (or httpOnly cookie fallback)
  io.use(async (socket, next) => {
    try {
      const authToken =
        typeof socket.handshake.auth?.token === 'string'
          ? socket.handshake.auth.token.trim()
          : '';

      let user;
      if (authToken) {
        user = await verifyTokenAndGetUser(authToken, { expectedPurpose: 'socket' });
      } else {
        const rawCookie = socket.handshake.headers.cookie || '';
        const cookies = cookie.parse(rawCookie);
        user = await verifyTokenAndGetUser(cookies.token);
      }

      // Attach verified user details from the database (never trust client input)
      socket.user = user;
      socket.userId = user._id.toString();
      next();
    } catch (error) {
      const authErr = new Error('Your session has ended. Please sign in again.');
      authErr.data = {
        success: false,
        code: ERROR_CODES.AUTH_REQUIRED,
        message: 'Your session has ended. Please sign in again.',
      };
      next(authErr);
    }
  });

  // 2. Handle authenticated socket connections
  io.on('connection', (socket) => {
    const userId = socket.userId;

    // Join personal room for 1-to-1 events and live room management
    socket.join(userId);

    // Join all group rooms ("group:<id>") that this user belongs to
    Group.find({ 'members.user': userId })
      .select('_id')
      .lean()
      .then((groups) => {
        if (!socket.connected) return;
        groups.forEach((g) => socket.join(getGroupRoomName(g._id)));
      })
      .catch((err) => {
        console.error('Failed to join user group rooms:', err.message);
      });

    // Track online status across multiple tabs
    const isFirstConnection = !onlineUsers.has(userId);
    if (isFirstConnection) {
      onlineUsers.set(userId, new Set());
    }
    onlineUsers.get(userId).add(socket.id);

    // Send filtered list of currently online users according to their privacy settings
    sendFilteredOnlineList(socket, userId);

    if (isFirstConnection) {
      User.updateOne({ _id: userId }, { $set: { lastSeen: new Date() } }).catch(() => { });
      syncUserPresence(io, userId);
    }

    // Register 1-to-1 WebRTC voice/video call signaling handlers
    registerCallHandlers(io, socket, { isUserOnline });

    // 3. Real-time 1-to-1 messaging ("message:send" -> save to DB -> "message:receive")
    socket.on('message:send', async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => { };
      try {
        if (!payload || typeof payload !== 'object') {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.VALIDATION_ERROR,
            'Could not send message. Please try again.'
          );
        }

        // Security: senderId ALWAYS comes from the verified JWT, never from payload
        const senderId = userId;
        const { receiverId } = payload;

        if (!isValidTargetUserId(receiverId, senderId)) {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.VALIDATION_ERROR,
            'Please choose a contact to message.'
          );
        }

        let validatedContent;
        try {
          validatedContent = validateOutgoingMessageContent(payload, senderId);
        } catch (contentErr) {
          return sendSocketError(
            socket,
            ack,
            contentErr.code || ERROR_CODES.VALIDATION_ERROR,
            contentErr.message
          );
        }

        const receiverExists = await User.exists({ _id: receiverId });
        if (!receiverExists) {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.USER_NOT_FOUND,
            'This user could not be found.'
          );
        }

        // Re-check accepted connection and block status on every message
        const access = await canUsersChat(senderId, receiverId);
        if (!access.allowed) {
          return sendSocketError(
            socket,
            ack,
            access.code || ERROR_CODES.NOT_ALLOWED,
            access.message
          );
        }

        // Save to MongoDB BEFORE emitting to any socket room
        const savedMessage = await Message.create({
          sender: senderId,
          receiver: receiverId,
          type: validatedContent.type,
          text: validatedContent.text,
          ...(validatedContent.file && { file: validatedContent.file }),
          ...(validatedContent.duration > 0 && { duration: validatedContent.duration }),
          seen: false,
        });

        const messageData = await hydrateMessageMedia(savedMessage);

        // Deliver to receiver's private room and sync across all sender tabs
        io.to(receiverId).emit('message:receive', messageData);
        io.to(senderId).emit('message:receive', messageData);

        return ack({ success: true, message: messageData });
      } catch (error) {
        console.error('Socket message:send error:', error.message);
        return sendSocketError(
          socket,
          ack,
          ERROR_CODES.SERVER_ERROR,
          'Could not send your message. Please try again.'
        );
      }
    });

    // 4. Real-time Group messaging ("group:message:send" -> save to DB -> "group:message:receive")
    socket.on('group:message:send', async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => { };
      try {
        if (!payload || typeof payload !== 'object') {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.VALIDATION_ERROR,
            'Could not send message. Please try again.'
          );
        }

        const senderId = userId;
        const { groupId } = payload;

        if (typeof groupId !== 'string' || !mongoose.Types.ObjectId.isValid(groupId)) {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.VALIDATION_ERROR,
            'Please choose a valid group.'
          );
        }

        let validatedContent;
        try {
          validatedContent = validateOutgoingMessageContent(payload, senderId);
        } catch (contentErr) {
          return sendSocketError(
            socket,
            ack,
            contentErr.code || ERROR_CODES.VALIDATION_ERROR,
            contentErr.message
          );
        }

        // Re-check group membership in MongoDB (handles removed/left users still connected)
        const groupDoc = await Group.findOne({ _id: groupId, 'members.user': senderId })
          .select('members')
          .lean();
        if (!groupDoc) {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.NOT_ALLOWED,
            'You are not a member of this group.'
          );
        }

        // Save to MongoDB BEFORE emitting to group room
        const savedMessage = await Message.create({
          sender: senderId,
          group: groupId,
          type: validatedContent.type,
          text: validatedContent.text,
          ...(validatedContent.file && { file: validatedContent.file }),
          ...(validatedContent.duration > 0 && { duration: validatedContent.duration }),
          seen: false,
        });

        await savedMessage.populate(
          'sender',
          'name username bio email avatar avatarKey lastSeen settings createdAt'
        );
        const rawSender = savedMessage.sender;
        const baseMessage = await hydrateMessageMedia(savedMessage);

        const memberIds = (groupDoc.members || []).map((m) => m.user.toString());
        const onlineMemberIds = memberIds.filter(
          (mid) => mid !== senderId && onlineUsers.has(mid)
        );

        const [senderContactSet, senderBlockedIds, recipientDocs] = await Promise.all([
          getAcceptedContactIdSet(senderId),
          getBlockedUserIdsFor(senderId),
          onlineMemberIds.length > 0
            ? User.find({ _id: { $in: onlineMemberIds } }).select('settings').lean()
            : Promise.resolve([]),
        ]);
        const blockedSet = new Set(senderBlockedIds);
        const viewerPrivacyById = new Map(
          recipientDocs.map((doc) => [
            doc._id.toString(),
            normalizeSettings(doc.settings).privacy,
          ])
        );

        const senderMessageData = {
          ...baseMessage,
          sender: formatUserForViewer(rawSender, { isSelf: true }),
        };
        await hydrateAvatarUrls(senderMessageData);
        io.to(senderId).emit('group:message:receive', senderMessageData);

        await Promise.all(
          onlineMemberIds.map(async (viewerId) => {
            const memberPayload = {
              ...baseMessage,
              sender: formatUserForViewer(rawSender, {
                isContact: senderContactSet.has(viewerId),
                isBlocked: blockedSet.has(viewerId),
                viewerPrivacy: viewerPrivacyById.get(viewerId),
              }),
            };
            await hydrateAvatarUrls(memberPayload);
            io.to(viewerId).emit('group:message:receive', memberPayload);
          })
        );

        return ack({ success: true, message: senderMessageData });
      } catch (error) {
        console.error('Socket group:message:send error:', error.message);
        return sendSocketError(
          socket,
          ack,
          ERROR_CODES.SERVER_ERROR,
          'Could not send your message. Please try again.'
        );
      }
    });

    // 5. Group typing indicators
    socket.on('group:typing', async (payload) => {
      const groupId = payload?.groupId;
      if (typeof groupId !== 'string' || !mongoose.Types.ObjectId.isValid(groupId)) {
        return;
      }

      const isMember = await isUserGroupMember(groupId, userId);
      if (!isMember) return;

      const isTyping = payload?.isTyping === undefined ? true : Boolean(payload.isTyping);

      socket.to(getGroupRoomName(groupId)).emit('group:typing', {
        groupId,
        userId,
        userName: socket.user.name,
        isTyping,
      });
    });

    // 6. 1-to-1 Typing indicators
    socket.on('typing:start', async (payload) => {
      const receiverId = payload?.receiverId;
      if (!isValidTargetUserId(receiverId, userId)) return;

      const access = await canUsersChat(userId, receiverId);
      if (!access.allowed) return;

      io.to(receiverId).emit('typing:start', { senderId: userId });
    });

    socket.on('typing:stop', async (payload) => {
      const receiverId = payload?.receiverId;
      if (!isValidTargetUserId(receiverId, userId)) return;

      const access = await canUsersChat(userId, receiverId);
      if (!access.allowed) return;

      io.to(receiverId).emit('typing:stop', { senderId: userId });
    });

    // 7. Real-time "seen" receipts when a user views incoming 1-to-1 messages
    socket.on('message:seen', async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => { };
      try {
        const senderId = payload?.senderId;
        if (!isValidTargetUserId(senderId, userId)) {
          return sendSocketError(
            socket,
            ack,
            ERROR_CODES.VALIDATION_ERROR,
            'Could not mark messages as seen.'
          );
        }

        const access = await canUsersChat(userId, senderId);
        if (!access.allowed) {
          return sendSocketError(
            socket,
            ack,
            access.code || ERROR_CODES.NOT_ALLOWED,
            access.message
          );
        }

        const result = await Message.updateMany(
          {
            sender: senderId,
            receiver: userId,
            seen: false,
          },
          { $set: { seen: true } }
        );

        if (result.modifiedCount > 0) {
          io.to(senderId).emit('message:seen', { byUserId: userId });
        }

        return ack({ success: true, modifiedCount: result.modifiedCount });
      } catch (error) {
        console.error('Socket message:seen error:', error.message);
        return sendSocketError(
          socket,
          ack,
          ERROR_CODES.SERVER_ERROR,
          'Could not update read status.'
        );
      }
    });

    // 8. Disconnect handling
    socket.on('disconnect', () => {
      const userSockets = onlineUsers.get(userId);
      if (userSockets) {
        userSockets.delete(socket.id);

        // Only emit "user:offline" and update lastSeen when the last active tab disconnects
        if (userSockets.size === 0) {
          onlineUsers.delete(userId);
          User.updateOne({ _id: userId }, { $set: { lastSeen: new Date() } }).catch(() => { });
          syncUserPresence(io, userId);
        }
      }

      handleSocketDisconnect(io, socket, { isUserOnline }).catch((err) => {
        console.error('Call disconnect cleanup error:', err.message);
      });
    });
  });
};

const isUserOnline = (targetUserId) => {
  if (!targetUserId) return false;
  const sockets = onlineUsers.get(targetUserId.toString());
  return Boolean(sockets && sockets.size > 0);
};

initializeSocket.syncUserPresence = syncUserPresence;
initializeSocket.emitPrivacyUpdated = emitPrivacyUpdated;
initializeSocket.isUserOnline = isUserOnline;

module.exports = initializeSocket;
