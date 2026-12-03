const express = require('express');
const path = require('path');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const multer = require('multer');
const User = require('../models/User');
const Message = require('../models/Message');
const Connection = require('../models/Connection');
const Block = require('../models/Block');
const Call = require('../models/Call');
const Group = require('../models/Group');
const Notification = require('../models/Notification');
const { protect, optionalProtect } = require('../middleware/authMiddleware');
const {
  getBlockBetween,
  getBlockedUserIdsFor,
  assertCanChat,
} = require('../utils/relationship');
const {
  PRESIGNED_URL_TTL_SECONDS,
  isS3Configured,
  buildChatObjectKey,
  uploadBufferToS3,
  getPresignedGetUrl,
  copyObjectInS3,
} = require('../config/s3');
const {
  hydrateAvatarUrls,
  hydrateMessagesList,
} = require('../utils/s3Media');
const {
  MAX_UPLOAD_BYTES,
  MAX_AUDIO_DURATION_SECONDS,
  validateUploadedFile,
} = require('../utils/mediaValidation');
const {
  assertCanSendGroupMessage,
  assertGroupMember,
  buildInvitePreview,
  getGroupRoomName,
  normalizeGroupSettings,
} = require('../utils/groupHelpers');
const {
  USER_POPULATE_FIELDS,
  REPLY_SELECT_FIELDS,
  formatMessageForViewer,
  formatMessagesForViewer,
  populateMessageRelations,
  assertCanAccessMessage,
  deleteMessageForScope,
} = require('../utils/messageHelpers');
const {
  normalizeSettings,
  canViewerMessageOrRequest,
  resolveUserDisplayName,
  formatUserForViewer,
  buildViewedProfile,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const { syncUserPresence, isUserOnline } = require('../socket/socketHandler');
const { endCallsBetweenUsers } = require('../socket/callManager');
const { getIceServersForUser } = require('../config/callConfig');
const {
  getVapidConfig,
  isWebPushConfigured,
  sendConnectionWebPushNotification,
} = require('../utils/webPush');
const {
  createAndEmitNotification,
  syncRequestNotificationState,
} = require('../utils/notificationHelpers');
const groupRoutes = require('./groups');
const settingsRoutes = require('./settings');
const statusRoutes = require('./status');
const channelRoutes = require('./channels');
const notificationRoutes = require('./notifications');
const { removeBlockedChannelFollowsBetweenUsers } = require('../utils/channelHelpers');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

// Small wrapper so async route errors automatically go to errorHandler.js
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

// Multer in-memory upload parser (50 MB max hard cap)
const uploadSingleFile = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
}).single('file');

const assertUploadTargetAllowed = async (myId, { receiverId, groupId }) => {
  if (receiverId && groupId) {
    throw createHttpError(
      400,
      'Please choose either a person or a group, not both.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  if (!receiverId && !groupId) {
    throw createHttpError(
      400,
      'Please choose a chat before uploading a file.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  if (groupId) {
    assertValidObjectId(groupId, 'group ID');
    await assertCanSendGroupMessage(groupId, myId);
    return;
  }

  assertValidObjectId(receiverId, 'contact ID');
  if (receiverId.toString() === myId.toString()) {
    throw createHttpError(
      400,
      'You cannot send files to yourself here.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const receiverExists = await User.exists({ _id: receiverId });
  if (!receiverExists) {
    throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
  }

  await assertCanChat(myId, receiverId);
};

// Public/optional-auth group invite preview (returns group name, photo, and member count only)
router.get(
  '/groups/invite/:token',
  optionalProtect,
  asyncHandler(async (req, res) => {
    const preview = await buildInvitePreview(req.params.token, req.user?._id || null);
    res.set('Cache-Control', req.user ? 'private, no-store' : 'public, max-age=30');
    res.status(200).json({
      success: true,
      invite: preview,
    });
  })
);

// All /api routes below require a valid JWT cookie
router.use(protect);

// Mount group chat, status, channel, notification, and settings routes under /api
router.use('/groups', groupRoutes);
router.use('/status', statusRoutes);
router.use('/channels', channelRoutes);
router.use('/notifications', notificationRoutes);
router.use('/', settingsRoutes);

// @route   GET /api/me
// @desc    Returns the currently authenticated user's profile and settings
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const user = formatUserForViewer(req.user, { isSelf: true });
    await hydrateAvatarUrls(user);
    res.status(200).json({
      success: true,
      user,
    });
  })
);

// @route   GET /api/socket-token
// @desc    Issues a short-lived (60s) token so Socket.io can connect directly to Render without third-party cookies
router.get(
  '/socket-token',
  asyncHandler(async (req, res) => {
    if (!process.env.JWT_SECRET) {
      throw createHttpError(
        500,
        'Something went wrong on our side. Please try again in a moment.',
        ERROR_CODES.SERVER_ERROR
      );
    }

    const token = jwt.sign(
      { id: req.user._id.toString(), purpose: 'socket' },
      process.env.JWT_SECRET,
      { expiresIn: '60s' }
    );

    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      success: true,
      token,
      expiresIn: 60,
    });
  })
);

// @route   GET /api/users?search=
// @desc    Searches registered users excluding myself and anyone blocked either way,
//          enforces privacy settings and annotates connection state
router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const myId = req.user._id.toString();
    const searchQuery =
      typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 25)
    );
    const skip = (page - 1) * limit;

    // Exclude myself, users I blocked, and users who blocked me
    const blockedIds = await getBlockedUserIdsFor(req.user._id);
    const excludedObjectIds = [
      req.user._id,
      ...blockedIds.map((id) => new mongoose.Types.ObjectId(id)),
    ];

    const filter = { _id: { $nin: excludedObjectIds } };

    if (searchQuery) {
      // Escape special regex characters to prevent malformed regex or ReDoS
      const escapedSearch = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { name: { $regex: escapedSearch, $options: 'i' } },
        { username: { $regex: escapedSearch, $options: 'i' } },
      ];
    }

    const [total, users] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select('name username bio email avatar avatarKey lastSeen settings createdAt')
        .sort({ name: 1, _id: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    if (users.length === 0) {
      return res.status(200).json({
        success: true,
        users: [],
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
          hasMore: false,
        },
      });
    }

    const userIds = users.map((u) => u._id);
    const connections = await Connection.find({
      $or: [
        { requester: req.user._id, recipient: { $in: userIds } },
        { recipient: req.user._id, requester: { $in: userIds } },
      ],
    })
      .select('requester recipient status')
      .lean();

    const connectionByPartner = new Map();
    connections.forEach((conn) => {
      const reqId = conn.requester.toString();
      const recId = conn.recipient.toString();
      const partnerId = reqId === myId ? recId : reqId;
      connectionByPartner.set(partnerId, conn);
    });

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;

    const enrichedUsers = users.map((u) => {
      const conn = connectionByPartner.get(u._id.toString());
      let relationship = 'none';
      let requestId = null;

      if (conn) {
        if (conn.status === 'accepted') {
          relationship = 'accepted';
          requestId = conn._id;
        } else if (conn.status === 'pending') {
          relationship =
            conn.requester.toString() === myId
              ? 'outgoing_pending'
              : 'incoming_pending';
          requestId = conn._id;
        }
      }

      const formatted = formatUserForViewer(u, {
        isContact: relationship === 'accepted',
        isBlocked: false,
        viewerPrivacy,
      });

      return {
        ...formatted,
        relationship,
        requestId,
        allowRequests: canViewerMessageOrRequest(u, relationship === 'accepted', false),
      };
    });

    await hydrateAvatarUrls(enrichedUsers);

    const totalPages = Math.ceil(total / limit) || 1;
    res.status(200).json({
      success: true,
      users: enrichedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore: skip + enrichedUsers.length < total,
      },
    });
  })
);

// @route   GET /api/users/:id/profile
// @desc    Returns a privacy-filtered user profile + shared media based on relationship
router.get(
  '/users/:id/profile',
  asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    const myId = req.user._id.toString();

    assertValidObjectId(targetId, 'user ID');

    const targetUser = await User.findById(targetId)
      .select('name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();

    if (!targetUser) {
      throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const isSelf = targetId === myId;
    let block = null;
    let connection = null;

    if (!isSelf) {
      [block, connection] = await Promise.all([
        getBlockBetween(myId, targetId),
        Connection.findOne({ pairKey: Connection.buildPairKey(myId, targetId) }).lean(),
      ]);
    }

    const isBlocked = Boolean(block);
    const blockedByMe = Boolean(block && block.blocker?.toString() === myId);
    const isContact = !isBlocked && !isSelf && connection?.status === 'accepted';

    let relationship = 'none';
    if (isSelf) {
      relationship = 'self';
    } else if (isBlocked) {
      relationship = 'unavailable';
    } else if (connection?.status === 'accepted') {
      relationship = 'accepted';
    } else if (connection?.status === 'pending') {
      relationship =
        connection.requester.toString() === myId
          ? 'outgoing_pending'
          : 'incoming_pending';
    }

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;

    const profile = buildViewedProfile(targetUser, {
      isContact,
      isBlocked,
      isSelf,
      isOnline: !isBlocked && isUserOnline(targetId),
      viewerPrivacy,
    });

    await hydrateAvatarUrls(profile);

    const isMuted =
      !isSelf &&
      Array.isArray(req.user.mutedUsers) &&
      req.user.mutedUsers.some((mutedId) => mutedId.toString() === targetId);

    let sharedMedia = [];
    if (!isBlocked && (isContact || isSelf)) {
      const mediaQuery = isSelf
        ? { sender: req.user._id, receiver: req.user._id }
        : {
            $or: [
              { sender: req.user._id, receiver: targetId },
              { sender: targetId, receiver: req.user._id },
            ],
          };

      const mediaDocs = await Message.find({
        ...mediaQuery,
        type: { $in: ['image', 'video', 'document', 'audio'] },
        deletedForEveryone: { $ne: true },
        deletedFor: { $ne: req.user._id },
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(36)
        .lean();

      const hydratedMedia = await hydrateMessagesList(mediaDocs);
      sharedMedia = hydratedMedia.map((m) => ({
        _id: m._id,
        type: m.type,
        file: m.file,
        duration: m.duration || m.file?.duration || 0,
        createdAt: m.createdAt,
        sender: m.sender,
      }));
    }

    res.status(200).json({
      success: true,
      available: !isBlocked,
      relationship,
      requestId: !isBlocked && connection ? connection._id : null,
      isSelf,
      isContact,
      blockedByMe,
      isMuted,
      canMessage: !isBlocked && isContact,
      allowRequests:
        !isBlocked &&
        !isSelf &&
        canViewerMessageOrRequest(targetUser, isContact, false),
      profile,
      sharedMedia,
    });
  })
);

// @route   PATCH /api/users/:id/mute
// @desc    Mutes or unmutes notifications from :id for the logged-in user
router.patch(
  '/users/:id/mute',
  asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    const myId = req.user._id.toString();

    assertValidObjectId(targetId, 'user ID');
    if (targetId === myId) {
      throw createHttpError(400, 'You cannot mute yourself.', ERROR_CODES.VALIDATION_ERROR);
    }

    const targetExists = await User.exists({ _id: targetId });
    if (!targetExists) {
      throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const currentlyMuted =
      Array.isArray(req.user.mutedUsers) &&
      req.user.mutedUsers.some((mutedId) => mutedId.toString() === targetId);

    let nextMuted = !currentlyMuted;
    if (req.body && typeof req.body.muted === 'boolean') {
      nextMuted = req.body.muted;
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      nextMuted
        ? { $addToSet: { mutedUsers: targetId } }
        : { $pull: { mutedUsers: targetId } },
      { new: true }
    ).select('-__v');

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    await hydrateAvatarUrls(formattedUser);

    const io = req.app.get('io');
    if (io) {
      io.to(myId).emit('settings:updated', {
        settings: formattedUser.settings,
        user: formattedUser,
      });
    }

    res.status(200).json({
      success: true,
      targetUserId: targetId,
      isMuted: nextMuted,
    });
  })
);

// @route   GET /api/contacts
// @desc    Lists only accepted contacts with server-enforced privacy settings
router.get(
  '/contacts',
  asyncHandler(async (req, res) => {
    const myId = req.user._id.toString();
    const blockedSet = new Set(await getBlockedUserIdsFor(req.user._id));

    const acceptedConnections = await Connection.find({
      status: 'accepted',
      $or: [{ requester: req.user._id }, { recipient: req.user._id }],
    })
      .populate('requester', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate('recipient', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const contacts = acceptedConnections
      .map((conn) => {
        const partner =
          conn.requester?._id?.toString() === myId ? conn.recipient : conn.requester;
        if (!partner || blockedSet.has(partner._id.toString())) {
          return null;
        }
        return {
          ...formatUserForViewer(partner, {
            isContact: true,
            isBlocked: false,
            viewerPrivacy,
          }),
          connectionId: conn._id,
        };
      })
      .filter(Boolean)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

    await hydrateAvatarUrls(contacts);

    res.status(200).json({
      success: true,
      contacts,
    });
  })
);

// @route   GET /api/requests/incoming
// @desc    Lists pending connection requests sent to the current user
router.get(
  '/requests/incoming',
  asyncHandler(async (req, res) => {
    const blockedSet = new Set(await getBlockedUserIdsFor(req.user._id));

    const requests = await Connection.find({
      recipient: req.user._id,
      status: 'pending',
    })
      .populate('requester', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const visibleRequests = requests
      .filter((r) => r.requester && !blockedSet.has(r.requester._id.toString()))
      .map((r) => ({
        ...r,
        requester: formatUserForViewer(r.requester, {
          isContact: false,
          viewerPrivacy,
        }),
      }));

    await hydrateAvatarUrls(visibleRequests);

    res.status(200).json({
      success: true,
      requests: visibleRequests,
    });
  })
);

// @route   GET /api/requests/outgoing
// @desc    Lists pending connection requests sent by the current user
router.get(
  '/requests/outgoing',
  asyncHandler(async (req, res) => {
    const blockedSet = new Set(await getBlockedUserIdsFor(req.user._id));

    const requests = await Connection.find({
      requester: req.user._id,
      status: 'pending',
    })
      .populate('recipient', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const visibleRequests = requests
      .filter((r) => r.recipient && !blockedSet.has(r.recipient._id.toString()))
      .map((r) => ({
        ...r,
        recipient: formatUserForViewer(r.recipient, {
          isContact: false,
          viewerPrivacy,
        }),
      }));

    await hydrateAvatarUrls(visibleRequests);

    res.status(200).json({
      success: true,
      requests: visibleRequests,
    });
  })
);

// @route   POST /api/requests/:userId
// @desc    Sends a connection request to :userId (auto-accepts if mutual pending request exists)
router.post(
  '/requests/:userId',
  asyncHandler(async (req, res) => {
    const targetId = req.params.userId;
    const myId = req.user._id.toString();

    assertValidObjectId(targetId, 'user ID');

    if (targetId === myId) {
      throw createHttpError(
        400,
        'You cannot send a connection request to yourself.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const targetUser = await User.findById(targetId).select('settings').lean();
    if (!targetUser) {
      throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const block = await getBlockBetween(myId, targetId);
    if (block) {
      if (block.blocker.toString() === targetId) {
        throw createHttpError(403, 'This user is not available.', ERROR_CODES.NOT_ALLOWED);
      }
      throw createHttpError(
        403,
        'Please unblock this user before sending a connection request.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const pairKey = Connection.buildPairKey(myId, targetId);
    const io = req.app.get('io');
    const myPrivacy = normalizeSettings(req.user.settings).privacy;
    const targetPrivacy = normalizeSettings(targetUser.settings).privacy;

    // Helper to auto-accept when the other user already sent a pending request to me
    const acceptExistingMutualRequest = async (existingConn) => {
      existingConn.status = 'accepted';
      await existingConn.save();

      const populated = await Connection.findById(existingConn._id)
        .populate('requester', 'name username bio email avatar avatarKey lastSeen settings createdAt')
        .populate('recipient', 'name username bio email avatar avatarKey lastSeen settings createdAt')
        .lean();

      const reqForMe = {
        ...populated,
        requester: formatUserForViewer(populated.requester, {
          isContact: true,
          viewerPrivacy: myPrivacy,
        }),
        recipient: formatUserForViewer(populated.recipient, { isSelf: true }),
      };
      const reqForTarget = {
        ...populated,
        requester: formatUserForViewer(populated.requester, { isSelf: true }),
        recipient: formatUserForViewer(populated.recipient, {
          isContact: true,
          viewerPrivacy: targetPrivacy,
        }),
      };
      await Promise.all([hydrateAvatarUrls(reqForMe), hydrateAvatarUrls(reqForTarget)]);

      if (io) {
        io.to(targetId).emit('request:accepted', {
          request: reqForTarget,
          contact: reqForTarget.recipient,
        });
        io.to(myId).emit('request:accepted', {
          request: reqForMe,
          contact: reqForMe.requester,
        });
        await Promise.all([syncUserPresence(io, myId), syncUserPresence(io, targetId)]);
      }

      await Promise.all([
        syncRequestNotificationState(io, {
          userId: myId,
          refId: existingConn._id,
          actionStatus: 'accepted',
        }),
        createAndEmitNotification(io, {
          userId: targetId,
          type: 'request_accepted',
          actorId: myId,
          refId: existingConn._id,
        }),
      ]);

      if (!isUserOnline(targetId)) {
        sendConnectionWebPushNotification({
          recipientId: targetId,
          actorId: myId,
          actorName: resolveUserDisplayName(req.user),
          type: 'request_accepted',
          refId: existingConn._id,
        }).catch(() => {});
      }

      return res.status(200).json({
        success: true,
        autoAccepted: true,
        request: reqForMe,
      });
    };

    let connection = await Connection.findOne({ pairKey });

    if (connection) {
      if (connection.status === 'accepted') {
        throw createHttpError(
          409,
          'You are already connected with this person.',
          ERROR_CODES.CONFLICT
        );
      }

      if (connection.status === 'pending') {
        if (connection.requester.toString() === myId) {
          throw createHttpError(
            409,
            'You already sent a connection request to this person.',
            ERROR_CODES.CONFLICT
          );
        }
        // Simultaneous / mutual request: target already requested me -> accept both
        return acceptExistingMutualRequest(connection);
      }

      if (!canViewerMessageOrRequest(targetUser, false, false)) {
        throw createHttpError(
          403,
          'This person only accepts chat requests from contacts.',
          ERROR_CODES.NOT_ALLOWED
        );
      }

      // Previously rejected -> allow sending a fresh request
      connection.requester = req.user._id;
      connection.recipient = targetId;
      connection.status = 'pending';
      connection.createdAt = new Date();
      await connection.save();
    } else {
      if (!canViewerMessageOrRequest(targetUser, false, false)) {
        throw createHttpError(
          403,
          'This person only accepts chat requests from contacts.',
          ERROR_CODES.NOT_ALLOWED
        );
      }

      try {
        connection = await Connection.create({
          requester: req.user._id,
          recipient: targetId,
          status: 'pending',
          pairKey,
        });
      } catch (err) {
        // Handle true concurrent double-request race condition via unique pairKey index
        if (err.code === 11000) {
          const raced = await Connection.findOne({ pairKey });
          if (raced && raced.status === 'pending' && raced.requester.toString() === targetId) {
            return acceptExistingMutualRequest(raced);
          }
          throw createHttpError(
            409,
            'A connection request already exists.',
            ERROR_CODES.CONFLICT
          );
        }
        throw err;
      }
    }

    const populated = await Connection.findById(connection._id)
      .populate('requester', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate('recipient', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();

    const safeForMe = {
      ...populated,
      requester: formatUserForViewer(populated.requester, { isSelf: true }),
      recipient: formatUserForViewer(populated.recipient, {
        isContact: false,
        viewerPrivacy: myPrivacy,
      }),
    };
    const safeForTarget = {
      ...populated,
      requester: formatUserForViewer(populated.requester, {
        isContact: false,
        viewerPrivacy: targetPrivacy,
      }),
      recipient: formatUserForViewer(populated.recipient, { isSelf: true }),
    };
    await Promise.all([hydrateAvatarUrls(safeForMe), hydrateAvatarUrls(safeForTarget)]);

    if (io) {
      io.to(targetId).emit('request:received', { request: safeForTarget });
      io.to(myId).emit('request:sent', { request: safeForMe });
    }

    await createAndEmitNotification(io, {
      userId: targetId,
      type: 'request',
      actorId: myId,
      refId: connection._id,
    });

    if (!isUserOnline(targetId)) {
      sendConnectionWebPushNotification({
        recipientId: targetId,
        actorId: myId,
        actorName: resolveUserDisplayName(req.user),
        type: 'request',
        refId: connection._id,
      }).catch(() => {});
    }

    res.status(201).json({
      success: true,
      request: safeForMe,
    });
  })
);

// @route   PATCH /api/requests/:id/accept
// @desc    Accepts a pending connection request (recipient only)
router.patch(
  '/requests/:id/accept',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();

    assertValidObjectId(id, 'request ID');

    const connection = await Connection.findById(id);
    if (!connection) {
      throw createHttpError(404, 'Connection request not found.', ERROR_CODES.NOT_FOUND);
    }

    if (connection.recipient.toString() !== myId) {
      throw createHttpError(
        403,
        'Only the person who received this request can accept it.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    if (connection.status !== 'pending') {
      throw createHttpError(
        400,
        'This request has already been answered.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const requesterId = connection.requester.toString();
    const block = await getBlockBetween(myId, requesterId);
    if (block) {
      if (block.blocker.toString() === myId) {
        throw createHttpError(
          403,
          'Please unblock this user before accepting their request.',
          ERROR_CODES.NOT_ALLOWED
        );
      }
      throw createHttpError(403, 'This user is not available.', ERROR_CODES.NOT_ALLOWED);
    }

    connection.status = 'accepted';
    await connection.save();

    const populated = await Connection.findById(connection._id)
      .populate('requester', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .populate('recipient', 'name username bio email avatar avatarKey lastSeen settings createdAt')
      .lean();

    const myPrivacy = normalizeSettings(req.user.settings).privacy;
    const requesterPrivacy = normalizeSettings(populated.requester?.settings).privacy;

    const safeForMe = {
      ...populated,
      requester: formatUserForViewer(populated.requester, {
        isContact: true,
        viewerPrivacy: myPrivacy,
      }),
      recipient: formatUserForViewer(populated.recipient, { isSelf: true }),
    };
    const safeForRequester = {
      ...populated,
      requester: formatUserForViewer(populated.requester, { isSelf: true }),
      recipient: formatUserForViewer(populated.recipient, {
        isContact: true,
        viewerPrivacy: requesterPrivacy,
      }),
    };
    await Promise.all([hydrateAvatarUrls(safeForMe), hydrateAvatarUrls(safeForRequester)]);

    const io = req.app.get('io');
    if (io) {
      io.to(requesterId).emit('request:accepted', {
        request: safeForRequester,
        contact: safeForRequester.recipient,
      });
      io.to(myId).emit('request:accepted', {
        request: safeForMe,
        contact: safeForMe.requester,
      });
      await Promise.all([syncUserPresence(io, myId), syncUserPresence(io, requesterId)]);
    }

    await Promise.all([
      syncRequestNotificationState(io, {
        userId: myId,
        refId: connection._id,
        actionStatus: 'accepted',
      }),
      createAndEmitNotification(io, {
        userId: requesterId,
        type: 'request_accepted',
        actorId: myId,
        refId: connection._id,
      }),
    ]);

    if (!isUserOnline(requesterId)) {
      sendConnectionWebPushNotification({
        recipientId: requesterId,
        actorId: myId,
        actorName: resolveUserDisplayName(req.user),
        type: 'request_accepted',
        refId: connection._id,
      }).catch(() => {});
    }

    res.status(200).json({
      success: true,
      request: safeForMe,
    });
  })
);

// @route   PATCH /api/requests/:id/reject
// @desc    Rejects a pending connection request (recipient only)
router.patch(
  '/requests/:id/reject',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();

    assertValidObjectId(id, 'request ID');

    const connection = await Connection.findById(id);
    if (!connection) {
      throw createHttpError(404, 'Connection request not found.', ERROR_CODES.NOT_FOUND);
    }

    if (connection.recipient.toString() !== myId) {
      throw createHttpError(
        403,
        'Only the person who received this request can decline it.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    if (connection.status !== 'pending') {
      throw createHttpError(
        400,
        'This request has already been answered.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    connection.status = 'rejected';
    await connection.save();

    const requesterId = connection.requester.toString();
    const io = req.app.get('io');
    if (io) {
      const payload = {
        requestId: id,
        requesterId,
        recipientId: myId,
        byUserId: myId,
      };
      io.to(requesterId).emit('request:rejected', payload);
      io.to(myId).emit('request:rejected', payload);
    }

    await syncRequestNotificationState(io, {
      userId: myId,
      refId: id,
      actionStatus: 'rejected',
    });

    res.status(200).json({
      success: true,
      request: connection,
    });
  })
);

// @route   DELETE /api/requests/:id
// @desc    Cancels a pending connection request sent by the current user
router.delete(
  '/requests/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id.toString();

    assertValidObjectId(id, 'request ID');

    const connection = await Connection.findById(id);
    if (!connection) {
      throw createHttpError(404, 'Connection request not found.', ERROR_CODES.NOT_FOUND);
    }

    if (connection.requester.toString() !== myId) {
      throw createHttpError(
        403,
        'You can only cancel requests that you sent.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    if (connection.status !== 'pending') {
      throw createHttpError(
        400,
        'Only waiting requests can be cancelled.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const recipientId = connection.recipient.toString();
    await Connection.deleteOne({ _id: id });

    const io = req.app.get('io');
    if (io) {
      const payload = {
        requestId: id,
        requesterId: myId,
        recipientId,
      };
      io.to(recipientId).emit('request:cancelled', payload);
      io.to(myId).emit('request:cancelled', payload);
    }

    await syncRequestNotificationState(io, {
      userId: recipientId,
      refId: id,
      actionStatus: 'cancelled',
    });

    res.status(200).json({
      success: true,
      message: 'Connection request cancelled',
    });
  })
);

// @route   GET /api/blocks
// @desc    Lists all users blocked by the current user
router.get(
  '/blocks',
  asyncHandler(async (req, res) => {
    const blocks = await Block.find({ blocker: req.user._id })
      .populate('blocked', 'name username email avatar avatarKey createdAt')
      .sort({ createdAt: -1 })
      .lean();

    await hydrateAvatarUrls(blocks);

    res.status(200).json({
      success: true,
      blocks,
    });
  })
);

// @route   POST /api/blocks/:userId
// @desc    Blocks :userId and removes any existing connection between the two users
router.post(
  '/blocks/:userId',
  asyncHandler(async (req, res) => {
    const targetId = req.params.userId;
    const myId = req.user._id.toString();

    assertValidObjectId(targetId, 'user ID');

    if (targetId === myId) {
      throw createHttpError(400, 'You cannot block yourself.', ERROR_CODES.VALIDATION_ERROR);
    }

    const targetExists = await User.exists({ _id: targetId });
    if (!targetExists) {
      throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    await Block.findOneAndUpdate(
      { blocker: req.user._id, blocked: targetId },
      { $setOnInsert: { blocker: req.user._id, blocked: targetId } },
      { upsert: true, new: true }
    );

    // Remove any connection (pending, accepted, or rejected) in either direction
    await Connection.deleteOne({
      pairKey: Connection.buildPairKey(myId, targetId),
    });

    // Clear any pending connection request notifications between blocked users
    await Notification.deleteMany({
      type: 'request',
      $or: [
        { user: myId, actor: targetId },
        { user: targetId, actor: myId },
      ],
    });

    const io = req.app.get('io');
    await removeBlockedChannelFollowsBetweenUsers(io, myId, targetId);

    if (io) {
      await endCallsBetweenUsers(io, myId, targetId, 'blocked');
      const payload = { byUserId: myId, blockedUserId: targetId };
      io.to(targetId).emit('user:blocked', payload);
      io.to(myId).emit('user:blocked', payload);
      await Promise.all([syncUserPresence(io, myId), syncUserPresence(io, targetId)]);
    }

    res.status(200).json({
      success: true,
      message: 'User blocked successfully',
    });
  })
);

// @route   DELETE /api/blocks/:userId
// @desc    Unblocks :userId
router.delete(
  '/blocks/:userId',
  asyncHandler(async (req, res) => {
    const targetId = req.params.userId;
    const myId = req.user._id.toString();

    assertValidObjectId(targetId, 'user ID');

    const deleted = await Block.findOneAndDelete({
      blocker: req.user._id,
      blocked: targetId,
    });

    if (!deleted) {
      throw createHttpError(404, 'This person is not in your blocked list.', ERROR_CODES.NOT_FOUND);
    }

    const io = req.app.get('io');
    if (io) {
      const payload = { byUserId: myId, unblockedUserId: targetId };
      io.to(targetId).emit('user:unblocked', payload);
      io.to(myId).emit('user:unblocked', payload);
      await Promise.all([syncUserPresence(io, myId), syncUserPresence(io, targetId)]);
    }

    res.status(200).json({
      success: true,
      message: 'User unblocked successfully',
    });
  })
);

// @route   GET /api/messages/:userId?page=1&limit=30
// @desc    Loads paginated 1-to-1 chat history (excludes messages deleted for requester)
router.get(
  '/messages/:userId',
  asyncHandler(async (req, res) => {
    const { userId } = req.params;

    assertValidObjectId(userId, 'user ID');

    const partnerExists = await User.exists({ _id: userId });
    if (!partnerExists) {
      throw createHttpError(404, 'This user could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    // Enforce accepted connection & no blocks either way (throws 403 otherwise)
    await assertCanChat(req.user._id, userId);

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    let page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const filter = {
      deletedFor: { $ne: req.user._id },
      $or: [
        { sender: req.user._id, receiver: userId },
        { sender: userId, receiver: req.user._id },
      ],
    };

    if (typeof req.query.around === 'string' && mongoose.Types.ObjectId.isValid(req.query.around)) {
      const targetMsg = await Message.findOne({
        _id: req.query.around,
        ...filter,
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

    // Fetch newest messages first for pagination (page=1 gives the latest messages),
    // then reverse so the frontend receives them in chronological (oldest -> newest) order.
    const [totalMessages, messagesDesc] = await Promise.all([
      Message.countDocuments(filter),
      Message.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate({
          path: 'replyTo',
          select: REPLY_SELECT_FIELDS,
          populate: { path: 'sender', select: USER_POPULATE_FIELDS },
        })
        .lean(),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    // assertCanChat already verified userId is an accepted, non-blocked contact.
    const formattedMessages = await formatMessagesForViewer(messagesDesc.reverse(), req.user._id, {
      contactSet: new Set([userId.toString()]),
      blockedSet: new Set(),
      viewerPrivacy,
    });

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

// @route   DELETE /api/messages/:id?scope=me|everyone
// @desc    Deletes a message for the user ("me") or for everyone (sender <= 48h, or group admin)
router.delete(
  '/messages/:id',
  asyncHandler(async (req, res) => {
    const scope = String(req.query?.scope || req.body?.scope || 'me').trim().toLowerCase();
    const result = await deleteMessageForScope({
      messageId: req.params.id,
      scope,
      actorUser: req.user,
      io: req.app.get('io'),
    });

    res.status(200).json({
      success: true,
      ...result,
    });
  })
);

// @route   POST /api/messages/bulk-delete
// @desc    Deletes multiple messages at once for "me" or "everyone"
router.post(
  '/messages/bulk-delete',
  asyncHandler(async (req, res) => {
    const rawIds = Array.isArray(req.body?.messageIds) ? req.body.messageIds : [];
    const scope = String(req.body?.scope || 'me').trim().toLowerCase();
    if (rawIds.length === 0) {
      throw createHttpError(400, 'Please select at least one message.', ERROR_CODES.VALIDATION_ERROR);
    }

    const uniqueIds = Array.from(new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 50);
    const io = req.app.get('io');
    const deletedIds = [];
    const failed = [];

    for (const msgId of uniqueIds) {
      try {
        const resItem = await deleteMessageForScope({
          messageId: msgId,
          scope,
          actorUser: req.user,
          io,
        });
        deletedIds.push(resItem.messageId);
      } catch (err) {
        failed.push({ messageId: msgId, message: err.message });
      }
    }

    if (deletedIds.length === 0) {
      throw createHttpError(
        403,
        failed[0]?.message || 'Could not delete the selected messages.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    res.status(200).json({
      success: true,
      scope,
      deletedIds,
      failedCount: failed.length,
    });
  })
);

// @route   POST /api/messages/:id/forward
// @desc    Forwards a message to accepted contacts and/or groups (creates independent S3 copies for media)
router.post(
  '/messages/:id/forward',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'message ID');

    const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : [];
    if (rawTargets.length === 0) {
      throw createHttpError(
        400,
        'Please pick at least one chat or group to forward to.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    if (rawTargets.length > 10) {
      throw createHttpError(
        400,
        'You can forward to up to 10 chats at a time.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const sourceMsg = await Message.findById(id).lean();
    if (!sourceMsg) {
      throw createHttpError(404, 'This message could not be found.', ERROR_CODES.NOT_FOUND);
    }

    await assertCanAccessMessage(sourceMsg, req.user._id);

    const myId = req.user._id.toString();
    const deletedForMe = Array.isArray(sourceMsg.deletedFor)
      ? sourceMsg.deletedFor.some((uid) => uid.toString() === myId)
      : false;
    if (sourceMsg.deletedForEveryone || deletedForMe || sourceMsg.type === 'system') {
      throw createHttpError(
        400,
        'This message cannot be forwarded.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    // Deduplicate and authorize every target upfront before creating files/messages
    const seenTargetKeys = new Set();
    const validatedTargets = [];
    for (const item of rawTargets) {
      const targetType = item?.type;
      const targetId = typeof item?.id === 'string' ? item.id.trim() : '';
      if ((targetType !== 'user' && targetType !== 'group') || !mongoose.Types.ObjectId.isValid(targetId)) {
        throw createHttpError(400, 'Please pick valid chats to forward to.', ERROR_CODES.VALIDATION_ERROR);
      }
      const dedupeKey = `${targetType}:${targetId}`;
      if (seenTargetKeys.has(dedupeKey)) continue;
      seenTargetKeys.add(dedupeKey);

      if (targetType === 'user') {
        if (targetId === myId) {
          throw createHttpError(400, 'You cannot forward here.', ERROR_CODES.VALIDATION_ERROR);
        }
        const exists = await User.exists({ _id: targetId });
        if (!exists) {
          throw createHttpError(404, 'One of the selected contacts could not be found.', ERROR_CODES.USER_NOT_FOUND);
        }
        await assertCanChat(myId, targetId);
        validatedTargets.push({ type: 'user', id: targetId, groupDoc: null });
      } else {
        const { group } = await assertCanSendGroupMessage(targetId, req.user._id);
        validatedTargets.push({ type: 'group', id: targetId, groupDoc: group });
      }
    }

    const io = req.app.get('io');
    const createdMessages = [];
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;

    for (const target of validatedTargets) {
      let clonedFile;
      if (sourceMsg.file?.key) {
        const ext = path.extname(sourceMsg.file.name || '') || '';
        const nextKey = buildChatObjectKey(myId, ext);
        await copyObjectInS3(sourceMsg.file.key, nextKey, sourceMsg.file.mimeType || '');
        clonedFile = {
          key: nextKey,
          name: sourceMsg.file.name || 'File',
          size: sourceMsg.file.size || 0,
          mimeType: sourceMsg.file.mimeType || '',
          duration: sourceMsg.file.duration || sourceMsg.duration || 0,
        };
      }

      const now = new Date();
      let initialDeliveredTo = [];
      if (target.type === 'group' && target.groupDoc) {
        const onlineMemberIds = (target.groupDoc.members || [])
          .map((m) => m.user.toString())
          .filter((mid) => mid !== myId && isUserOnline(mid));
        initialDeliveredTo = onlineMemberIds.map((uid) => ({ user: uid, at: now }));
      } else if (target.type === 'user' && isUserOnline(target.id)) {
        initialDeliveredTo = [{ user: target.id, at: now }];
      }

      const doc = await Message.create({
        sender: req.user._id,
        ...(target.type === 'group' ? { group: target.id } : { receiver: target.id }),
        type: sourceMsg.type,
        text: sourceMsg.text || '',
        ...(clonedFile && { file: clonedFile }),
        ...(sourceMsg.duration > 0 && { duration: sourceMsg.duration }),
        forwarded: true,
        deliveredTo: initialDeliveredTo,
        seenBy: [],
        seen: false,
      });

      if (target.type === 'group' && target.groupDoc) {
        await populateMessageRelations(doc);
        const rawDoc = doc.toObject();
        const senderMsg = await formatMessageForViewer(rawDoc, req.user._id, {
          contactSet: await getAcceptedContactIdSet(req.user._id),
          blockedSet: new Set(await getBlockedUserIdsFor(req.user._id)),
          viewerPrivacy,
        });
        createdMessages.push(senderMsg);

        if (io) {
          const memberIds = (target.groupDoc.members || []).map((m) => m.user.toString());
          const onlineMembers = memberIds.filter((mid) => mid !== myId && isUserOnline(mid));
          io.to(myId).emit('group:message:receive', senderMsg);

          if (onlineMembers.length > 0) {
            const [senderContacts, senderBlockedIds, memberDocs] = await Promise.all([
              getAcceptedContactIdSet(myId),
              getBlockedUserIdsFor(myId),
              User.find({ _id: { $in: onlineMembers } }).select('settings').lean(),
            ]);
            const blockedSet = new Set(senderBlockedIds);
            const privacyById = new Map(
              memberDocs.map((u) => [u._id.toString(), normalizeSettings(u.settings).privacy])
            );

            await Promise.all(
              onlineMembers.map(async (viewerId) => {
                const payload = await formatMessageForViewer(rawDoc, viewerId, {
                  contactSet: senderContacts,
                  blockedSet,
                  viewerPrivacy: privacyById.get(viewerId),
                });
                io.to(viewerId).emit('group:message:receive', payload);
              })
            );
          }
        }
      } else {
        const formattedDm = await formatMessageForViewer(doc.toObject(), req.user._id);
        createdMessages.push(formattedDm);
        if (io) {
          io.to(target.id).emit('message:receive', formattedDm);
          io.to(myId).emit('message:receive', formattedDm);
        }
      }
    }

    res.status(201).json({
      success: true,
      forwardedCount: createdMessages.length,
      messages: createdMessages,
    });
  })
);

// @route   GET /api/messages/:id/info
// @desc    Returns read ("seenBy") and delivery ("deliveredTo") timestamps for a message
router.get(
  '/messages/:id/info',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'message ID');

    const message = await Message.findById(id)
      .populate('deliveredTo.user', USER_POPULATE_FIELDS)
      .populate('seenBy.user', USER_POPULATE_FIELDS)
      .lean();
    if (!message) {
      throw createHttpError(404, 'This message could not be found.', ERROR_CODES.NOT_FOUND);
    }

    const { isGroup, isGroupAdmin, isSender, partnerId } = await assertCanAccessMessage(
      message,
      req.user._id
    );

    if (!isSender && !isGroupAdmin) {
      throw createHttpError(
        403,
        'Only the message sender or a group admin can view message info.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const [contactSet, blockedIds] = await Promise.all([
      getAcceptedContactIdSet(req.user._id),
      getBlockedUserIdsFor(req.user._id),
    ]);
    const blockedSet = new Set(blockedIds);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const myIdStr = req.user._id.toString();
    const msgSenderStr = (message.sender?._id || message.sender).toString();

    const formatReceiptUser = (u) => {
      if (!u || !u._id) return null;
      const uid = u._id.toString();
      if (uid === myIdStr) return formatUserForViewer(u, { isSelf: true });
      return formatUserForViewer(u, {
        isContact: contactSet.has(uid),
        isBlocked: blockedSet.has(uid),
        viewerPrivacy,
      });
    };

    const seenByMap = new Map();
    for (const entry of message.seenBy || []) {
      const formattedUser = formatReceiptUser(entry.user);
      if (!formattedUser || formattedUser._id.toString() === msgSenderStr) continue;
      seenByMap.set(formattedUser._id.toString(), {
        user: formattedUser,
        at: entry.at,
      });
    }

    // Legacy DM support: if DM has seen === true before seenBy existed, show partner in seenBy
    if (!isGroup && message.seen && seenByMap.size === 0 && partnerId) {
      const partnerDoc = await User.findById(partnerId).select(USER_POPULATE_FIELDS).lean();
      const formattedPartner = formatReceiptUser(partnerDoc);
      if (formattedPartner) {
        seenByMap.set(partnerId, { user: formattedPartner, at: message.createdAt });
      }
    }

    const seenByList = Array.from(seenByMap.values()).sort(
      (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()
    );

    const deliveredOnlyMap = new Map();
    for (const entry of message.deliveredTo || []) {
      const formattedUser = formatReceiptUser(entry.user);
      if (!formattedUser) continue;
      const uid = formattedUser._id.toString();
      if (uid === msgSenderStr || seenByMap.has(uid)) continue;
      deliveredOnlyMap.set(uid, {
        user: formattedUser,
        at: entry.at,
      });
    }

    const deliveredToList = Array.from(deliveredOnlyMap.values()).sort(
      (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()
    );

    await hydrateAvatarUrls(seenByList);
    await hydrateAvatarUrls(deliveredToList);

    res.status(200).json({
      success: true,
      info: {
        messageId: message._id.toString(),
        isGroup,
        createdAt: message.createdAt,
        seen: Boolean(message.seen || seenByList.length > 0),
        seenBy: seenByList,
        deliveredTo: deliveredToList,
      },
    });
  })
);

// @route   GET /api/messages/:messageId/file-url
// @desc    Generates a fresh 1-hour presigned S3 GET URL for a chat attachment after re-checking permissions
router.get(
  '/messages/:messageId/file-url',
  asyncHandler(async (req, res) => {
    const { messageId } = req.params;
    assertValidObjectId(messageId, 'message ID');

    const message = await Message.findById(messageId).lean();
    if (!message) {
      throw createHttpError(
        404,
        'This message could not be found.',
        ERROR_CODES.NOT_FOUND
      );
    }

    const myId = req.user._id.toString();

    if (message.group) {
      await assertGroupMember(message.group, req.user._id);
    } else {
      const senderId = message.sender?.toString();
      const receiverId = message.receiver?.toString();
      if (senderId !== myId && receiverId !== myId) {
        throw createHttpError(
          403,
          'You cannot view this file.',
          ERROR_CODES.NOT_ALLOWED
        );
      }
      const partnerId = senderId === myId ? receiverId : senderId;
      await assertCanChat(req.user._id, partnerId);
    }

    if (!message.file?.key) {
      return res.status(200).json({
        success: true,
        unavailable: true,
        key: '',
        url: '',
        expiresAt: 0,
      });
    }

    const url = await getPresignedGetUrl(message.file.key);
    return res.status(200).json({
      success: true,
      unavailable: !url,
      key: message.file.key,
      url,
      expiresAt: url ? Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000 : 0,
    });
  })
);

// @route   PATCH /api/messages/seen/:userId
// @desc    Marks unseen messages from :userId as seen (only if accepted and not blocked)
router.patch(
  '/messages/seen/:userId',
  asyncHandler(async (req, res) => {
    const { userId } = req.params;

    assertValidObjectId(userId, 'user ID');
    await assertCanChat(req.user._id, userId);

    const now = new Date();
    const unseenFilter = {
      sender: userId,
      receiver: req.user._id,
      seen: false,
    };

    const result = await Message.updateMany(unseenFilter, {
      $set: { seen: true },
      $push: {
        seenBy: { user: req.user._id, at: now },
        deliveredTo: { user: req.user._id, at: now },
      },
    });

    // Notify the sender in real time via Socket.io so their checkmarks update
    if (result.modifiedCount > 0) {
      const io = req.app.get('io');
      if (io) {
        io.to(userId).emit('message:seen', {
          byUserId: req.user._id.toString(),
          seenAt: now,
        });
      }
    }

    res.status(200).json({
      success: true,
      modifiedCount: result.modifiedCount,
    });
  })
);

// @route   POST /api/upload?receiverId=  OR  ?groupId=
// @desc    Validates file MIME/size/permissions and performs signed upload to Cloudinary
router.post(
  '/upload',
  asyncHandler(async (req, res, next) => {
    // Reject unauthorized/blocked/non-member uploads BEFORE multer buffers bytes into memory
    if (req.query.receiverId || req.query.groupId) {
      await assertUploadTargetAllowed(req.user._id, {
        receiverId: req.query.receiverId,
        groupId: req.query.groupId,
      });
    }
    next();
  }),
  uploadSingleFile,
  asyncHandler(async (req, res) => {
    if (!isS3Configured()) {
      console.error('Upload error: AWS S3 environment variables are missing');
      throw createHttpError(
        500,
        'File upload is temporarily unavailable. Please try again later.',
        ERROR_CODES.UPLOAD_FAILED
      );
    }

    const receiverId = req.query.receiverId || req.body?.receiverId;
    const groupId = req.query.groupId || req.body?.groupId;

    if (!req.query.receiverId && !req.query.groupId) {
      await assertUploadTargetAllowed(req.user._id, { receiverId, groupId });
    }

    const { category, sanitizedName, ext, mimeType, size } =
      validateUploadedFile(req.file);

    // Validate client-supplied duration for audio before uploading
    let clientDuration = 0;
    const rawDuration = req.body?.duration ?? req.query.duration;
    if (category === 'audio' && rawDuration !== undefined && rawDuration !== '') {
      const parsed = Number(rawDuration);
      if (
        !Number.isFinite(parsed) ||
        parsed <= 0 ||
        parsed > MAX_AUDIO_DURATION_SECONDS
      ) {
        throw createHttpError(
          400,
          'Voice messages must be between 1 second and 5 minutes long.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      clientDuration = Math.round(parsed);
    }

    const key = buildChatObjectKey(req.user._id, ext);

    await uploadBufferToS3({
      key,
      buffer: req.file.buffer,
      contentType: mimeType,
    });

    const url = await getPresignedGetUrl(key);
    const expiresAt = url ? Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000 : 0;

    const fileMetadata = {
      key,
      url,
      name: sanitizedName,
      size,
      mimeType,
      duration: clientDuration,
      expiresAt,
    };

    res.status(201).json({
      success: true,
      type: category,
      ...fileMetadata,
      file: fileMetadata,
    });
  })
);

// @route   GET /api/call/ice-servers
// @desc    Returns STUN + dynamic/ephemeral TURN server credentials for WebRTC calls
router.get(
  '/call/ice-servers',
  asyncHandler(async (req, res) => {
    const iceConfig = getIceServersForUser(req.user._id.toString());
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      success: true,
      ...iceConfig,
    });
  })
);

// @route   GET /api/calls
// @desc    Returns paginated 1-to-1 and group voice & video call history (incoming, outgoing, missed)
router.get(
  '/calls',
  asyncHandler(async (req, res) => {
    const myId = req.user._id;
    const myIdStr = myId.toString();
    const filter = String(req.query.filter || 'all').toLowerCase();
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const skip = (page - 1) * limit;

    let query = { participants: myId };
    if (filter === 'incoming') {
      query = {
        $or: [
          { callee: myId },
          { group: { $ne: null }, participants: myId, caller: { $ne: myId } },
        ],
      };
    } else if (filter === 'outgoing') {
      query = { caller: myId };
    } else if (filter === 'missed') {
      query = {
        $or: [
          { callee: myId, status: { $in: ['missed', 'busy'] } },
          {
            group: { $ne: null },
            participants: myId,
            caller: { $ne: myId },
            status: 'missed',
          },
        ],
      };
    }

    const [rawCalls, total, blockedIds, contactSet] = await Promise.all([
      Call.find(query)
        .sort({ startedAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('caller', '-__v')
        .populate('callee', '-__v')
        .populate('group', 'name avatar avatarKey members settings')
        .lean(),
      Call.countDocuments(query),
      getBlockedUserIdsFor(myIdStr),
      getAcceptedContactIdSet(myIdStr),
    ]);

    const blockedSet = new Set(blockedIds);
    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;

    const hydratedTargets = [];
    const calls = rawCalls
      .filter((callDoc) => {
        if (callDoc.group) return true;
        const callerIdStr = callDoc.caller?._id?.toString() || callDoc.caller?.toString() || '';
        const calleeIdStr = callDoc.callee?._id?.toString() || callDoc.callee?.toString() || '';
        const partnerIdStr = callerIdStr === myIdStr ? calleeIdStr : callerIdStr;
        // Respect block rules completely in 1-to-1 Calls history
        return !partnerIdStr || !blockedSet.has(partnerIdStr);
      })
      .map((callDoc) => {
        const callerIdStr = callDoc.caller?._id?.toString() || callDoc.caller?.toString() || '';
        const calleeIdStr = callDoc.callee?._id?.toString() || callDoc.callee?.toString() || '';
        const isOutgoing = callerIdStr === myIdStr;

        // Normalize legacy status strings seamlessly
        const rawStatus = callDoc.status;
        const normalizedStatus =
          rawStatus === 'completed'
            ? 'answered'
            : rawStatus === 'rejected'
            ? 'declined'
            : rawStatus;

        if (callDoc.group) {
          const groupObj =
            typeof callDoc.group === 'object' && callDoc.group._id ? callDoc.group : null;
          const groupIdStr = groupObj?._id?.toString() || callDoc.group?.toString() || '';
          const groupMembers = Array.isArray(groupObj?.members) ? groupObj.members : [];
          const isStillMember = Boolean(
            groupObj &&
              groupMembers.some((m) => (m.user?._id || m.user)?.toString() === myIdStr)
          );

          const groupSummary = groupObj
            ? {
                _id: groupIdStr,
                name: groupObj.name || 'Group',
                avatar: groupObj.avatar || '',
                avatarUrl: '',
                isGroup: true,
                memberCount: groupMembers.length,
              }
            : {
                _id: groupIdStr,
                name: 'Deleted Group',
                avatar: '',
                avatarUrl: '',
                isGroup: true,
                memberCount: 0,
              };

          hydratedTargets.push(groupSummary);

          const callerDoc =
            callDoc.caller && typeof callDoc.caller === 'object' ? callDoc.caller : null;
          const callerName = callerDoc
            ? formatUserForViewer(callerDoc, {
                isContact: callerIdStr === myIdStr || contactSet.has(callerIdStr),
                isBlocked: blockedSet.has(callerIdStr),
                viewerPrivacy,
              }).name
            : '';

          return {
            _id: callDoc._id.toString(),
            callId: callDoc._id.toString(),
            isGroup: true,
            groupId: groupIdStr,
            group: groupSummary,
            callerId: callerIdStr,
            callerName,
            calleeId: '',
            direction: isOutgoing ? 'outgoing' : 'incoming',
            type: callDoc.type,
            status: normalizedStatus,
            endReason: callDoc.endReason || '',
            startedAt: callDoc.startedAt,
            answeredAt: callDoc.answeredAt || null,
            endedAt: callDoc.endedAt || null,
            duration: callDoc.duration || 0,
            canCallBack: Boolean(groupObj && isStillMember && groupMembers.length >= 2),
            partner: groupSummary,
          };
        }

        const partnerDoc = isOutgoing ? callDoc.callee : callDoc.caller;
        const partnerIdStr = partnerDoc?._id?.toString() || (isOutgoing ? calleeIdStr : callerIdStr);

        const isPartnerContact = partnerIdStr ? contactSet.has(partnerIdStr) : false;

        const partner =
          partnerDoc && typeof partnerDoc === 'object' && partnerDoc._id
            ? formatUserForViewer(partnerDoc, {
                isContact: isPartnerContact,
                isBlocked: false,
                viewerPrivacy,
              })
            : { _id: partnerIdStr, name: 'Deleted User' };

        if (partner) {
          hydratedTargets.push(partner);
        }

        return {
          _id: callDoc._id.toString(),
          callId: callDoc._id.toString(),
          isGroup: false,
          callerId: callerIdStr,
          calleeId: calleeIdStr,
          direction: isOutgoing ? 'outgoing' : 'incoming',
          type: callDoc.type,
          status: normalizedStatus,
          endReason: callDoc.endReason || '',
          startedAt: callDoc.startedAt,
          answeredAt: callDoc.answeredAt || null,
          endedAt: callDoc.endedAt || null,
          duration: callDoc.duration || 0,
          canCallBack: Boolean(
            partnerIdStr &&
              partnerDoc &&
              typeof partnerDoc === 'object' &&
              partnerDoc._id &&
              isPartnerContact
          ),
          partner,
        };
      });

    await hydrateAvatarUrls(hydratedTargets);

    res.status(200).json({
      success: true,
      calls,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + calls.length < total,
      },
    });
  })
);

// @route   GET /api/push/vapid-public-key
// @desc    Returns the public VAPID key so the browser Service Worker can subscribe for push alerts
router.get(
  '/push/vapid-public-key',
  asyncHandler(async (req, res) => {
    const config = getVapidConfig();
    const enabled = isWebPushConfigured();
    res.set('Cache-Control', 'public, max-age=3600');
    res.status(200).json({
      success: true,
      enabled,
      publicKey: enabled ? config.publicKey : null,
    });
  })
);

// @route   POST /api/push/subscribe
// @desc    Stores a browser PushSubscription for background incoming call alerts
router.post(
  '/push/subscribe',
  asyncHandler(async (req, res) => {
    const subscription = req.body?.subscription || req.body;
    const endpoint =
      typeof subscription?.endpoint === 'string' ? subscription.endpoint.trim() : '';
    const p256dh =
      typeof subscription?.keys?.p256dh === 'string'
        ? subscription.keys.p256dh.trim()
        : '';
    const authKey =
      typeof subscription?.keys?.auth === 'string'
        ? subscription.keys.auth.trim()
        : '';

    if (
      !endpoint.startsWith('https://') ||
      endpoint.length > 2048 ||
      !p256dh ||
      p256dh.length > 512 ||
      !authKey ||
      authKey.length > 512
    ) {
      throw createHttpError(
        400,
        'Invalid push notification subscription.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const userAgent = String(req.get('user-agent') || '').slice(0, 200);

    await User.updateOne(
      { _id: req.user._id },
      { $pull: { pushSubscriptions: { endpoint } } }
    );

    await User.updateOne(
      { _id: req.user._id },
      {
        $push: {
          pushSubscriptions: {
            $each: [
              {
                endpoint,
                keys: { p256dh, auth: authKey },
                userAgent,
                createdAt: new Date(),
              },
            ],
            $slice: -10,
          },
        },
      }
    );

    res.status(201).json({
      success: true,
      message: 'Background call alerts enabled on this device.',
    });
  })
);

// @route   DELETE /api/push/unsubscribe
// @desc    Removes a stored Web Push subscription for the current browser
router.delete(
  '/push/unsubscribe',
  asyncHandler(async (req, res) => {
    const endpoint =
      typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    if (endpoint) {
      await User.updateOne(
        { _id: req.user._id },
        { $pull: { pushSubscriptions: { endpoint } } }
      );
    }
    res.status(200).json({
      success: true,
      message: 'Push alerts removed for this device.',
    });
  })
);

module.exports = router;
