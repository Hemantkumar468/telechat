const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Status = require('../models/Status');
const MediaCleanupJob = require('../models/MediaCleanupJob');
const Message = require('../models/Message');
const User = require('../models/User');
const {
  isS3Configured,
  buildStatusObjectKey,
  uploadBufferToS3,
  deleteObjectFromS3,
} = require('../config/s3');
const {
  MAX_STATUS_IMAGE_BYTES,
  MAX_STATUS_VIDEO_BYTES,
  validateUploadedFile,
  validateStatusVideoDuration,
} = require('../utils/mediaValidation');
const {
  MAX_STATUS_TEXT_LENGTH,
  MAX_STATUS_CAPTION_LENGTH,
  USER_STATUS_POPULATE_FIELDS,
  stripUnsafeControlChars,
  normalizeBackgroundColor,
  resolveStatusPrivacyForCreate,
  assertCanViewStatus,
  presignStatusMediaKeys,
  formatStatusForViewer,
  emitStatusNewEvents,
  emitStatusDeletedEvents,
} = require('../utils/statusHelpers');
const { assertCanChat, getBlockedUserIdsFor } = require('../utils/relationship');
const { formatMessageForViewer } = require('../utils/messageHelpers');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('../utils/privacy');
const { hydrateAvatarUrls } = require('../utils/s3Media');
const { isUserOnline } = require('../socket/socketHandler');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

const router = express.Router();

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

// Multer memory storage capped at 50 MB (video ceiling; images capped to 10 MB after type check)
const parseStatusMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_STATUS_VIDEO_BYTES,
    files: 1,
  },
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'media', maxCount: 1 },
]);

const optionalStatusUploadMiddleware = (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return parseStatusMediaUpload(req, res, next);
  }
  return next();
};

const getUploadedStatusFile = (req) =>
  req.files?.file?.[0] || req.files?.media?.[0] || req.file || null;

// @route   POST /api/status
// @desc    Creates a 24-hour text, image (<=10MB), or video (<=30s, <=50MB) status
router.post(
  '/',
  optionalStatusUploadMiddleware,
  asyncHandler(async (req, res) => {
    const uploadedFile = getUploadedStatusFile(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestedType =
      typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';

    if (
      requestedType &&
      !['text', 'image', 'video'].includes(requestedType)
    ) {
      throw createHttpError(
        400,
        'Statuses can only be text, a photo, or a short video.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    let statusType = requestedType;
    let validatedText = '';
    let validatedBg = '#0f766e';
    let validatedCaption = '';
    let mediaSpec = null;

    if (!uploadedFile) {
      if (statusType === 'image' || statusType === 'video') {
        throw createHttpError(
          400,
          'Please attach a photo or video for your status.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      statusType = 'text';

      if (typeof body.text !== 'string') {
        throw createHttpError(
          400,
          'Please write something for your status.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      validatedText = stripUnsafeControlChars(body.text).trim();
      if (!validatedText) {
        throw createHttpError(
          400,
          'Please write something for your status.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      if (validatedText.length > MAX_STATUS_TEXT_LENGTH) {
        throw createHttpError(
          400,
          `Status text can be up to ${MAX_STATUS_TEXT_LENGTH} characters.`,
          ERROR_CODES.VALIDATION_ERROR
        );
      }

      validatedBg = normalizeBackgroundColor(body.backgroundColor);
    } else {
      if (statusType === 'text') {
        throw createHttpError(
          400,
          'Text statuses cannot include a photo or video.',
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

      const validatedFile = validateUploadedFile(uploadedFile);
      const { category, ext, mimeType, size } = validatedFile;

      if (category !== 'image' && category !== 'video') {
        throw createHttpError(
          400,
          'Statuses support JPG, PNG, or WEBP photos and MP4 or WEBM videos.',
          ERROR_CODES.FILE_TYPE_NOT_ALLOWED
        );
      }

      if (statusType && statusType !== category) {
        throw createHttpError(
          400,
          'The chosen file does not match the status type.',
          ERROR_CODES.FILE_TYPE_NOT_ALLOWED
        );
      }

      statusType = category;

      if (category === 'image' && size > MAX_STATUS_IMAGE_BYTES) {
        throw createHttpError(
          413,
          'Please pick a photo under 10 MB.',
          ERROR_CODES.FILE_TOO_LARGE
        );
      }

      let videoDuration = 0;
      if (category === 'video') {
        if (size > MAX_STATUS_VIDEO_BYTES) {
          throw createHttpError(
            413,
            'Please pick a video under 50 MB.',
            ERROR_CODES.FILE_TOO_LARGE
          );
        }
        videoDuration = validateStatusVideoDuration(
          uploadedFile.buffer,
          mimeType,
          body.duration
        );
      }

      if (body.caption !== undefined && body.caption !== null) {
        if (typeof body.caption !== 'string') {
          throw createHttpError(
            400,
            'Please check your caption and try again.',
            ERROR_CODES.VALIDATION_ERROR
          );
        }
        validatedCaption = stripUnsafeControlChars(body.caption).trim();
        if (validatedCaption.length > MAX_STATUS_CAPTION_LENGTH) {
          throw createHttpError(
            400,
            `Captions can be up to ${MAX_STATUS_CAPTION_LENGTH} characters.`,
            ERROR_CODES.VALIDATION_ERROR
          );
        }
      }

      mediaSpec = {
        ext,
        mimeType,
        size,
        duration: videoDuration,
        buffer: uploadedFile.buffer,
      };
    }

    const { privacy, selectedUsers, exceptUsers } =
      await resolveStatusPrivacyForCreate({
        ownerUser: req.user,
        rawPrivacy: body.privacy,
        rawSelectedUsers: body.selectedUsers,
        rawExceptUsers:
          body.exceptUsers !== undefined ? body.exceptUsers : body.exceptWho,
      });

    let uploadedMediaKey = '';
    if (mediaSpec) {
      uploadedMediaKey = buildStatusObjectKey(req.user._id, mediaSpec.ext);
      await uploadBufferToS3({
        key: uploadedMediaKey,
        buffer: mediaSpec.buffer,
        contentType: mediaSpec.mimeType,
      });
    }

    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + Status.STATUS_TTL_MS);

    let createdStatus;
    try {
      createdStatus = await Status.create({
        owner: req.user._id,
        type: statusType,
        text: validatedText,
        backgroundColor: validatedBg,
        mediaKey: uploadedMediaKey,
        mediaMimeType: mediaSpec?.mimeType || '',
        mediaSize: mediaSpec?.size || 0,
        mediaDuration: mediaSpec?.duration || 0,
        caption: validatedCaption,
        privacy,
        selectedUsers,
        exceptUsers,
        viewers: [],
        createdAt,
        expiresAt,
      });
    } catch (dbErr) {
      // Clean up S3 immediately (or schedule cleanup retry) so failed saves never leave orphaned files
      if (uploadedMediaKey) {
        try {
          await deleteObjectFromS3(uploadedMediaKey);
        } catch {
          await MediaCleanupJob.findOneAndUpdate(
            { key: uploadedMediaKey },
            {
              $set: {
                sourceType: 'status',
                expiresAt: new Date(),
                status: 'pending_delete',
              },
              $setOnInsert: { key: uploadedMediaKey, attempts: 0 },
            },
            { upsert: true }
          ).catch(() => {});
        }
      }
      throw dbErr;
    }

    if (uploadedMediaKey) {
      await MediaCleanupJob.findOneAndUpdate(
        { key: uploadedMediaKey },
        {
          $set: {
            sourceType: 'status',
            sourceId: createdStatus._id,
            expiresAt,
            status: 'scheduled',
          },
          $setOnInsert: { key: uploadedMediaKey, attempts: 0 },
        },
        { upsert: true }
      ).catch(() => {});
    }

    const urlMap = uploadedMediaKey
      ? await presignStatusMediaKeys([createdStatus])
      : new Map();
    const ownerFormatted = formatUserForViewer(req.user, { isSelf: true });
    await hydrateAvatarUrls(ownerFormatted);

    const responseStatus = formatStatusForViewer(createdStatus, req.user._id, {
      isOwner: true,
      ownerFormatted,
      presignedUrl: uploadedMediaKey ? urlMap.get(uploadedMediaKey) || '' : '',
    });

    const io = req.app.get('io');
    if (io) {
      emitStatusNewEvents(io, {
        ownerUserDoc: req.user,
        statusDoc: createdStatus,
        isUserOnline,
      }).catch((err) => {
        console.error('Status broadcast error:', err?.message || 'Unknown error');
      });
    }

    res.status(201).json({
      success: true,
      status: responseStatus,
    });
  })
);

// @route   GET /api/status/feed
// @desc    Returns active statuses from allowed accepted contacts, grouped by user, newest first (paginated)
router.get(
  '/feed',
  asyncHandler(async (req, res) => {
    const myId = req.user._id;
    const myIdStr = myId.toString();
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 30, 1), 100);
    const skip = (page - 1) * limit;
    const now = new Date();

    const [contactSet, blockedIds] = await Promise.all([
      getAcceptedContactIdSet(myId),
      getBlockedUserIdsFor(myId),
    ]);
    const blockedSet = new Set(blockedIds);

    const allowedContactObjectIds = Array.from(contactSet)
      .filter((uid) => uid !== myIdStr && !blockedSet.has(uid) && mongoose.Types.ObjectId.isValid(uid))
      .map((uid) => new mongoose.Types.ObjectId(uid));

    if (allowedContactObjectIds.length === 0) {
      return res.status(200).json({
        success: true,
        feed: [],
        pagination: {
          page,
          limit,
          total: 0,
          hasMore: false,
        },
      });
    }

    const baseMatch = {
      owner: { $in: allowedContactObjectIds },
      expiresAt: { $gt: now },
      $or: [
        { privacy: 'contacts' },
        { privacy: 'selected', selectedUsers: myId },
        { privacy: 'exceptWho', exceptUsers: { $ne: myId } },
      ],
    };

    const aggResult = await Status.aggregate([
      { $match: baseMatch },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $group: {
          _id: '$owner',
          latestAt: { $first: '$createdAt' },
        },
      },
      { $sort: { latestAt: -1, _id: -1 } },
      {
        $facet: {
          meta: [{ $count: 'total' }],
          owners: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ]);

    const total = aggResult?.[0]?.meta?.[0]?.total || 0;
    const pagedOwners = aggResult?.[0]?.owners || [];

    if (pagedOwners.length === 0) {
      return res.status(200).json({
        success: true,
        feed: [],
        pagination: {
          page,
          limit,
          total,
          hasMore: false,
        },
      });
    }

    const pagedOwnerIds = pagedOwners.map((entry) => entry._id);

    const [ownerDocs, statusDocs] = await Promise.all([
      User.find({ _id: { $in: pagedOwnerIds } })
        .select(USER_STATUS_POPULATE_FIELDS)
        .lean(),
      Status.find({
        ...baseMatch,
        owner: { $in: pagedOwnerIds },
      })
        .sort({ createdAt: 1, _id: 1 })
        .lean(),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const ownerMap = new Map();
    const formattedOwners = ownerDocs.map((ownerDoc) => {
      const formatted = formatUserForViewer(ownerDoc, {
        isContact: true,
        isBlocked: false,
        viewerPrivacy,
      });
      ownerMap.set(ownerDoc._id.toString(), formatted);
      return formatted;
    });

    const [mediaUrlMap] = await Promise.all([
      presignStatusMediaKeys(statusDocs),
      hydrateAvatarUrls(formattedOwners),
    ]);

    const statusesByOwner = new Map();
    for (const statusDoc of statusDocs) {
      const ownerIdStr = statusDoc.owner.toString();
      if (!ownerMap.has(ownerIdStr)) continue;
      if (!statusesByOwner.has(ownerIdStr)) {
        statusesByOwner.set(ownerIdStr, []);
      }
      statusesByOwner.get(ownerIdStr).push(
        formatStatusForViewer(statusDoc, myIdStr, {
          isOwner: false,
          presignedUrl: statusDoc.mediaKey ? mediaUrlMap.get(statusDoc.mediaKey) || '' : '',
        })
      );
    }

    const feed = pagedOwners
      .map((entry) => {
        const ownerIdStr = entry._id.toString();
        const owner = ownerMap.get(ownerIdStr);
        const statuses = statusesByOwner.get(ownerIdStr) || [];
        if (!owner || statuses.length === 0) return null;

        const unseenCount = statuses.filter((s) => !s.viewedByMe).length;
        return {
          owner,
          latestAt: entry.latestAt,
          totalCount: statuses.length,
          unseenCount,
          hasUnseen: unseenCount > 0,
          seenAll: unseenCount === 0,
          statuses,
        };
      })
      .filter(Boolean);

    res.status(200).json({
      success: true,
      feed,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + pagedOwners.length < total,
      },
    });
  })
);

// @route   GET /api/status/mine
// @desc    Returns the authenticated user's own active statuses (newest first, paginated)
router.get(
  '/mine',
  asyncHandler(async (req, res) => {
    const myId = req.user._id;
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const skip = (page - 1) * limit;
    const now = new Date();

    const query = {
      owner: myId,
      expiresAt: { $gt: now },
    };

    const [rawStatuses, total, blockedIds] = await Promise.all([
      Status.find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Status.countDocuments(query),
      getBlockedUserIdsFor(myId),
    ]);

    const blockedSet = new Set(blockedIds);
    const ownerFormatted = formatUserForViewer(req.user, { isSelf: true });

    const [mediaUrlMap] = await Promise.all([
      presignStatusMediaKeys(rawStatuses),
      hydrateAvatarUrls(ownerFormatted),
    ]);

    const statuses = rawStatuses.map((doc) =>
      formatStatusForViewer(doc, myId, {
        isOwner: true,
        presignedUrl: doc.mediaKey ? mediaUrlMap.get(doc.mediaKey) || '' : '',
        blockedSet,
      })
    );

    res.status(200).json({
      success: true,
      owner: ownerFormatted,
      statuses,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + statuses.length < total,
      },
    });
  })
);

// @route   GET /api/status/:id
// @desc    Returns one active status with fresh presigned media URL if viewer is allowed
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidObjectId(id, 'status ID');

    const { status, isOwner } = await assertCanViewStatus(id, req.user._id);
    const ownerDoc = isOwner
      ? req.user
      : await User.findById(status.owner).select(USER_STATUS_POPULATE_FIELDS).lean();

    if (!ownerDoc) {
      throw createHttpError(
        404,
        'This status is no longer available.',
        ERROR_CODES.NOT_FOUND
      );
    }

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const ownerFormatted = formatUserForViewer(
      ownerDoc,
      isOwner
        ? { isSelf: true }
        : { isContact: true, isBlocked: false, viewerPrivacy }
    );

    const blockedSet = isOwner
      ? new Set(await getBlockedUserIdsFor(req.user._id))
      : null;

    const [mediaUrlMap] = await Promise.all([
      presignStatusMediaKeys([status]),
      hydrateAvatarUrls(ownerFormatted),
    ]);

    const formatted = formatStatusForViewer(status, req.user._id, {
      isOwner,
      ownerFormatted,
      presignedUrl: status.mediaKey ? mediaUrlMap.get(status.mediaKey) || '' : '',
      blockedSet,
    });

    res.status(200).json({
      success: true,
      status: formatted,
    });
  })
);

// @route   POST /api/status/:id/view
// @desc    Records a single view per user on a status and notifies owner via "status:viewed"
router.post(
  '/:id/view',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id;
    const myIdStr = myId.toString();

    assertValidObjectId(id, 'status ID');

    const { status, isOwner } = await assertCanViewStatus(id, myId);
    const ownerIdStr = status.owner.toString();

    if (isOwner) {
      const blockedSet = new Set(await getBlockedUserIdsFor(myId));
      const viewersCount = (status.viewers || []).filter(
        (v) => !blockedSet.has(v.user.toString())
      ).length;

      return res.status(200).json({
        success: true,
        statusId: id,
        isOwner: true,
        alreadyViewed: false,
        viewersCount,
      });
    }

    const viewedAt = new Date();
    const updated = await Status.findOneAndUpdate(
      {
        _id: status._id,
        expiresAt: { $gt: viewedAt },
        'viewers.user': { $ne: myId },
      },
      {
        $push: {
          viewers: { user: myId, viewedAt },
        },
      },
      { new: true }
    ).lean();

    const io = req.app.get('io');

    if (updated && io) {
      const [ownerDoc, ownerBlockedIds] = await Promise.all([
        User.findById(ownerIdStr).select('settings').lean(),
        getBlockedUserIdsFor(ownerIdStr),
      ]);
      const ownerPrivacy = normalizeSettings(ownerDoc?.settings).privacy;
      const ownerBlockedSet = new Set(ownerBlockedIds);
      const viewersCount = (updated.viewers || []).filter(
        (v) => !ownerBlockedSet.has(v.user.toString())
      ).length;

      const viewerSummary = formatUserForViewer(req.user, {
        isContact: true,
        isBlocked: false,
        viewerPrivacy: ownerPrivacy,
      });
      await hydrateAvatarUrls(viewerSummary);

      // Notify status owner live so "Viewed by N" updates in real time
      io.to(ownerIdStr).emit('status:viewed', {
        statusId: id,
        ownerId: ownerIdStr,
        viewer: viewerSummary,
        viewedAt,
        viewersCount,
      });

      // Notify viewer's own open tabs so their unseen ring updates immediately
      io.to(myIdStr).emit('status:viewed', {
        statusId: id,
        ownerId: ownerIdStr,
        viewerId: myIdStr,
        viewedAt,
        selfViewed: true,
      });
    }

    const existingEntry = (status.viewers || []).find(
      (v) => v.user.toString() === myIdStr
    );

    res.status(200).json({
      success: true,
      statusId: id,
      isOwner: false,
      alreadyViewed: !updated,
      viewedAt: updated ? viewedAt : existingEntry?.viewedAt || viewedAt,
    });
  })
);

// @route   POST /api/status/:id/like
// @desc    Toggles a like on a contact's active status and notifies the owner via "status:liked"
router.post(
  '/:id/like',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id;
    const myIdStr = myId.toString();

    assertValidObjectId(id, 'status ID');

    const { status, isOwner } = await assertCanViewStatus(id, myId);
    if (isOwner) {
      throw createHttpError(
        400,
        'You cannot like your own status.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const ownerIdStr = status.owner.toString();
    const now = new Date();
    let liked = false;

    // Try removing an existing like first; if none existed, add one atomically
    let updated = await Status.findOneAndUpdate(
      {
        _id: status._id,
        expiresAt: { $gt: now },
        'likes.user': myId,
      },
      {
        $pull: {
          likes: { user: myId },
        },
      },
      { new: true }
    ).lean();

    if (!updated) {
      liked = true;
      updated = await Status.findOneAndUpdate(
        {
          _id: status._id,
          expiresAt: { $gt: now },
          'likes.user': { $ne: myId },
        },
        {
          $push: {
            likes: { user: myId, likedAt: now },
          },
        },
        { new: true }
      ).lean();

      // If missing after concurrent race or expiry, check expiry cleanly
      if (!updated) {
        const current = await Status.findById(status._id).lean();
        if (!current || new Date(current.expiresAt).getTime() <= Date.now()) {
          throw createHttpError(
            404,
            'This status is no longer available.',
            ERROR_CODES.NOT_FOUND
          );
        }
        updated = current;
      }
    }

    const io = req.app.get('io');
    if (io) {
      const [ownerDoc, ownerBlockedIds] = await Promise.all([
        User.findById(ownerIdStr).select('settings').lean(),
        getBlockedUserIdsFor(ownerIdStr),
      ]);
      const ownerPrivacy = normalizeSettings(ownerDoc?.settings).privacy;
      const ownerBlockedSet = new Set(ownerBlockedIds);
      const likesCount = (updated.likes || []).filter(
        (l) => !ownerBlockedSet.has(l.user.toString())
      ).length;

      const likerSummary = formatUserForViewer(req.user, {
        isContact: true,
        isBlocked: false,
        viewerPrivacy: ownerPrivacy,
      });
      await hydrateAvatarUrls(likerSummary);

      // Notify status owner live so like count & viewer badge update in real time
      io.to(ownerIdStr).emit('status:liked', {
        statusId: id,
        ownerId: ownerIdStr,
        liker: likerSummary,
        likerId: myIdStr,
        liked,
        likedAt: now,
        likesCount,
      });

      // Keep liker's own open tabs in sync
      io.to(myIdStr).emit('status:liked', {
        statusId: id,
        ownerId: ownerIdStr,
        likerId: myIdStr,
        liked,
        likedAt: now,
        selfLiked: true,
      });
    }

    res.status(200).json({
      success: true,
      statusId: id,
      liked,
      likedByMe: liked,
      likedAt: now,
    });
  })
);

// @route   GET /api/status/:id/viewers
// @desc    Returns paginated viewer list (including likes) for the status owner only
router.get(
  '/:id/viewers',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id;
    const myIdStr = myId.toString();

    assertValidObjectId(id, 'status ID');

    const status = await Status.findById(id).lean();
    if (!status || new Date(status.expiresAt).getTime() <= Date.now()) {
      throw createHttpError(
        404,
        'This status is no longer available.',
        ERROR_CODES.NOT_FOUND
      );
    }

    if (status.owner.toString() !== myIdStr) {
      throw createHttpError(
        403,
        'Only the person who posted this status can see who viewed it.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const skip = (page - 1) * limit;

    const [blockedIds, contactSet] = await Promise.all([
      getBlockedUserIdsFor(myId),
      getAcceptedContactIdSet(myId),
    ]);
    const blockedSet = new Set(blockedIds);

    const likesByUserId = new Map();
    (status.likes || []).forEach((entry) => {
      const uid = entry?.user?.toString();
      if (uid && uid !== myIdStr && !blockedSet.has(uid)) {
        likesByUserId.set(uid, entry.likedAt || null);
      }
    });
    const likesCount = likesByUserId.size;

    const viewerMap = new Map();
    (status.viewers || []).forEach((entry) => {
      const uid = entry?.user?.toString();
      if (uid && uid !== myIdStr && !blockedSet.has(uid)) {
        viewerMap.set(uid, entry);
      }
    });
    (status.likes || []).forEach((entry) => {
      const uid = entry?.user?.toString();
      if (uid && uid !== myIdStr && !blockedSet.has(uid) && !viewerMap.has(uid)) {
        viewerMap.set(uid, { user: entry.user, viewedAt: entry.likedAt || status.createdAt });
      }
    });

    const eligibleEntries = Array.from(viewerMap.values()).sort(
      (a, b) => new Date(b.viewedAt).getTime() - new Date(a.viewedAt).getTime()
    );

    const total = eligibleEntries.length;
    const pageSlice = eligibleEntries.slice(skip, skip + limit);

    if (pageSlice.length === 0) {
      return res.status(200).json({
        success: true,
        statusId: id,
        viewersCount: total,
        likesCount,
        viewers: [],
        pagination: {
          page,
          limit,
          total,
          hasMore: false,
        },
      });
    }

    const viewerIds = pageSlice.map((entry) => entry.user);
    const userDocs = await User.find({ _id: { $in: viewerIds } })
      .select(USER_STATUS_POPULATE_FIELDS)
      .lean();
    const userMap = new Map(userDocs.map((u) => [u._id.toString(), u]));
    const ownerPrivacy = normalizeSettings(req.user.settings).privacy;

    const formattedUsersToHydrate = [];
    const viewers = pageSlice
      .map((entry) => {
        const uid = entry.user.toString();
        const userDoc = userMap.get(uid);
        if (!userDoc) return null;

        const formattedUser = formatUserForViewer(userDoc, {
          isContact: contactSet.has(uid),
          isBlocked: false,
          viewerPrivacy: ownerPrivacy,
        });
        formattedUsersToHydrate.push(formattedUser);
        return {
          user: formattedUser,
          viewedAt: entry.viewedAt,
          liked: likesByUserId.has(uid),
          likedAt: likesByUserId.get(uid) || null,
        };
      })
      .filter(Boolean);

    await hydrateAvatarUrls(formattedUsersToHydrate);

    res.status(200).json({
      success: true,
      statusId: id,
      viewersCount: total,
      likesCount,
      viewers,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + pageSlice.length < total,
      },
    });
  })
);

// @route   DELETE /api/status/:id
// @desc    Deletes an owned status and permanently removes its S3 object
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id;
    const myIdStr = myId.toString();

    assertValidObjectId(id, 'status ID');

    const status = await Status.findById(id).lean();
    if (!status) {
      throw createHttpError(
        404,
        'This status could not be found.',
        ERROR_CODES.NOT_FOUND
      );
    }

    if (status.owner.toString() !== myIdStr) {
      throw createHttpError(
        403,
        'You can only delete your own statuses.',
        ERROR_CODES.NOT_ALLOWED
      );
    }

    await Status.deleteOne({ _id: id, owner: myId });

    if (status.mediaKey) {
      let deletedS3 = false;
      if (isS3Configured()) {
        try {
          await deleteObjectFromS3(status.mediaKey);
          deletedS3 = true;
        } catch (err) {
          console.error('Status S3 delete error:', err?.name || 'Error');
        }
      }

      if (deletedS3) {
        await MediaCleanupJob.deleteMany({ key: status.mediaKey }).catch(() => {});
      } else {
        await MediaCleanupJob.findOneAndUpdate(
          { key: status.mediaKey },
          {
            $set: {
              sourceType: 'status',
              sourceId: status._id,
              expiresAt: new Date(),
              status: 'pending_delete',
            },
            $setOnInsert: { key: status.mediaKey, attempts: 0 },
          },
          { upsert: true }
        ).catch(() => {});
      }
    }

    const io = req.app.get('io');
    if (io) {
      emitStatusDeletedEvents(io, {
        ownerId: myIdStr,
        statusDoc: status,
        isUserOnline,
      }).catch((err) => {
        console.error('Status delete broadcast error:', err?.message || 'Unknown error');
      });
    }

    res.status(200).json({
      success: true,
      statusId: id,
      message: 'Status deleted.',
    });
  })
);

// @route   POST /api/status/:id/reply
// @desc    Replies to an allowed contact's active status by sending a 1-to-1 chat message with a status preview
router.post(
  '/:id/reply',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const myId = req.user._id;
    const myIdStr = myId.toString();

    assertValidObjectId(id, 'status ID');

    const { status, isOwner } = await assertCanViewStatus(id, myId);
    if (isOwner) {
      throw createHttpError(
        400,
        'You cannot reply to your own status.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const rawText = req.body?.text;
    if (typeof rawText !== 'string') {
      throw createHttpError(
        400,
        'Please write a reply message.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    const replyText = stripUnsafeControlChars(rawText).trim();
    if (!replyText || replyText.length > 4000) {
      throw createHttpError(
        400,
        'Please write a reply message up to 4000 characters.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const ownerIdStr = status.owner.toString();
    await assertCanChat(myId, ownerIdStr);

    const ownerDoc = await User.findById(ownerIdStr).select('name').lean();
    if (!ownerDoc) {
      throw createHttpError(
        404,
        'This person could not be found.',
        ERROR_CODES.USER_NOT_FOUND
      );
    }

    const now = new Date();
    const savedMessage = await Message.create({
      sender: myId,
      receiver: status.owner,
      type: 'text',
      text: replyText,
      statusReply: {
        statusId: status._id,
        owner: status.owner,
        ownerName: ownerDoc.name || '',
        type: status.type,
        text: (status.text || '').slice(0, 200),
        caption: (status.caption || '').slice(0, 200),
        backgroundColor: status.backgroundColor || '',
        mediaKey: status.mediaKey || '',
        mediaMimeType: status.mediaMimeType || '',
      },
      deliveredTo: isUserOnline(ownerIdStr) ? [{ user: status.owner, at: now }] : [],
      seen: false,
    });

    const rawSaved = savedMessage.toObject();
    const [senderMessageData, receiverMessageData] = await Promise.all([
      formatMessageForViewer(rawSaved, myIdStr),
      formatMessageForViewer(rawSaved, ownerIdStr),
    ]);

    const io = req.app.get('io');
    if (io) {
      io.to(ownerIdStr).emit('message:receive', receiverMessageData);
      io.to(myIdStr).emit('message:receive', senderMessageData);
    }

    res.status(201).json({
      success: true,
      message: senderMessageData,
      targetUserId: ownerIdStr,
    });
  })
);

module.exports = router;
