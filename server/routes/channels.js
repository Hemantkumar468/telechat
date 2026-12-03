const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const multer = require('multer');
const Channel = require('../models/Channel');
const Follow = require('../models/Follow');
const ChannelPost = require('../models/ChannelPost');
const User = require('../models/User');
const {
  isS3Configured,
  buildChannelPhotoObjectKey,
  buildChannelPostObjectKey,
  uploadBufferToS3,
} = require('../config/s3');
const {
  MAX_UPLOAD_BYTES,
  validateUploadedFile,
} = require('../utils/mediaValidation');
const {
  getChannelRoomName,
  generateInviteToken,
  isValidInviteToken,
  normalizeSlugInput,
  buildUniqueSlugFromName,
  resolveChannelByIdOrSlug,
  getChannelRole,
  assertNotBlockedFromChannel,
  assertChannelOwner,
  assertChannelAdmin,
  assertCanReadChannel,
  assertCanReactOrVote,
  sanitizeChannelForViewer,
  sanitizeReactionsForViewer,
  presignChannelPostKeys,
  formatChannelPostForViewer,
  deleteS3KeysWithRetryQueue,
  permanentlyDeleteChannelResources,
  validateReactionEmoji,
  hydrateChannelMedia,
} = require('../utils/channelHelpers');
const { getBlockBetween, getBlockedUserIdsFor } = require('../utils/relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const { hydrateAvatarUrls } = require('../utils/s3Media');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

const MAX_CHANNEL_PHOTO_BYTES = 5 * 1024 * 1024;
const USER_POPULATE_FIELDS =
  'name username bio email avatar avatarKey lastSeen settings createdAt';

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const stripControlChars = (str) =>
  String(str || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');

const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const assertValidObjectId = (id, label = 'ID') => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw createHttpError(
      400,
      `The ${label} looks wrong. Please try again.`,
      ERROR_CODES.VALIDATION_ERROR
    );
  }
};

// Multer parser for channel photos (5 MB max)
const parseChannelPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CHANNEL_PHOTO_BYTES,
    files: 1,
  },
}).fields([
  { name: 'photo', maxCount: 1 },
  { name: 'file', maxCount: 1 },
  { name: 'avatar', maxCount: 1 },
]);

const optionalChannelPhotoMiddleware = (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return parseChannelPhotoUpload(req, res, next);
  }
  return next();
};

const getUploadedPhotoFile = (req) =>
  req.files?.photo?.[0] || req.files?.file?.[0] || req.files?.avatar?.[0] || req.file || null;

// Multer parser for channel posts (50 MB max video ceiling)
const parseChannelPostUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'media', maxCount: 1 },
]);

const optionalChannelPostMiddleware = (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return parseChannelPostUpload(req, res, next);
  }
  return next();
};

const getUploadedPostFile = (req) =>
  req.files?.file?.[0] || req.files?.media?.[0] || req.file || null;

const validateChannelPhotoFile = (uploadedFile) => {
  if (!isS3Configured()) {
    throw createHttpError(
      500,
      'Photo upload is temporarily unavailable. Please try again later.',
      ERROR_CODES.UPLOAD_FAILED
    );
  }
  const { category, ext, mimeType, size } = validateUploadedFile(uploadedFile);
  if (category !== 'image') {
    throw createHttpError(
      400,
      'Please choose a JPG, PNG, or WEBP photo.',
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }
  if (size > MAX_CHANNEL_PHOTO_BYTES) {
    throw createHttpError(
      413,
      'Channel photo must be 5 MB or less.',
      ERROR_CODES.FILE_TOO_LARGE
    );
  }
  return { ext, mimeType, buffer: uploadedFile.buffer };
};

// @route   GET /api/channels/discover?search=&page=1&limit=20
// @desc    Lists public channels (searchable, paginated), excluding blocked owners
router.get(
  '/discover',
  asyncHandler(async (req, res) => {
    const myId = req.user._id;
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 50);
    const skip = (page - 1) * limit;

    const blockedIds = await getBlockedUserIdsFor(myId);
    const blockedObjIds = blockedIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    const query = {
      visibility: 'public',
      ...(blockedObjIds.length > 0 ? { owner: { $nin: blockedObjIds } } : {}),
    };

    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (rawSearch) {
      const regex = new RegExp(escapeRegex(rawSearch), 'i');
      query.$or = [{ name: regex }, { slug: regex }, { description: regex }];
    }

    const [channelDocs, total] = await Promise.all([
      Channel.find(query)
        .sort({ followersCount: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Channel.countDocuments(query),
    ]);

    const channelIds = channelDocs.map((c) => c._id);
    const followDocs =
      channelIds.length > 0
        ? await Follow.find({ user: myId, channel: { $in: channelIds } }).lean()
        : [];
    const followByChannel = new Map(
      followDocs.map((f) => [f.channel.toString(), f])
    );

    const channels = channelDocs.map((ch) =>
      sanitizeChannelForViewer(ch, myId, {
        followDoc: followByChannel.get(ch._id.toString()) || null,
      })
    );
    await hydrateChannelMedia(channels);

    res.set('Cache-Control', 'private, max-age=15');
    res.status(200).json({
      success: true,
      channels,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + channels.length < total,
      },
    });
  })
);

// @route   GET /api/channels/mine  (and GET /api/channels alias)
// @desc    Returns logged-in user's followed/owned channels with last post & unread count
const handleGetMyChannels = asyncHandler(async (req, res) => {
  const myId = req.user._id;
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  const skip = (page - 1) * limit;

  const [followDocs, blockedIds] = await Promise.all([
    Follow.find({ user: myId }).lean(),
    getBlockedUserIdsFor(myId),
  ]);

  const blockedObjIds = blockedIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const followedIds = followDocs.map((f) => f.channel);
  const followMap = new Map(followDocs.map((f) => [f.channel.toString(), f]));

  const channelDocs = await Channel.find({
    $or: [
      ...(followedIds.length > 0 ? [{ _id: { $in: followedIds } }] : []),
      { owner: myId },
      { admins: myId },
    ],
    ...(blockedObjIds.length > 0 ? { owner: { $nin: blockedObjIds } } : {}),
  }).lean();

  if (channelDocs.length === 0) {
    return res.status(200).json({
      success: true,
      channels: [],
      pagination: { page, limit, total: 0, hasMore: false },
    });
  }

  const allChannelIds = channelDocs.map((c) => c._id);

  // Batch fetch latest post per channel + unread counts in parallel (avoids N+1 queries)
  const unreadOrPredicates = channelDocs.map((ch) => {
    const follow = followMap.get(ch._id.toString());
    const lastReadAt = follow?.lastReadAt || follow?.createdAt || ch.createdAt;
    return { channel: ch._id, createdAt: { $gt: lastReadAt } };
  });

  const [latestPostsAgg, unreadAgg] = await Promise.all([
    ChannelPost.aggregate([
      { $match: { channel: { $in: allChannelIds } } },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $group: {
          _id: '$channel',
          post: { $first: '$$ROOT' },
        },
      },
    ]),
    ChannelPost.aggregate([
      {
        $match: {
          channel: { $in: allChannelIds },
          createdBy: { $ne: req.user._id },
          $or: unreadOrPredicates,
        },
      },
      {
        $group: {
          _id: '$channel',
          unreadCount: { $sum: 1 },
        },
      },
    ]),
  ]);

  const latestPostByChannel = new Map();
  const rawLatestPosts = [];
  (latestPostsAgg || []).forEach((entry) => {
    if (entry?._id && entry.post) {
      latestPostByChannel.set(entry._id.toString(), entry.post);
      rawLatestPosts.push(entry.post);
    }
  });

  const unreadMap = new Map();
  (unreadAgg || []).forEach((entry) => {
    if (entry?._id) {
      unreadMap.set(entry._id.toString(), entry.unreadCount || 0);
    }
  });

  const mediaUrlMap = await presignChannelPostKeys(rawLatestPosts);

  const enriched = channelDocs.map((ch) => {
    const cidStr = ch._id.toString();
    const follow = followMap.get(cidStr) || null;
    const rawLast = latestPostByChannel.get(cidStr) || null;
    const formattedLast = rawLast
      ? formatChannelPostForViewer(rawLast, myId, {
          presignedUrl: rawLast.mediaKey ? mediaUrlMap.get(rawLast.mediaKey) || '' : '',
          canDelete: getChannelRole(ch, myId) !== 'none',
        })
      : null;

    return sanitizeChannelForViewer(ch, myId, {
      followDoc: follow,
      unreadCount: unreadMap.get(cidStr) || 0,
      lastPost: formattedLast,
    });
  });

  enriched.sort((a, b) => {
    const aTime = new Date(a.lastPost?.createdAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.lastPost?.createdAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });

  const total = enriched.length;
  const paged = enriched.slice(skip, skip + limit);
  await hydrateChannelMedia(paged);

  res.status(200).json({
    success: true,
    channels: paged,
    pagination: {
      page,
      limit,
      total,
      hasMore: skip + paged.length < total,
    },
  });
});

router.get('/mine', handleGetMyChannels);
router.get('/', handleGetMyChannels);

// @route   POST /api/channels
// @desc    Creates a new public or private channel (creator becomes owner and first follower)
router.post(
  '/',
  optionalChannelPhotoMiddleware,
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.name !== 'string') {
      throw createHttpError(
        400,
        'Please enter a channel name.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const name = stripControlChars(body.name).trim();
    if (!name || name.length > Channel.MAX_CHANNEL_NAME_LENGTH) {
      throw createHttpError(
        400,
        `Channel name must be between 1 and ${Channel.MAX_CHANNEL_NAME_LENGTH} characters.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const description =
      typeof body.description === 'string'
        ? stripControlChars(body.description).trim()
        : '';
    if (description.length > Channel.MAX_CHANNEL_DESCRIPTION_LENGTH) {
      throw createHttpError(
        400,
        `Description can be up to ${Channel.MAX_CHANNEL_DESCRIPTION_LENGTH} characters.`,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const rawVisibility =
      typeof body.visibility === 'string' ? body.visibility.trim().toLowerCase() : 'public';
    if (!Channel.CHANNEL_VISIBILITY_MODES.includes(rawVisibility)) {
      throw createHttpError(
        400,
        'Channel visibility must be public or private.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    let slug = '';
    if (typeof body.slug === 'string' && body.slug.trim()) {
      slug = normalizeSlugInput(body.slug);
      if (slug.length < 3 || !Channel.SLUG_REGEX.test(slug)) {
        throw createHttpError(
          400,
          'Channel link name must be 3–40 lowercase letters, numbers, or hyphens.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      const existingSlug = await Channel.exists({ slug });
      if (existingSlug) {
        throw createHttpError(
          409,
          'That channel link name is already taken.',
          ERROR_CODES.CONFLICT
        );
      }
    } else {
      slug = await buildUniqueSlugFromName(name);
    }

    const uploadedFile = getUploadedPhotoFile(req);
    const channelId = new mongoose.Types.ObjectId();
    let photoKey = '';

    if (uploadedFile) {
      const validated = validateChannelPhotoFile(uploadedFile);
      photoKey = buildChannelPhotoObjectKey(channelId, validated.ext);
      await uploadBufferToS3({
        key: photoKey,
        buffer: validated.buffer,
        contentType: validated.mimeType,
      });
    }

    const inviteToken = generateInviteToken();
    let createdChannel;
    try {
      createdChannel = await Channel.create({
        _id: channelId,
        name,
        description,
        photoKey,
        owner: req.user._id,
        admins: [],
        slug,
        visibility: rawVisibility,
        inviteToken,
        followersCount: 1,
      });

      await Follow.create({
        channel: channelId,
        user: req.user._id,
        mutedAt: null,
        lastReadAt: new Date(),
      });
    } catch (err) {
      if (photoKey) {
        await deleteS3KeysWithRetryQueue([photoKey], channelId);
      }
      if (createdChannel?._id) {
        await Channel.deleteOne({ _id: createdChannel._id }).catch(() => {});
        await Follow.deleteMany({ channel: createdChannel._id }).catch(() => {});
      }
      throw err;
    }

    const io = req.app.get('io');
    const myIdStr = req.user._id.toString();
    if (io) {
      await io.in(myIdStr).socketsJoin(getChannelRoomName(channelId));
    }

    const followDoc = await Follow.findOne({ channel: channelId, user: req.user._id }).lean();
    const sanitized = sanitizeChannelForViewer(createdChannel, req.user._id, {
      followDoc,
    });
    await hydrateChannelMedia(sanitized);

    res.status(201).json({
      success: true,
      channel: sanitized,
    });
  })
);

// @route   GET /api/channels/invite/:token
// @desc    Previews a channel invite link (protected, enforces block checks)
router.get(
  '/invite/:token',
  asyncHandler(async (req, res) => {
    const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
    if (!isValidInviteToken(rawToken)) {
      throw createHttpError(
        400,
        'This invite link looks invalid.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const channel = await Channel.findOne({ inviteToken: rawToken }).lean();
    if (!channel) {
      throw createHttpError(
        404,
        'This invite link is invalid or has expired.',
        ERROR_CODES.NOT_FOUND
      );
    }

    await assertNotBlockedFromChannel(channel, req.user._id);
    const followDoc = await Follow.findOne({
      channel: channel._id,
      user: req.user._id,
    }).lean();

    const preview = sanitizeChannelForViewer(channel, req.user._id, { followDoc });
    await hydrateChannelMedia(preview);

    res.status(200).json({
      success: true,
      invite: preview,
    });
  })
);

// @route   POST /api/channels/invite/:token/join
// @desc    Joins a private (or public) channel using an unguessable invite token
router.post(
  '/invite/:token/join',
  asyncHandler(async (req, res) => {
    const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
    if (!isValidInviteToken(rawToken)) {
      throw createHttpError(
        400,
        'This invite link looks invalid.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const channel = await Channel.findOne({ inviteToken: rawToken });
    if (!channel) {
      throw createHttpError(
        404,
        'This invite link is invalid or has expired.',
        ERROR_CODES.NOT_FOUND
      );
    }

    await assertNotBlockedFromChannel(channel, req.user._id);

    const myId = req.user._id;
    const myIdStr = myId.toString();
    const existingFollow = await Follow.findOne({
      channel: channel._id,
      user: myId,
    }).lean();

    let followDoc = existingFollow;
    let alreadyFollowing = Boolean(existingFollow);

    if (!existingFollow) {
      try {
        followDoc = await Follow.create({
          channel: channel._id,
          user: myId,
          mutedAt: null,
          lastReadAt: new Date(),
        });
        await Channel.updateOne(
          { _id: channel._id },
          { $inc: { followersCount: 1 } }
        );
        channel.followersCount = (channel.followersCount || 0) + 1;
      } catch (err) {
        if (err?.code === 11000) {
          followDoc = await Follow.findOne({ channel: channel._id, user: myId }).lean();
          alreadyFollowing = true;
        } else {
          throw err;
        }
      }
    }

    const io = req.app.get('io');
    if (io) {
      await io.in(myIdStr).socketsJoin(getChannelRoomName(channel._id));
    }

    const sanitized = sanitizeChannelForViewer(channel, myId, { followDoc });
    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      alreadyFollowing,
      channel: sanitized,
    });
  })
);

// @route   GET /api/channels/:id
// @desc    Gets channel details & viewer role (enforces block and private membership)
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    const ctx = await assertCanReadChannel(channel, req.user._id);

    const sanitized = sanitizeChannelForViewer(channel, req.user._id, {
      followDoc: ctx.follow,
    });

    if (ctx.isAdminOrOwner) {
      const authorityIds = [channel.owner, ...(channel.admins || [])];
      const authorityUsers = await User.find({ _id: { $in: authorityIds } })
        .select(USER_POPULATE_FIELDS)
        .lean();
      const userMap = new Map(authorityUsers.map((u) => [u._id.toString(), u]));
      const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
      const myIdStr = req.user._id.toString();

      sanitized.admins = (channel.admins || [])
        .map((aid) => {
          const u = userMap.get(aid.toString());
          if (!u) return null;
          return formatUserForViewer(u, {
            isSelf: u._id.toString() === myIdStr,
            isContact: true,
            isBlocked: false,
            viewerPrivacy,
          });
        })
        .filter(Boolean);
    }

    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      channel: sanitized,
    });
  })
);

// @route   PATCH /api/channels/:id
// @desc    Edits channel name, description, visibility, slug, or photo (owner/admin only)
router.patch(
  '/:id',
  asyncHandler(async (req, res, next) => {
    const { channel } = await assertChannelAdmin(req.params.id, req.user._id);
    req.targetChannel = channel;
    next();
  }),
  optionalChannelPhotoMiddleware,
  asyncHandler(async (req, res) => {
    const channel = req.targetChannel;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updates = {};
    let oldKeyToDelete = '';

    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        throw createHttpError(400, 'Please enter a valid channel name.', ERROR_CODES.VALIDATION_ERROR);
      }
      const nextName = stripControlChars(body.name).trim();
      if (!nextName || nextName.length > Channel.MAX_CHANNEL_NAME_LENGTH) {
        throw createHttpError(
          400,
          `Channel name must be between 1 and ${Channel.MAX_CHANNEL_NAME_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      updates.name = nextName;
    }

    if (body.description !== undefined) {
      if (typeof body.description !== 'string') {
        throw createHttpError(400, 'Please enter a valid description.', ERROR_CODES.VALIDATION_ERROR);
      }
      const nextDesc = stripControlChars(body.description).trim();
      if (nextDesc.length > Channel.MAX_CHANNEL_DESCRIPTION_LENGTH) {
        throw createHttpError(
          400,
          `Description can be up to ${Channel.MAX_CHANNEL_DESCRIPTION_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      updates.description = nextDesc;
    }

    if (body.visibility !== undefined) {
      const nextVis =
        typeof body.visibility === 'string' ? body.visibility.trim().toLowerCase() : '';
      if (!Channel.CHANNEL_VISIBILITY_MODES.includes(nextVis)) {
        throw createHttpError(
          400,
          'Channel visibility must be public or private.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      updates.visibility = nextVis;
    }

    if (body.slug !== undefined) {
      const nextSlug = normalizeSlugInput(body.slug);
      if (nextSlug.length < 3 || !Channel.SLUG_REGEX.test(nextSlug)) {
        throw createHttpError(
          400,
          'Channel link name must be 3–40 lowercase letters, numbers, or hyphens.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      if (nextSlug !== channel.slug) {
        const taken = await Channel.exists({ slug: nextSlug, _id: { $ne: channel._id } });
        if (taken) {
          throw createHttpError(409, 'That channel link name is already taken.', ERROR_CODES.CONFLICT);
        }
        updates.slug = nextSlug;
      }
    }

    const uploadedFile = getUploadedPhotoFile(req);
    const shouldRemovePhoto =
      body.removePhoto === true || body.removePhoto === 'true';

    if (uploadedFile) {
      const validated = validateChannelPhotoFile(uploadedFile);
      const nextPhotoKey = buildChannelPhotoObjectKey(channel._id, validated.ext);
      await uploadBufferToS3({
        key: nextPhotoKey,
        buffer: validated.buffer,
        contentType: validated.mimeType,
      });
      oldKeyToDelete = channel.photoKey || '';
      updates.photoKey = nextPhotoKey;
      updates.photo = '';
    } else if (shouldRemovePhoto && (channel.photoKey || channel.photo)) {
      oldKeyToDelete = channel.photoKey || '';
      updates.photoKey = '';
      updates.photo = '';
    }

    if (Object.keys(updates).length === 0) {
      throw createHttpError(400, 'No changes to save.', ERROR_CODES.VALIDATION_ERROR);
    }

    const updatedChannel = await Channel.findByIdAndUpdate(
      channel._id,
      { $set: updates },
      { new: true, runValidators: true }
    ).lean();

    if (oldKeyToDelete) {
      await deleteS3KeysWithRetryQueue([oldKeyToDelete], channel._id);
    }

    const followDoc = await Follow.findOne({
      channel: channel._id,
      user: req.user._id,
    }).lean();

    const sanitizedForSender = sanitizeChannelForViewer(updatedChannel, req.user._id, {
      followDoc,
    });
    await hydrateChannelMedia(sanitizedForSender);

    const io = req.app.get('io');
    if (io) {
      const roomPayload = sanitizeChannelForViewer(updatedChannel, null);
      await hydrateChannelMedia(roomPayload);
      io.to(getChannelRoomName(channel._id)).emit('channel:updated', {
        channel: roomPayload,
      });
    }

    res.status(200).json({
      success: true,
      channel: sanitizedForSender,
    });
  })
);

// @route   DELETE /api/channels/:id
// @desc    Permanently deletes a channel, all its posts, follows, and S3 files (owner only)
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelOwner(req.params.id, req.user._id);
    const io = req.app.get('io');
    const result = await permanentlyDeleteChannelResources({
      channel,
      io,
      deletedByUser: req.user,
    });

    res.status(200).json({
      success: true,
      ...result,
      message: 'Channel deleted.',
    });
  })
);

// @route   POST /api/channels/:id/follow
// @desc    Follows a public channel (blocks rejected, private channels rejected without invite token)
router.post(
  '/:id/follow',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    await assertNotBlockedFromChannel(channel, req.user._id);

    const role = getChannelRole(channel, req.user._id);
    if (channel.visibility === 'private' && role === 'none') {
      throw createHttpError(
        403,
        'This channel is private. Please follow using an invite link.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const myId = req.user._id;
    const myIdStr = myId.toString();
    let followDoc = await Follow.findOne({ channel: channel._id, user: myId }).lean();
    let newlyFollowed = false;

    if (!followDoc) {
      try {
        followDoc = await Follow.create({
          channel: channel._id,
          user: myId,
          mutedAt: null,
          lastReadAt: new Date(),
        });
        newlyFollowed = true;
      } catch (err) {
        if (err?.code === 11000) {
          followDoc = await Follow.findOne({ channel: channel._id, user: myId }).lean();
        } else {
          throw err;
        }
      }
    }

    let updatedChannel = channel.toObject();
    if (newlyFollowed) {
      updatedChannel = await Channel.findByIdAndUpdate(
        channel._id,
        { $inc: { followersCount: 1 } },
        { new: true }
      ).lean();
    }

    const io = req.app.get('io');
    if (io) {
      await io.in(myIdStr).socketsJoin(getChannelRoomName(channel._id));
    }

    const sanitized = sanitizeChannelForViewer(updatedChannel, myId, { followDoc });
    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      isFollowing: true,
      channel: sanitized,
    });
  })
);

// @route   DELETE /api/channels/:id/follow  AND  POST /api/channels/:id/unfollow
// @desc    Unfollows a channel and immediately removes user sockets from the channel room
const handleUnfollowChannel = asyncHandler(async (req, res) => {
  const channel = await resolveChannelByIdOrSlug(req.params.id);
  const myId = req.user._id;
  const myIdStr = myId.toString();

  if (getChannelRole(channel, myId) === 'owner') {
    throw createHttpError(
      400,
      'As the channel owner, delete the channel instead of unfollowing it.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const deletedFollow = await Follow.findOneAndDelete({
    channel: channel._id,
    user: myId,
  });

  if (deletedFollow) {
    await Channel.updateOne(
      { _id: channel._id },
      {
        $pull: { admins: myId },
        $inc: { followersCount: -1 },
      }
    );
    await Channel.updateOne(
      { _id: channel._id, followersCount: { $lt: 1 } },
      { $set: { followersCount: 1 } }
    );
  } else {
    // Also clean stray admin flag if user wasn't following
    await Channel.updateOne({ _id: channel._id }, { $pull: { admins: myId } });
  }

  const io = req.app.get('io');
  if (io) {
    await io.in(myIdStr).socketsLeave(getChannelRoomName(channel._id));
  }

  res.status(200).json({
    success: true,
    channelId: channel._id.toString(),
    isFollowing: false,
  });
});

router.delete('/:id/follow', handleUnfollowChannel);
router.post('/:id/unfollow', handleUnfollowChannel);

// @route   PATCH /api/channels/:id/mute
// @desc    Mutes or unmutes a followed channel
router.patch(
  '/:id/mute',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    await assertNotBlockedFromChannel(channel, req.user._id);

    const follow = await Follow.findOne({ channel: channel._id, user: req.user._id });
    if (!follow) {
      throw createHttpError(
        403,
        'Follow this channel to change its notification settings.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const nextMuted =
      typeof req.body?.muted === 'boolean' ? req.body.muted : !Boolean(follow.mutedAt);
    follow.mutedAt = nextMuted ? new Date() : null;
    await follow.save();

    res.status(200).json({
      success: true,
      channelId: channel._id.toString(),
      isMuted: Boolean(follow.mutedAt),
      mutedAt: follow.mutedAt,
    });
  })
);

// @route   GET /api/channels/:id/followers?page=1&limit=50
// @desc    Lists followers of a channel (visible to owner and admins only)
router.get(
  '/:id/followers',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelAdmin(req.params.id, req.user._id);
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const skip = (page - 1) * limit;

    const [blockedIds, contactSet] = await Promise.all([
      getBlockedUserIdsFor(req.user._id),
      getAcceptedContactIdSet(req.user._id),
    ]);
    const blockedObjIds = blockedIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    const query = {
      channel: channel._id,
      ...(blockedObjIds.length > 0 ? { user: { $nin: blockedObjIds } } : {}),
    };

    const [followRows, total] = await Promise.all([
      Follow.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user', USER_POPULATE_FIELDS)
        .lean(),
      Follow.countDocuments(query),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const myIdStr = req.user._id.toString();

    const usersToHydrate = [];
    const followers = followRows
      .map((row) => {
        if (!row.user?._id) return null;
        const uid = row.user._id.toString();
        const role = getChannelRole(channel, uid);
        const formattedUser = formatUserForViewer(row.user, {
          isSelf: uid === myIdStr,
          isContact: contactSet.has(uid),
          isBlocked: false,
          viewerPrivacy,
        });
        usersToHydrate.push(formattedUser);
        return {
          user: formattedUser,
          role: role === 'none' ? 'follower' : role,
          followedAt: row.createdAt,
        };
      })
      .filter(Boolean);

    await hydrateAvatarUrls(usersToHydrate);

    res.status(200).json({
      success: true,
      followers,
      total,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + followers.length < total,
      },
    });
  })
);

// @route   POST /api/channels/:id/admins
// @desc    Promotes a user to channel admin (owner only)
router.post(
  '/:id/admins',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelOwner(req.params.id, req.user._id);
    const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    assertValidObjectId(targetUserId, 'user ID');

    if (targetUserId === channel.owner.toString()) {
      throw createHttpError(
        400,
        'The channel owner already has full admin access.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const targetExists = await User.exists({ _id: targetUserId });
    if (!targetExists) {
      throw createHttpError(404, 'This person could not be found.', ERROR_CODES.USER_NOT_FOUND);
    }

    const block = await getBlockBetween(channel.owner, targetUserId);
    if (block) {
      throw createHttpError(
        403,
        'Cannot add a blocked user as a channel admin.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const alreadyAdmin = (channel.admins || []).some(
      (a) => a.toString() === targetUserId
    );
    if (!alreadyAdmin) {
      channel.admins.push(targetUserId);
      await channel.save();
    }

    // Ensure promoted admin follows and joins the channel socket room cleanly
    const existingFollow = await Follow.findOne({
      channel: channel._id,
      user: targetUserId,
    }).lean();
    if (!existingFollow) {
      try {
        await Follow.create({
          channel: channel._id,
          user: targetUserId,
          mutedAt: null,
          lastReadAt: new Date(),
        });
        await Channel.updateOne(
          { _id: channel._id },
          { $inc: { followersCount: 1 } }
        );
      } catch (err) {
        if (err?.code !== 11000) throw err;
      }
    }

    const io = req.app.get('io');
    if (io) {
      await io.in(targetUserId).socketsJoin(getChannelRoomName(channel._id));
      io.to(targetUserId).emit('channel:role:updated', {
        channelId: channel._id.toString(),
        role: 'admin',
      });
    }

    const refreshed = await Channel.findById(channel._id).lean();
    const followDoc = await Follow.findOne({ channel: channel._id, user: req.user._id }).lean();
    const sanitized = sanitizeChannelForViewer(refreshed, req.user._id, { followDoc });
    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      channel: sanitized,
    });
  })
);

// @route   DELETE /api/channels/:id/admins/:userId
// @desc    Demotes an admin back to regular follower (owner only)
router.delete(
  '/:id/admins/:userId',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelOwner(req.params.id, req.user._id);
    const targetUserId = req.params.userId;
    assertValidObjectId(targetUserId, 'user ID');

    if (targetUserId === channel.owner.toString()) {
      throw createHttpError(
        400,
        'The channel owner cannot be removed as admin.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const updated = await Channel.findByIdAndUpdate(
      channel._id,
      { $pull: { admins: targetUserId } },
      { new: true }
    ).lean();

    const io = req.app.get('io');
    if (io) {
      io.to(targetUserId).emit('channel:role:updated', {
        channelId: channel._id.toString(),
        role: 'follower',
      });
    }

    const followDoc = await Follow.findOne({ channel: channel._id, user: req.user._id }).lean();
    const sanitized = sanitizeChannelForViewer(updated, req.user._id, { followDoc });
    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      channel: sanitized,
    });
  })
);

// @route   POST /api/channels/:id/invite/reset
// @desc    Generates a new invite token for a channel (owner/admin only)
router.post(
  '/:id/invite/reset',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelAdmin(req.params.id, req.user._id);
    const nextToken = generateInviteToken();

    const updated = await Channel.findByIdAndUpdate(
      channel._id,
      { $set: { inviteToken: nextToken } },
      { new: true }
    ).lean();

    const followDoc = await Follow.findOne({ channel: channel._id, user: req.user._id }).lean();
    const sanitized = sanitizeChannelForViewer(updated, req.user._id, { followDoc });
    await hydrateChannelMedia(sanitized);

    res.status(200).json({
      success: true,
      inviteToken: nextToken,
      channel: sanitized,
    });
  })
);

// @route   POST /api/channels/:id/posts
// @desc    Creates a new channel post (owner and admins ONLY) and emits "channel:post:new"
router.post(
  '/:id/posts',
  asyncHandler(async (req, res, next) => {
    // Enforce role BEFORE buffering any multipart file into memory
    const { channel } = await assertChannelAdmin(req.params.id, req.user._id);
    req.targetChannel = channel;
    next();
  }),
  optionalChannelPostMiddleware,
  asyncHandler(async (req, res) => {
    const channel = req.targetChannel;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uploadedFile = getUploadedPostFile(req);
    const requestedType =
      typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';

    if (requestedType && !ChannelPost.CHANNEL_POST_TYPES.includes(requestedType)) {
      throw createHttpError(
        400,
        'Channel posts can be text, image, video, file, or poll.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    let postType = requestedType;
    let contentText =
      typeof body.content === 'string'
        ? stripControlChars(body.content).trim()
        : typeof body.text === 'string'
        ? stripControlChars(body.text).trim()
        : '';
    let pollData;
    let mediaSpec = null;

    if (!uploadedFile) {
      if (postType === 'poll') {
        const rawQuestion =
          typeof body.question === 'string'
            ? stripControlChars(body.question).trim()
            : contentText;
        let rawOptions = body.options;
        if (typeof rawOptions === 'string') {
          try {
            rawOptions = JSON.parse(rawOptions);
          } catch {
            rawOptions = [];
          }
        }
        const cleanedOptions = Array.isArray(rawOptions)
          ? rawOptions
              .map((o) => stripControlChars(typeof o === 'string' ? o : o?.text || '').trim())
              .filter(Boolean)
              .slice(0, ChannelPost.MAX_POLL_OPTIONS)
          : [];
        if (!rawQuestion || rawQuestion.length > 300) {
          throw createHttpError(
            400,
            'Please write a poll question up to 300 characters.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }
        if (cleanedOptions.length < 2) {
          throw createHttpError(
            400,
            'Please provide at least 2 poll options.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }
        contentText = rawQuestion;
        pollData = {
          question: rawQuestion,
          options: cleanedOptions.map((optText) => ({
            id: crypto.randomBytes(4).toString('hex'),
            text: optText.slice(0, 120),
            voters: [],
          })),
        };
      } else {
        if (postType && postType !== 'text') {
          throw createHttpError(
            400,
            'Please attach a file for this post.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }
        postType = 'text';
        if (!contentText || contentText.length > ChannelPost.MAX_POST_CONTENT_LENGTH) {
          throw createHttpError(
            400,
            `Please write a post up to ${ChannelPost.MAX_POST_CONTENT_LENGTH} characters.`,
            ERROR_CODES.VALIDATION_ERROR
          );
        }
      }
    } else {
      if (postType === 'text' || postType === 'poll') {
        throw createHttpError(
          400,
          'Text and poll posts cannot include a file upload.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      if (!isS3Configured()) {
        throw createHttpError(
          500,
          'Media upload is temporarily unavailable. Please try again later.',
          ERROR_CODES.UPLOAD_FAILED
        );
      }

      const validated = validateUploadedFile(uploadedFile);
      const mappedType =
        validated.category === 'image'
          ? 'image'
          : validated.category === 'video'
          ? 'video'
          : 'file';

      if (postType && postType !== mappedType) {
        throw createHttpError(
          400,
          'The chosen file does not match the post type.',
          ERROR_CODES.FILE_TYPE_NOT_ALLOWED
        );
      }
      postType = mappedType;

      if (contentText.length > 1000) {
        throw createHttpError(
          400,
          'Captions can be up to 1000 characters.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      mediaSpec = {
        ext: validated.ext,
        mimeType: validated.mimeType,
        size: validated.size,
        name: validated.sanitizedName,
        buffer: uploadedFile.buffer,
      };
    }

    let uploadedKey = '';
    if (mediaSpec) {
      uploadedKey = buildChannelPostObjectKey(channel._id, mediaSpec.ext);
      await uploadBufferToS3({
        key: uploadedKey,
        buffer: mediaSpec.buffer,
        contentType: mediaSpec.mimeType,
      });
    }

    let createdPost;
    try {
      createdPost = await ChannelPost.create({
        channel: channel._id,
        type: postType,
        content: contentText,
        mediaKey: uploadedKey,
        mediaName: mediaSpec?.name || '',
        mediaSize: mediaSpec?.size || 0,
        mediaMimeType: mediaSpec?.mimeType || '',
        ...(pollData ? { poll: pollData } : {}),
        createdBy: req.user._id,
        reactions: [],
        viewsCount: 1,
        viewedBy: [req.user._id],
      });
    } catch (err) {
      if (uploadedKey) {
        await deleteS3KeysWithRetryQueue([uploadedKey], channel._id);
      }
      throw err;
    }

    await Follow.updateOne(
      { channel: channel._id, user: req.user._id },
      { $set: { lastReadAt: new Date() } }
    ).catch(() => {});

    const urlMap = uploadedKey ? await presignChannelPostKeys([createdPost]) : new Map();
    const presignedUrl = uploadedKey ? urlMap.get(uploadedKey) || '' : '';

    const posterPost = formatChannelPostForViewer(createdPost, req.user._id, {
      presignedUrl,
      canDelete: true,
    });

    const io = req.app.get('io');
    if (io) {
      const broadcastPost = formatChannelPostForViewer(createdPost, null, {
        presignedUrl,
        canDelete: false,
      });
      io.to(getChannelRoomName(channel._id)).emit('channel:post:new', {
        channelId: channel._id.toString(),
        post: broadcastPost,
      });
    }

    res.status(201).json({
      success: true,
      post: posterPost,
    });
  })
);

// @route   GET /api/channels/:id/posts?page=1&limit=20
// @desc    Returns paginated posts (page 1 = newest posts returned chronologically) & records reads/views
router.get(
  '/:id/posts',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    const ctx = await assertCanReadChannel(channel, req.user._id);

    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const filter = { channel: channel._id };
    const [total, postsDesc] = await Promise.all([
      ChannelPost.countDocuments(filter),
      ChannelPost.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const myIdStr = req.user._id.toString();
    const unseenPostIds = postsDesc
      .filter(
        (p) =>
          !Array.isArray(p.viewedBy) ||
          !p.viewedBy.some((uid) => uid.toString() === myIdStr)
      )
      .map((p) => p._id);

    if (unseenPostIds.length > 0) {
      await ChannelPost.updateMany(
        { _id: { $in: unseenPostIds }, viewedBy: { $ne: req.user._id } },
        {
          $addToSet: { viewedBy: req.user._id },
          $inc: { viewsCount: 1 },
        }
      );
    }

    if (page === 1 && ctx.isFollowing) {
      await Follow.updateOne(
        { channel: channel._id, user: req.user._id },
        { $set: { lastReadAt: new Date() } }
      ).catch(() => {});
    }

    const unseenIdSet = new Set(unseenPostIds.map((pid) => pid.toString()));
    const urlMap = await presignChannelPostKeys(postsDesc);
    const posts = postsDesc
      .slice()
      .reverse()
      .map((post) => {
        const bumpedCount = unseenIdSet.has(post._id.toString())
          ? (post.viewsCount || 0) + 1
          : post.viewsCount || 0;
        return formatChannelPostForViewer(
          { ...post, viewsCount: bumpedCount },
          req.user._id,
          {
            presignedUrl: post.mediaKey ? urlMap.get(post.mediaKey) || '' : '',
            canDelete: ctx.isAdminOrOwner,
          }
        );
      });

    res.status(200).json({
      success: true,
      posts,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + postsDesc.length < total,
      },
    });
  })
);

// @route   DELETE /api/channels/:id/posts/:postId
// @desc    Deletes a channel post and its S3 object permanently (owner/admin only)
router.delete(
  '/:id/posts/:postId',
  asyncHandler(async (req, res) => {
    const { channel } = await assertChannelAdmin(req.params.id, req.user._id);
    const { postId } = req.params;
    assertValidObjectId(postId, 'post ID');

    const post = await ChannelPost.findOneAndDelete({
      _id: postId,
      channel: channel._id,
    }).lean();

    if (!post) {
      throw createHttpError(404, 'Post not found.', ERROR_CODES.NOT_FOUND);
    }

    if (post.mediaKey) {
      await deleteS3KeysWithRetryQueue([post.mediaKey], channel._id);
    }

    const io = req.app.get('io');
    if (io) {
      io.to(getChannelRoomName(channel._id)).emit('channel:post:deleted', {
        channelId: channel._id.toString(),
        postId,
      });
    }

    res.status(200).json({
      success: true,
      channelId: channel._id.toString(),
      postId,
      message: 'Post deleted.',
    });
  })
);

// @route   POST /api/channels/:id/posts/:postId/react
// @desc    Toggles an emoji reaction on a channel post (followers, admins, owner ONLY)
router.post(
  '/:id/posts/:postId/react',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    await assertCanReactOrVote(channel, req.user._id);

    const { postId } = req.params;
    assertValidObjectId(postId, 'post ID');
    const emoji = validateReactionEmoji(req.body?.emoji);

    const post = await ChannelPost.findOne({ _id: postId, channel: channel._id });
    if (!post) {
      throw createHttpError(404, 'Post not found.', ERROR_CODES.NOT_FOUND);
    }

    const myId = req.user._id;
    const myIdStr = myId.toString();
    const idx = (post.reactions || []).findIndex((r) => r.emoji === emoji);
    let action = 'added';

    if (idx === -1) {
      post.reactions.push({
        emoji,
        count: 1,
        users: [myId],
      });
    } else {
      const bucket = post.reactions[idx];
      const existingUserIdx = (bucket.users || []).findIndex(
        (uid) => uid.toString() === myIdStr
      );
      if (existingUserIdx >= 0) {
        action = 'removed';
        bucket.users.splice(existingUserIdx, 1);
        bucket.count = bucket.users.length;
        if (bucket.count === 0) {
          post.reactions.splice(idx, 1);
        }
      } else {
        bucket.users.push(myId);
        bucket.count = bucket.users.length;
      }
    }

    await post.save();

    const viewerReactions = sanitizeReactionsForViewer(post.reactions, myIdStr);

    const io = req.app.get('io');
    if (io) {
      io.to(getChannelRoomName(channel._id)).emit('channel:reaction', {
        channelId: channel._id.toString(),
        postId,
        reactions: sanitizeReactionsForViewer(post.reactions, null),
        actorId: myIdStr,
        emoji,
        action,
      });
    }

    res.status(200).json({
      success: true,
      channelId: channel._id.toString(),
      postId,
      emoji,
      action,
      reactions: viewerReactions,
    });
  })
);

// @route   POST /api/channels/:id/posts/:postId/vote
// @desc    Votes on an optional poll inside a channel post (followers, admins, owner ONLY)
router.post(
  '/:id/posts/:postId/vote',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByIdOrSlug(req.params.id);
    await assertCanReactOrVote(channel, req.user._id);

    const { postId } = req.params;
    assertValidObjectId(postId, 'post ID');
    const optionId = typeof req.body?.optionId === 'string' ? req.body.optionId.trim() : '';
    if (!optionId) {
      throw createHttpError(400, 'Please pick a poll option.', ERROR_CODES.VALIDATION_ERROR);
    }

    const post = await ChannelPost.findOne({ _id: postId, channel: channel._id });
    if (!post || post.type !== 'poll' || !post.poll) {
      throw createHttpError(404, 'Poll not found.', ERROR_CODES.NOT_FOUND);
    }

    const targetOpt = (post.poll.options || []).find((o) => o.id === optionId);
    if (!targetOpt) {
      throw createHttpError(400, 'Please pick a valid poll option.', ERROR_CODES.VALIDATION_ERROR);
    }

    const myId = req.user._id;
    const myIdStr = myId.toString();

    post.poll.options.forEach((opt) => {
      opt.voters = (opt.voters || []).filter((uid) => uid.toString() !== myIdStr);
    });
    targetOpt.voters.push(myId);

    await post.save();

    const viewerFormatted = formatChannelPostForViewer(post, myIdStr);
    const io = req.app.get('io');
    if (io) {
      const roomFormatted = formatChannelPostForViewer(post, null);
      io.to(getChannelRoomName(channel._id)).emit('channel:poll:updated', {
        channelId: channel._id.toString(),
        postId,
        poll: roomFormatted.poll,
      });
    }

    res.status(200).json({
      success: true,
      channelId: channel._id.toString(),
      postId,
      poll: viewerFormatted.poll,
    });
  })
);

module.exports = router;
