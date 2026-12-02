const express = require('express');
const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const { getBlockedUserIdsFor } = require('../utils/relationship');
const { normalizeSettings } = require('../utils/privacy');
const {
  ACTOR_SELECT_FIELDS,
  countUnreadNotificationsForUser,
  formatNotificationsForViewer,
} = require('../utils/notificationHelpers');
const { AppError, ERROR_CODES } = require('../utils/AppError');

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const assertValidNotificationId = (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError(
      'This notification could not be found.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }
};

// @route   GET /api/notifications?page=1&limit=20
// @desc    Returns paginated request & call notifications for the authenticated user
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const myId = req.user._id;
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 50);
    const skip = (page - 1) * limit;

    const blockedIds = await getBlockedUserIdsFor(myId);
    const filter = {
      user: myId,
      ...(blockedIds.length > 0
        ? {
            actor: {
              $nin: blockedIds
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id)),
            },
          }
        : {}),
    };

    const [docs, total, unreadCount] = await Promise.all([
      Notification.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate('actor', ACTOR_SELECT_FIELDS)
        .lean(),
      Notification.countDocuments(filter),
      countUnreadNotificationsForUser(myId),
    ]);

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const notifications = await formatNotificationsForViewer(docs, myId, viewerPrivacy, {
      blockedSet: new Set(blockedIds),
    });

    res.status(200).json({
      success: true,
      notifications,
      unreadCount,
      pagination: {
        page,
        limit,
        total,
        hasMore: skip + docs.length < total,
      },
    });
  })
);

// @route   GET /api/notifications/unread-count
// @desc    Returns unread request & call notification count (respecting blocks)
router.get(
  '/unread-count',
  asyncHandler(async (req, res) => {
    const unreadCount = await countUnreadNotificationsForUser(req.user._id);
    res.status(200).json({
      success: true,
      unreadCount,
    });
  })
);

// @route   PATCH /api/notifications/read-all
// @desc    Marks all notifications for the current user as read
router.patch(
  '/read-all',
  asyncHandler(async (req, res) => {
    const result = await Notification.updateMany(
      { user: req.user._id, read: false },
      { $set: { read: true } }
    );

    const unreadCount = await countUnreadNotificationsForUser(req.user._id);
    const io = req.app.get('io');
    if (io) {
      io.to(req.user._id.toString()).emit('notification:read_all', { unreadCount });
    }

    res.status(200).json({
      success: true,
      unreadCount,
      modifiedCount: result.modifiedCount || 0,
    });
  })
);

// @route   PATCH /api/notifications/:id/read
// @desc    Marks a single notification owned by the user as read
router.patch(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidNotificationId(id);

    const updated = await Notification.findOneAndUpdate(
      { _id: id, user: req.user._id },
      { $set: { read: true } },
      { new: true }
    )
      .populate('actor', ACTOR_SELECT_FIELDS)
      .lean();

    if (!updated) {
      throw new AppError(
        'Notification not found.',
        404,
        ERROR_CODES.NOT_FOUND
      );
    }

    const viewerPrivacy = normalizeSettings(req.user.settings).privacy;
    const [formattedList, unreadCount] = await Promise.all([
      formatNotificationsForViewer([updated], req.user._id, viewerPrivacy),
      countUnreadNotificationsForUser(req.user._id),
    ]);

    res.status(200).json({
      success: true,
      notification: formattedList[0] || null,
      unreadCount,
    });
  })
);

// @route   DELETE /api/notifications/:id
// @desc    Deletes a single notification owned by the user
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    assertValidNotificationId(id);

    const deleted = await Notification.findOneAndDelete({
      _id: id,
      user: req.user._id,
    }).lean();

    if (!deleted) {
      throw new AppError(
        'Notification not found.',
        404,
        ERROR_CODES.NOT_FOUND
      );
    }

    const unreadCount = await countUnreadNotificationsForUser(req.user._id);
    const io = req.app.get('io');
    if (io) {
      io.to(req.user._id.toString()).emit('notification:deleted', {
        notificationId: id,
        unreadCount,
      });
    }

    res.status(200).json({
      success: true,
      unreadCount,
    });
  })
);

module.exports = router;
