const cookie = require('cookie');
const mongoose = require('mongoose');
const Message = require('../models/Message');
const User = require('../models/User');
const { verifyTokenAndGetUser } = require('../middleware/authMiddleware');
const { canUsersChat } = require('../utils/relationship');
const { validateSocketMediaPayload } = require('../utils/mediaValidation');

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

    // Join a private room named by this user's MongoDB ID
    socket.join(userId);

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
        const { receiverId, text, type = 'text', file } = payload;

        if (!isValidTargetUserId(receiverId, senderId)) {
          return ack({
            success: false,
            message: 'Valid receiverId (different from sender) is required',
          });
        }

        if (!['text', 'image', 'video', 'document'].includes(type)) {
          return ack({ success: false, message: 'Invalid message type' });
        }

        const trimmedText = typeof text === 'string' ? text.trim() : '';

        if (type === 'text') {
          if (!trimmedText || trimmedText.length > 4000) {
            return ack({
              success: false,
              message: 'Message text must be between 1 and 4000 characters',
            });
          }
        } else if (trimmedText.length > 1000) {
          return ack({
            success: false,
            message: 'Media caption must be 1000 characters or less',
          });
        }

        let validatedFile;
        if (type !== 'text') {
          try {
            validatedFile = validateSocketMediaPayload(type, file);
          } catch (mediaErr) {
            return ack({ success: false, message: mediaErr.message });
          }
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
          type,
          text: trimmedText,
          ...(validatedFile && { file: validatedFile }),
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

    // 4. Typing indicators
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

    // 5. Real-time "seen" receipts when a user views incoming messages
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

    // 6. Disconnect handling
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
