const express = require('express');
const path = require('path');
const multer = require('multer');
const User = require('../models/User');
const Message = require('../models/Message');
const Connection = require('../models/Connection');
const Block = require('../models/Block');
const Group = require('../models/Group');
const { getTokenCookieOptions } = require('./auth');
const {
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
} = require('../config/cloudinary');
const {
  MEDIA_RULES,
  validateUploadedFile,
} = require('../utils/mediaValidation');
const {
  normalizeSettings,
  formatUserForViewer,
  validateSettingsPatch,
} = require('../utils/privacy');
const {
  getGroupRoomName,
  populateGroupById,
  createSystemMessageAndEmit,
} = require('../utils/groupHelpers');
const { syncUserPresence } = require('../socket/socketHandler');

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const stripControlChars = (str) => str.replace(/[\u0000-\u001F\u007F]/g, '');

const USERNAME_REGEX = /^[a-z0-9_]{3,20}$/;

// Multer memory storage capped at 10 MB for avatar images
const uploadAvatarMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MEDIA_RULES.image.maxBytes,
    files: 1,
  },
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'avatar', maxCount: 1 },
]);

// @route   GET /api/settings
// @desc    Returns the logged-in user's profile and normalized settings
router.get('/settings', (req, res) => {
  const selfUser = formatUserForViewer(req.user, { isSelf: true });
  res.status(200).json({
    success: true,
    user: selfUser,
    settings: selfUser.settings,
  });
});

// @route   PATCH /api/settings
// @desc    Validates whitelisted settings keys, updates DB, and emits settings:updated
router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const mongoSet = validateSettingsPatch(req.body);

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: mongoSet },
      { new: true, runValidators: true }
    ).select('-__v');

    if (!updatedUser) {
      throw createHttpError(404, 'User not found');
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    const io = req.app.get('io');
    const myId = req.user._id.toString();

    if (io) {
      io.to(myId).emit('settings:updated', {
        settings: formattedUser.settings,
        user: formattedUser,
      });

      if (mongoSet['settings.privacy.onlineStatus'] !== undefined) {
        await syncUserPresence(io, myId);
      }
    }

    res.status(200).json({
      success: true,
      settings: formattedUser.settings,
      user: formattedUser,
    });
  })
);

// @route   GET /api/profile/username-available?username=
// @desc    Checks whether a username is valid and available (excluding self)
router.get(
  '/profile/username-available',
  asyncHandler(async (req, res) => {
    const raw = typeof req.query.username === 'string' ? req.query.username : '';
    const candidate = raw.trim().toLowerCase();

    if (!USERNAME_REGEX.test(candidate)) {
      return res.status(200).json({
        success: true,
        valid: false,
        available: false,
        message: 'Username must be 3-20 lowercase letters, numbers, or underscores',
      });
    }

    const taken = await User.exists({
      username: candidate,
      _id: { $ne: req.user._id },
    });

    res.status(200).json({
      success: true,
      valid: true,
      available: !taken,
    });
  })
);

// @route   PATCH /api/profile
// @desc    Updates name, username, and bio (user ID strictly from JWT)
router.patch(
  '/profile',
  asyncHandler(async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw createHttpError(400, 'Profile payload must be a JSON object');
    }

    const allowedKeys = new Set(['name', 'username', 'bio']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw createHttpError(400, `Unsupported profile field: ${key}`);
      }
    }

    const mongoSet = {};
    const mongoUnset = {};

    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        throw createHttpError(400, 'Name must be a string');
      }
      const cleanName = stripControlChars(body.name).trim();
      if (!cleanName || cleanName.length > 60) {
        throw createHttpError(400, 'Name must be between 1 and 60 characters');
      }
      mongoSet.name = cleanName;
    }

    if (body.bio !== undefined) {
      if (typeof body.bio !== 'string') {
        throw createHttpError(400, 'Bio must be a string');
      }
      const cleanBio = stripControlChars(body.bio).trim();
      if (cleanBio.length > 150) {
        throw createHttpError(400, 'Bio must be 150 characters or less');
      }
      mongoSet.bio = cleanBio;
    }

    if (body.username !== undefined) {
      if (body.username === '' || body.username === null) {
        mongoUnset.username = 1;
      } else if (typeof body.username !== 'string') {
        throw createHttpError(400, 'Username must be a string');
      } else {
        const cleanUsername = stripControlChars(body.username).trim().toLowerCase();
        if (!USERNAME_REGEX.test(cleanUsername)) {
          throw createHttpError(
            400,
            'Username must be 3-20 characters using lowercase letters, numbers, or underscores'
          );
        }

        const existingOwner = await User.exists({
          username: cleanUsername,
          _id: { $ne: req.user._id },
        });
        if (existingOwner) {
          throw createHttpError(409, 'Username is already taken');
        }
        mongoSet.username = cleanUsername;
      }
    }

    if (Object.keys(mongoSet).length === 0 && Object.keys(mongoUnset).length === 0) {
      throw createHttpError(400, 'Provide name, username, or bio to update');
    }

    const updateDoc = {};
    if (Object.keys(mongoSet).length > 0) updateDoc.$set = mongoSet;
    if (Object.keys(mongoUnset).length > 0) updateDoc.$unset = mongoUnset;

    let updatedUser;
    try {
      updatedUser = await User.findByIdAndUpdate(req.user._id, updateDoc, {
        new: true,
        runValidators: true,
      }).select('-__v');
    } catch (err) {
      if (err.code === 11000) {
        throw createHttpError(409, 'Username is already taken');
      }
      throw err;
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    const io = req.app.get('io');

    if (io) {
      io.to(req.user._id.toString()).emit('settings:updated', {
        settings: normalizeSettings(updatedUser.settings),
        user: formattedUser,
      });
    }

    res.status(200).json({
      success: true,
      user: formattedUser,
    });
  })
);

// @route   POST /api/profile/avatar
// @desc    Uploads a profile avatar image (JPG/PNG/WEBP, max 10 MB) to Cloudinary
router.post(
  '/profile/avatar',
  uploadAvatarMiddleware,
  asyncHandler(async (req, res) => {
    if (!isCloudinaryConfigured()) {
      throw createHttpError(
        500,
        'Cloudinary is not configured on the server (.env missing CLOUDINARY_* keys)'
      );
    }

    const uploadedFile =
      req.files?.file?.[0] || req.files?.avatar?.[0] || req.file;

    const { category, resourceType, sanitizedName } =
      validateUploadedFile(uploadedFile);

    if (category !== 'image') {
      throw createHttpError(
        400,
        'Avatar must be an image file (jpg, png, or webp)'
      );
    }

    const stem = path.parse(sanitizedName).name;
    const uploaded = await uploadBufferToCloudinary(uploadedFile.buffer, {
      folder: 'telechat_avatars',
      resource_type: resourceType,
      public_id: `${req.user._id}-${Date.now()}-${stem}`,
    });

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { avatar: uploaded.secure_url } },
      { new: true }
    ).select('-__v');

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    const io = req.app.get('io');

    if (io) {
      io.to(req.user._id.toString()).emit('settings:updated', {
        settings: formattedUser.settings,
        user: formattedUser,
      });
    }

    res.status(200).json({
      success: true,
      avatar: formattedUser.avatar,
      user: formattedUser,
    });
  })
);

// @route   DELETE /api/account
// @desc    Requires email confirmation; removes user, messages, connections, blocks,
//          leaves/updates groups, disconnects sockets, and clears JWT cookie
router.delete(
  '/account',
  asyncHandler(async (req, res) => {
    const confirmEmail =
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : '';

    if (!confirmEmail || confirmEmail !== req.user.email.toLowerCase()) {
      throw createHttpError(
        400,
        'Please type your exact email address to confirm account deletion'
      );
    }

    const myId = req.user._id.toString();
    const myName = req.user.name;
    const io = req.app.get('io');

    // 1. Remove user from every group they belong to (promote oldest member or delete empty group)
    const userGroups = await Group.find({ 'members.user': req.user._id });
    for (const group of userGroups) {
      const groupIdStr = group._id.toString();
      const roomName = getGroupRoomName(group._id);
      group.members = group.members.filter((m) => m.user.toString() !== myId);

      if (group.members.length === 0) {
        await Promise.all([
          Group.deleteOne({ _id: group._id }),
          Message.deleteMany({ group: group._id }),
        ]);

        if (io) {
          io.to(roomName).emit('group:member:removed', {
            groupId: groupIdStr,
            userId: myId,
            left: true,
            groupDeleted: true,
          });
          await io.in(myId).socketsLeave(roomName);
        }
        continue;
      }

      let promotedAdminId = null;
      const hasAdmin = group.members.some((m) => m.role === 'admin');
      if (!hasAdmin) {
        let oldestMember = group.members[0];
        for (const candidate of group.members) {
          if (
            new Date(candidate.joinedAt).getTime() <
            new Date(oldestMember.joinedAt).getTime()
          ) {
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
        `${myName} left the group`
      );

      if (io) {
        const populatedGroup = await populateGroupById(group._id);
        io.to(roomName).emit('group:member:removed', {
          groupId: groupIdStr,
          userId: myId,
          left: true,
          promotedAdminId,
          group: populatedGroup,
        });
        await io.in(myId).socketsLeave(roomName);
        if (promotedAdminId) {
          io.to(roomName).emit('group:updated', { group: populatedGroup });
        }
      }
    }

    // 2. Delete all messages, connections, blocks, and the User record itself
    await Promise.all([
      Message.deleteMany({ $or: [{ sender: req.user._id }, { receiver: req.user._id }] }),
      Connection.deleteMany({
        $or: [{ requester: req.user._id }, { recipient: req.user._id }],
      }),
      Block.deleteMany({
        $or: [{ blocker: req.user._id }, { blocked: req.user._id }],
      }),
      User.deleteOne({ _id: req.user._id }),
    ]);

    // 3. Disconnect active sockets and clear the httpOnly JWT cookie
    if (io) {
      io.in(myId).disconnectSockets(true);
    }
    res.clearCookie('token', getTokenCookieOptions());

    res.status(200).json({
      success: true,
      message: 'Account deleted permanently',
    });
  })
);

module.exports = router;
