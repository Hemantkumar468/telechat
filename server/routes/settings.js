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
  isS3Configured,
  buildAvatarObjectKey,
  uploadBufferToS3,
  deleteObjectFromS3,
} = require('../config/s3');
const { hydrateAvatarUrls } = require('../utils/s3Media');
const {
  MEDIA_RULES,
  validateUploadedFile,
} = require('../utils/mediaValidation');
const {
  normalizeSettings,
  formatUserForViewer,
  validatePrivacyPatch,
  sanitizeStatusPrivacyPatch,
  validateSettingsPatch,
} = require('../utils/privacy');
const {
  getGroupRoomName,
  populateRawGroupById,
  emitSanitizedGroupEvent,
  createSystemMessageAndEmit,
} = require('../utils/groupHelpers');
const { syncUserPresence, emitPrivacyUpdated } = require('../socket/socketHandler');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const stripControlChars = (str) => str.replace(/[\u0000-\u001F\u007F]/g, '');

const USERNAME_REGEX = /^[a-z0-9_]{3,20}$/;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MB

// Multer memory storage capped at 5 MB for avatar images
const uploadAvatarMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_AVATAR_BYTES,
    files: 1,
  },
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'avatar', maxCount: 1 },
]);

// @route   GET /api/settings
// @desc    Returns the logged-in user's profile and normalized settings
router.get(
  '/settings',
  asyncHandler(async (req, res) => {
    const selfUser = formatUserForViewer(req.user, { isSelf: true });
    await hydrateAvatarUrls(selfUser);
    res.status(200).json({
      success: true,
      user: selfUser,
      settings: selfUser.settings,
    });
  })
);

// @route   PATCH /api/settings
// @desc    Validates whitelisted settings keys, updates DB, and emits settings:updated
router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const mongoSet = validateSettingsPatch(req.body);
    await sanitizeStatusPrivacyPatch(req.user._id, mongoSet);

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: mongoSet },
      { new: true, runValidators: true }
    ).select('-__v');

    if (!updatedUser) {
      throw createHttpError(404, 'Account not found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    await hydrateAvatarUrls(formattedUser);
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

      const hasPrivacyChange = Object.keys(mongoSet).some((k) =>
        k.startsWith('settings.privacy.')
      );
      if (hasPrivacyChange) {
        await emitPrivacyUpdated(io, myId);
      }
    }

    res.status(200).json({
      success: true,
      settings: formattedUser.settings,
      user: formattedUser,
    });
  })
);

// @route   GET /api/settings/privacy
// @desc    Returns the logged-in user's normalized privacy settings (JWT user ID)
router.get(
  '/settings/privacy',
  asyncHandler(async (req, res) => {
    const settings = normalizeSettings(req.user.settings);
    res.status(200).json({
      success: true,
      privacy: settings.privacy,
    });
  })
);

// @route   PATCH /api/settings/privacy
// @desc    Validates whitelisted privacy options, updates DB, syncs presence, emits privacy:updated
router.patch(
  '/settings/privacy',
  asyncHandler(async (req, res) => {
    const mongoSet = validatePrivacyPatch(req.body);
    await sanitizeStatusPrivacyPatch(req.user._id, mongoSet);

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: mongoSet },
      { new: true, runValidators: true }
    ).select('-__v');

    if (!updatedUser) {
      throw createHttpError(404, 'Account not found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    await hydrateAvatarUrls(formattedUser);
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

      await emitPrivacyUpdated(io, myId);
    }

    res.status(200).json({
      success: true,
      privacy: formattedUser.settings.privacy,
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
        message: 'Username must be 3–20 lowercase letters, numbers, or underscores.',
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
      throw createHttpError(
        400,
        'Please check your profile details and try again.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const allowedKeys = new Set(['name', 'username', 'bio']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw createHttpError(
          400,
          'Some profile details cannot be changed here.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
    }

    const mongoSet = {};
    const mongoUnset = {};

    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        throw createHttpError(400, 'Please enter a valid name.', ERROR_CODES.VALIDATION_ERROR);
      }
      const cleanName = stripControlChars(body.name).trim();
      if (cleanName.length < 2 || cleanName.length > 50) {
        throw createHttpError(
          400,
          'Name must be between 2 and 50 characters.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet.name = cleanName;
    }

    if (body.bio !== undefined) {
      if (typeof body.bio !== 'string') {
        throw createHttpError(400, 'Please enter a valid bio.', ERROR_CODES.VALIDATION_ERROR);
      }
      const cleanBio = stripControlChars(body.bio).trim();
      if (cleanBio.length > 150) {
        throw createHttpError(
          400,
          'Bio cannot be longer than 150 characters.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet.bio = cleanBio;
    }

    if (body.username !== undefined) {
      if (body.username === '' || body.username === null) {
        mongoUnset.username = 1;
      } else if (typeof body.username !== 'string') {
        throw createHttpError(
          400,
          'Please enter a valid username.',
          ERROR_CODES.VALIDATION_ERROR
        );
      } else {
        const cleanUsername = stripControlChars(body.username).trim().toLowerCase();
        if (!USERNAME_REGEX.test(cleanUsername)) {
          throw createHttpError(
            400,
            'Username must be 3–20 characters using only lowercase letters, numbers, or underscores.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }

        const existingOwner = await User.exists({
          username: cleanUsername,
          _id: { $ne: req.user._id },
        });
        if (existingOwner) {
          throw createHttpError(
            409,
            'That username is already taken. Try another one.',
            ERROR_CODES.USERNAME_TAKEN
          );
        }
        mongoSet.username = cleanUsername;
      }
    }

    if (Object.keys(mongoSet).length === 0 && Object.keys(mongoUnset).length === 0) {
      throw createHttpError(
        400,
        'Please enter a name, username, or bio to save.',
        ERROR_CODES.VALIDATION_ERROR
      );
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
        throw createHttpError(
          409,
          'That username is already taken. Try another one.',
          ERROR_CODES.USERNAME_TAKEN
        );
      }
      throw err;
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    await hydrateAvatarUrls(formattedUser);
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
// @desc    Uploads a profile avatar image (JPG/PNG/WEBP, max 5 MB) to private AWS S3
router.post(
  '/profile/avatar',
  uploadAvatarMiddleware,
  asyncHandler(async (req, res) => {
    if (!isS3Configured()) {
      console.error('Avatar upload error: AWS S3 environment variables are missing');
      throw createHttpError(
        500,
        'Photo upload is temporarily unavailable. Please try again later.',
        ERROR_CODES.UPLOAD_FAILED
      );
    }

    const uploadedFile =
      req.files?.file?.[0] || req.files?.avatar?.[0] || req.file;

    const { category, ext, mimeType, size } =
      validateUploadedFile(uploadedFile);

    if (category !== 'image') {
      throw createHttpError(
        400,
        'Please choose a photo file (JPG, PNG, or WEBP).',
        ERROR_CODES.FILE_TYPE_NOT_ALLOWED
      );
    }

    if (size > MAX_AVATAR_BYTES) {
      throw createHttpError(
        413,
        'Profile photo must be 5 MB or less.',
        ERROR_CODES.FILE_TOO_LARGE
      );
    }

    const oldAvatarKey = req.user.avatarKey || '';
    const avatarKey = buildAvatarObjectKey(req.user._id, ext);

    await uploadBufferToS3({
      key: avatarKey,
      buffer: uploadedFile.buffer,
      contentType: mimeType,
    });

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      {
        $set: {
          avatar: '',
          avatarKey,
        },
      },
      { new: true }
    ).select('-__v');

    if (oldAvatarKey && oldAvatarKey !== avatarKey) {
      await deleteObjectFromS3(oldAvatarKey).catch((err) => {
        console.error('Old avatar cleanup failed:', err?.message || 'Cleanup error');
      });
    }

    const formattedUser = formatUserForViewer(updatedUser, { isSelf: true });
    await hydrateAvatarUrls(formattedUser);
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
        'Please type your exact email address to confirm deleting your account.',
        ERROR_CODES.VALIDATION_ERROR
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
        const rawGroup = await populateRawGroupById(group._id);
        await emitSanitizedGroupEvent(
          io,
          rawGroup,
          'group:member:removed',
          (g) => ({
            groupId: groupIdStr,
            userId: myId,
            left: true,
            promotedAdminId,
            group: g,
          }),
          [myId]
        );
        await io.in(myId).socketsLeave(roomName);
        if (promotedAdminId) {
          await emitSanitizedGroupEvent(io, rawGroup, 'group:updated', (g) => ({
            group: g,
          }));
        }
      }
    }

    // 2. Delete all messages, connections, blocks, avatar object, and the User record itself
    const userAvatarKey = req.user.avatarKey || '';
    await Promise.all([
      Message.deleteMany({ $or: [{ sender: req.user._id }, { receiver: req.user._id }] }),
      Connection.deleteMany({
        $or: [{ requester: req.user._id }, { recipient: req.user._id }],
      }),
      Block.deleteMany({
        $or: [{ blocker: req.user._id }, { blocked: req.user._id }],
      }),
      User.deleteOne({ _id: req.user._id }),
      userAvatarKey ? deleteObjectFromS3(userAvatarKey).catch(() => {}) : Promise.resolve(),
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
