const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Connection = require('../models/Connection');
const { getBlockBetween, getBlockedUserIdsFor } = require('./relationship');
const {
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('./privacy');
const { hydrateAvatarUrls } = require('./s3Media');

const ACTOR_SELECT_FIELDS = 'name username email avatar avatarKey settings lastSeen createdAt';

const isValidObjectId = (id) =>
  Boolean(id) && mongoose.Types.ObjectId.isValid(id.toString());

const buildNotificationText = (notifDoc, actorName = 'Someone') => {
  const safeActor = actorName || 'Someone';
  if (notifDoc.type === 'request') {
    return `${safeActor} sent you a request`;
  }
  if (notifDoc.type === 'request_accepted') {
    return `${safeActor} accepted your request`;
  }
  if (notifDoc.type === 'missed_call') {
    const kind = notifDoc.callType === 'video' ? 'video call' : 'voice call';
    return `Missed ${kind} from ${safeActor}`;
  }
  if (notifDoc.type === 'incoming_call') {
    const kind = notifDoc.callType === 'video' ? 'video call' : 'voice call';
    return `Incoming ${kind} from ${safeActor}`;
  }
  return 'New notification';
};

/**
 * Counts unread notifications for a user while excluding actors blocked either way.
 */
const countUnreadNotificationsForUser = async (userId) => {
  if (!isValidObjectId(userId)) return 0;
  const blockedIds = await getBlockedUserIdsFor(userId);
  const query = {
    user: userId,
    read: false,
    ...(blockedIds.length > 0
      ? {
          actor: {
            $nin: blockedIds
              .filter((id) => isValidObjectId(id))
              .map((id) => new mongoose.Types.ObjectId(id)),
          },
        }
      : {}),
  };
  return Notification.countDocuments(query);
};

/**
 * Formats populated Notification documents for the logged-in user cleanly,
 * applying privacy settings, deleted-user fallbacks, and live request status checks.
 */
const formatNotificationsForViewer = async (
  docs = [],
  myId,
  viewerPrivacy = null,
  { blockedSet = null, contactSet = null } = {}
) => {
  if (!Array.isArray(docs) || docs.length === 0) return [];

  const myIdStr = myId.toString();
  const [resolvedBlockedIds, resolvedContactSet] = await Promise.all([
    blockedSet ? null : getBlockedUserIdsFor(myIdStr),
    contactSet ? null : getAcceptedContactIdSet(myIdStr),
  ]);

  const effectiveBlocked = blockedSet || new Set(resolvedBlockedIds || []);
  const effectiveContacts = contactSet || resolvedContactSet || new Set();

  // Cross-check pending 'request' notifications against live Connection docs
  const unresolvedReqIds = docs
    .filter((d) => d.type === 'request' && !d.actionStatus && d.refId)
    .map((d) => d.refId);

  const liveReqStatusById = new Map();
  if (unresolvedReqIds.length > 0) {
    const conns = await Connection.find({ _id: { $in: unresolvedReqIds } })
      .select('_id status')
      .lean();
    conns.forEach((c) => liveReqStatusById.set(c._id.toString(), c.status));
  }

  const formatted = [];
  for (const doc of docs) {
    const rawActor = doc.actor;
    const rawActorId =
      rawActor?._id?.toString?.() ||
      (typeof rawActor === 'string' || rawActor instanceof mongoose.Types.ObjectId
        ? rawActor.toString()
        : '');

    if (rawActorId && effectiveBlocked.has(rawActorId)) {
      continue;
    }

    const actorExists = Boolean(rawActor && typeof rawActor === 'object' && rawActor._id);
    const isContact = actorExists && effectiveContacts.has(rawActorId);

    const actor = actorExists
      ? {
          ...formatUserForViewer(rawActor, {
            isContact,
            isBlocked: false,
            viewerPrivacy,
          }),
          deleted: false,
        }
      : {
          _id: rawActorId || null,
          name: 'Deleted user',
          deleted: true,
        };

    let resolvedActionStatus = doc.actionStatus || '';
    if (doc.type === 'request' && !resolvedActionStatus) {
      const refStr = doc.refId?.toString?.() || '';
      if (!refStr || actor.deleted) {
        resolvedActionStatus = 'cancelled';
      } else {
        const liveStatus = liveReqStatusById.get(refStr);
        if (!liveStatus) {
          resolvedActionStatus = 'cancelled';
        } else if (liveStatus === 'accepted' || liveStatus === 'rejected') {
          resolvedActionStatus = liveStatus;
        }
      }
    }

    const isCallType =
      doc.type === 'missed_call' || doc.type === 'incoming_call';

    formatted.push({
      _id: doc._id.toString(),
      type: doc.type,
      refId: doc.refId?.toString?.() || null,
      callType: doc.callType || '',
      actionStatus: resolvedActionStatus,
      read: Boolean(doc.read),
      createdAt: doc.createdAt,
      actor,
      canCallBack: Boolean(isCallType && actorExists && isContact),
      isContact,
      text: buildNotificationText(doc, actor.name),
    });
  }

  await hydrateAvatarUrls(formatted);
  return formatted;
};

/**
 * Creates a persistent notification for requests/calls only (respecting blocks)
 * and broadcasts "notification:new" to the target user's Socket.io room.
 */
const createAndEmitNotification = async (
  io,
  { userId, type, actorId, refId = null, callType = '' }
) => {
  try {
    if (!isValidObjectId(userId) || !isValidObjectId(actorId)) return null;
    if (!Notification.NOTIFICATION_TYPES.includes(type)) return null;

    const userIdStr = userId.toString();
    const actorIdStr = actorId.toString();
    if (userIdStr === actorIdStr) return null;

    // Respect blocks completely — never create or emit notifications across a block
    const block = await getBlockBetween(userIdStr, actorIdStr);
    if (block) return null;

    const [recipientUser, actorUser] = await Promise.all([
      User.findById(userIdStr).select('settings').lean(),
      User.findById(actorIdStr).select(ACTOR_SELECT_FIELDS).lean(),
    ]);
    if (!recipientUser || !actorUser) return null;

    const createdDoc = await Notification.create({
      user: userIdStr,
      type,
      actor: actorIdStr,
      refId: isValidObjectId(refId) ? refId : null,
      callType: callType === 'video' ? 'video' : callType === 'audio' ? 'audio' : '',
      actionStatus: '',
      read: false,
    });

    const viewerPrivacy = normalizeSettings(recipientUser.settings).privacy;
    const populatedLike = {
      ...createdDoc.toObject(),
      actor: actorUser,
    };

    const [formattedList, unreadCount] = await Promise.all([
      formatNotificationsForViewer([populatedLike], userIdStr, viewerPrivacy),
      countUnreadNotificationsForUser(userIdStr),
    ]);

    const notification = formattedList[0] || null;
    if (notification && io) {
      io.to(userIdStr).emit('notification:new', {
        notification,
        unreadCount,
      });
    }

    return { notification, unreadCount };
  } catch (error) {
    console.error('Notification creation error:', error.message);
    return null;
  }
};

/**
 * Marks request notifications accepted/rejected or deletes cancelled ones,
 * and emits live sync events to the recipient user's connected sockets.
 */
const syncRequestNotificationState = async (
  io,
  { userId, refId, actionStatus }
) => {
  try {
    if (!isValidObjectId(userId) || !isValidObjectId(refId)) return;
    const userIdStr = userId.toString();
    const refIdStr = refId.toString();

    if (actionStatus === 'cancelled') {
      await Notification.deleteMany({
        user: userIdStr,
        type: 'request',
        refId: refIdStr,
      });
      if (io) {
        const unreadCount = await countUnreadNotificationsForUser(userIdStr);
        io.to(userIdStr).emit('notification:removed', {
          refId: refIdStr,
          type: 'request',
          unreadCount,
        });
      }
      return;
    }

    if (actionStatus === 'accepted' || actionStatus === 'rejected') {
      await Notification.updateMany(
        { user: userIdStr, type: 'request', refId: refIdStr },
        { $set: { read: true, actionStatus } }
      );
      if (io) {
        const unreadCount = await countUnreadNotificationsForUser(userIdStr);
        io.to(userIdStr).emit('notification:updated', {
          refId: refIdStr,
          type: 'request',
          actionStatus,
          read: true,
          unreadCount,
        });
      }
    }
  } catch (error) {
    console.error('Notification sync error:', error.message);
  }
};

module.exports = {
  ACTOR_SELECT_FIELDS,
  buildNotificationText,
  countUnreadNotificationsForUser,
  formatNotificationsForViewer,
  createAndEmitNotification,
  syncRequestNotificationState,
};
