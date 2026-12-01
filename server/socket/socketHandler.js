const cookie = require('cookie');
const mongoose = require('mongoose');
const Message = require('../models/Message');
const User = require('../models/User');
const Group = require('../models/Group');
const { verifyTokenAndGetUser } = require('../middleware/authMiddleware');
const { canUsersChat } = require('../utils/relationship');
const { validateOutgoingMessageContent } = require('../utils/mediaValidation');
const { getGroupRoomName, isUserGroupMember } = require('../utils/groupHelpers');

// Tracks active socket connections per userId: Map<string, Set<string>>
// Using a Set handles multiple open browser tabs per user accurately.
const onlineUsers = new Map();

/**
 * Validates that a target user ID from a socket payload is a valid ObjectId
 * and is not the same as the authenticated sender.
 */
const isValidTargetUserId = (targetId, ownUserId) =>
  typeof targetId === 'string' &&
  mongoose.Types.ObjectId.isValid(targetId) &&
  targetId !== ownUserId;

/**
 * Registers Socket.io authentication middleware and real-time chat events.
 */
const initializeSocket = (io) => {
  // 1. Authenticate every Socket.io handshake using the httpOnly JWT cookie
  io.use(async (socket, next) => {
    try {
      const rawCookie = socket.handshake.headers.cookie || '';
      const cookies = cookie.parse(rawCookie);
      const user = await verifyTokenAndGetUser(cookies.token);

      // Attach verified user details from the database (never trust client input)
      socket.user = user;
      socket.userId = user._id.toString();
      next();
    } catch (error) {
      next(new Error(`Authentication error: ${error.message}`));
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

    // Send the full list of currently online user IDs to this newly connected socket
    socket.emit('users:online_list', Array.from(onlineUsers.keys()));

    // Broadcast "user:online" to other users only when their first tab connects
    if (isFirstConnection) {
      socket.broadcast.emit('user:online', { userId });
    }

    // 3. Real-time 1-to-1 messaging ("message:send" -> save to DB -> "message:receive")
    socket.on('message:send', async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => {};
      try {
        if (!payload || typeof payload !== 'object') {
          return ack({ success: false, message: 'Invalid message payload' });
        }

        // Security: senderId ALWAYS comes from the verified JWT, never from payload
        const senderId = userId;
        const { receiverId } = payload;

        if (!isValidTargetUserId(receiverId, senderId)) {
          return ack({
            success: false,
            message: 'Valid receiverId (different from sender) is required',
          });
        }

        let validatedContent;
        try {
          validatedContent = validateOutgoingMessageContent(payload);
        } catch (contentErr) {
          return ack({ success: false, message: contentErr.message });
        }

        const receiverExists = await User.exists({ _id: receiverId });
        if (!receiverExists) {
          return ack({ success: false, message: 'Receiver does not exist' });
        }

        // Re-check accepted connection and block status on every message
        const access = await canUsersChat(senderId, receiverId);
        if (!access.allowed) {
          return ack({
            success: false,
            statusCode: 403,
            message: access.message,
          });
        }

        // Save to MongoDB BEFORE emitting to any socket room
        const savedMessage = await Message.create({
          sender: senderId,
          receiver: receiverId,
          type: validatedContent.type,
          text: validatedContent.text,
          ...(validatedContent.file && { file: validatedContent.file }),
          seen: false,
        });

        const messageData = savedMessage.toObject();

        // Deliver to receiver's private room and sync across all sender tabs
        io.to(receiverId).emit('message:receive', messageData);
        io.to(senderId).emit('message:receive', messageData);

        return ack({ success: true, message: messageData });
      } catch (error) {
        console.error('Socket message:send error:', error.message);
        return ack({ success: false, message: 'Failed to send message' });
      }
    });

    // 4. Real-time Group messaging ("group:message:send" -> save to DB -> "group:message:receive")
    socket.on('group:message:send', async (payload, callback) => {
      const ack = typeof callback === 'function' ? callback : () => {};
      try {
        if (!payload || typeof payload !== 'object') {
          return ack({ success: false, message: 'Invalid group message payload' });
        }

        const senderId = userId;
        const { groupId } = payload;

        if (typeof groupId !== 'string' || !mongoose.Types.ObjectId.isValid(groupId)) {
          return ack({ success: false, message: 'Valid groupId is required' });
        }

        let validatedContent;
        try {
          validatedContent = validateOutgoingMessageContent(payload);
        } catch (contentErr) {
          return ack({ success: false, message: contentErr.message });
        }

        // Re-check group membership in MongoDB (handles removed/left users still connected)
        const isMember = await isUserGroupMember(groupId, senderId);
        if (!isMember) {
          return ack({
            success: false,
            statusCode: 403,
            message: 'You are not a member of this group',
          });
        }

        // Save to MongoDB BEFORE emitting to group room
        const savedMessage = await Message.create({
          sender: senderId,
          group: groupId,
          type: validatedContent.type,
          text: validatedContent.text,
          ...(validatedContent.file && { file: validatedContent.file }),
          seen: false,
        });

        await savedMessage.populate('sender', 'name email avatar');
        const messageData = savedMessage.toObject();

        io.to(getGroupRoomName(groupId)).emit('group:message:receive', messageData);

        return ack({ success: true, message: messageData });
      } catch (error) {
        console.error('Socket group:message:send error:', error.message);
        return ack({ success: false, message: 'Failed to send group message' });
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
      const ack = typeof callback === 'function' ? callback : () => {};
      try {
        const senderId = payload?.senderId;
        if (!isValidTargetUserId(senderId, userId)) {
          return ack({ success: false, message: 'Invalid senderId' });
        }

        const access = await canUsersChat(userId, senderId);
        if (!access.allowed) {
          return ack({
            success: false,
            statusCode: 403,
            message: access.message,
          });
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
        return ack({ success: false, message: 'Failed to mark messages as seen' });
      }
    });

    // 8. Disconnect handling
    socket.on('disconnect', () => {
      const userSockets = onlineUsers.get(userId);
      if (!userSockets) return;

      userSockets.delete(socket.id);

      // Only emit "user:offline" when the user's last active tab disconnects
      if (userSockets.size === 0) {
        onlineUsers.delete(userId);
        io.emit('user:offline', { userId });
      }
    });
  });
};

module.exports = initializeSocket;
