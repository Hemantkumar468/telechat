const mongoose = require('mongoose');
const Status = require('../models/Status');
const User = require('../models/User');
const Connection = require('../models/Connection');
const { getBlockBetween, getBlockedUserIdsFor } = require('./relationship');
const {
  normalizeStatusPrivacyValue,
  normalizeSettings,
  formatUserForViewer,
  getAcceptedContactIdSet,
} = require('./privacy');
const {
  PRESIGNED_URL_TTL_SECONDS,
  getPresignedGetUrl,
} = require('../config/s3');
const { hydrateAvatarUrls } = require('./s3Media');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('./AppError');

const DEFAULT_STATUS_BACKGROUND = '#0f766e';
const HEX_COLOR_REGEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const MAX_STATUS_TEXT_LENGTH = 700;
const MAX_STATUS_CAPTION_LENGTH = 500;
const USER_STATUS_POPULATE_FIELDS =
  'name username bio email avatar avatarKey lastSeen settings createdAt';

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const stripUnsafeControlChars = (str) =>
  String(str || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');

const normalizeBackgroundColor = (rawColor) => {
  if (rawColor === undefined || rawColor === null || rawColor === '') {
    return DEFAULT_STATUS_BACKGROUND;
  }
  if (typeof rawColor !== 'string') {
    throw createHttpError(
      400,
      'Please choose a valid background color.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  const trimmed = rawColor.trim();
  if (!HEX_COLOR_REGEX.test(trimmed)) {
    throw createHttpError(
      400,
      'Please choose a valid background color.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  return trimmed.toLowerCase();
};

const parseFormUserIdList = (rawValue) => {
  if (rawValue === undefined) return undefined;
  if (rawValue === null || rawValue === '') return [];

  let items = rawValue;
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        items = JSON.parse(trimmed);
      } catch {
        throw createHttpError(
          400,
          'Please pick valid contacts for your status privacy.',
          ERROR_CODES.VALIDATION_ERROR
        );
      }
    } else {
      items = trimmed
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
    }
  }

  if (!Array.isArray(items)) {
    throw createHttpError(
      400,
      'Please pick valid contacts for your status privacy.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  if (items.length > 500) {
    throw createHttpError(
      400,
      'You can pick up to 500 contacts.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const seen = new Set();
  const parsedIds = [];
  for (const entry of items) {
    const idStr =
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object' && typeof entry._id === 'string'
        ? entry._id.trim()
        : '';
    if (!mongoose.Types.ObjectId.isValid(idStr)) {
      throw createHttpError(
        400,
        'One or more selected contacts look invalid.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    if (!seen.has(idStr)) {
      seen.add(idStr);
      parsedIds.push(idStr);
    }
  }

  return parsedIds;
};

/**
 * Resolves effective status privacy for a new status and restricts target lists to
 * the owner's accepted, non-blocked contacts.
 */
const resolveStatusPrivacyForCreate = async ({
  ownerUser,
  rawPrivacy,
  rawSelectedUsers,
  rawExceptUsers,
}) => {
  const ownerId = ownerUser._id.toString();
  const ownerSettings = normalizeSettings(ownerUser.settings).privacy;

  let privacy = ownerSettings.statusPrivacy || 'contacts';
  if (rawPrivacy !== undefined && rawPrivacy !== null && rawPrivacy !== '') {
    const normalized = normalizeStatusPrivacyValue(rawPrivacy);
    if (!normalized) {
      throw createHttpError(
        400,
        'Please pick My contacts, Only share with, or My contacts except.',
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    privacy = normalized;
  }

  const parsedSelected = parseFormUserIdList(rawSelectedUsers);
  const parsedExcept = parseFormUserIdList(rawExceptUsers);

  const rawSelectedList =
    parsedSelected !== undefined
      ? parsedSelected
      : ownerSettings.statusSelectedUsers || [];
  const rawExceptList =
    parsedExcept !== undefined
      ? parsedExcept
      : ownerSettings.statusExceptUsers || [];

  const [contactSet, blockedIds] = await Promise.all([
    getAcceptedContactIdSet(ownerUser._id),
    getBlockedUserIdsFor(ownerUser._id),
  ]);
  const blockedSet = new Set(blockedIds);

  const filterAllowedContacts = (ids) =>
    ids.filter((id) => id !== ownerId && contactSet.has(id) && !blockedSet.has(id));

  const selectedUsers =
    privacy === 'selected' ? filterAllowedContacts(rawSelectedList) : [];
  const exceptUsers =
    privacy === 'exceptWho' ? filterAllowedContacts(rawExceptList) : [];

  if (privacy === 'selected' && selectedUsers.length === 0) {
    throw createHttpError(
      400,
      'Please choose at least one contact to share your status with.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  return {
    privacy,
    selectedUsers,
    exceptUsers,
    contactSet,
    blockedSet,
  };
};

/**
 * Pure check for whether viewerId is allowed to view statusDoc given contact & block state.
 */
const canUserViewStatusDoc = ({
  statusDoc,
  viewerId,
  isContact = false,
  isBlocked = false,
}) => {
  if (!statusDoc || !viewerId) return false;
  if (new Date(statusDoc.expiresAt).getTime() <= Date.now()) return false;

  const ownerId = (statusDoc.owner?._id || statusDoc.owner)?.toString();
  const viewerIdStr = viewerId.toString();
  if (ownerId && ownerId === viewerIdStr) return true;

  if (isBlocked || !isContact) return false;

  if (statusDoc.privacy === 'selected') {
    return (statusDoc.selectedUsers || []).some((id) => id.toString() === viewerIdStr);
  }
  if (statusDoc.privacy === 'exceptWho') {
    return !(statusDoc.exceptUsers || []).some((id) => id.toString() === viewerIdStr);
  }

  return statusDoc.privacy === 'contacts';
};

/**
 * Loads an active status and verifies the viewer's permission on the server.
 */
const assertCanViewStatus = async (statusId, viewerUserId) => {
  const status = await Status.findById(statusId).lean();
  if (!status || new Date(status.expiresAt).getTime() <= Date.now()) {
    throw createHttpError(
      404,
      'This status is no longer available.',
      ERROR_CODES.NOT_FOUND
    );
  }

  const ownerId = status.owner.toString();
  const viewerIdStr = viewerUserId.toString();
  if (ownerId === viewerIdStr) {
    return { status, isOwner: true, isContact: false, isBlocked: false };
  }

  const pairKey = Connection.buildPairKey(ownerId, viewerIdStr);
  const [block, connection] = await Promise.all([
    getBlockBetween(ownerId, viewerIdStr),
    Connection.findOne({ pairKey }).lean(),
  ]);

  const isBlocked = Boolean(block);
  const isContact = Boolean(connection && connection.status === 'accepted');

  if (
    !canUserViewStatusDoc({
      statusDoc: status,
      viewerId: viewerIdStr,
      isContact,
      isBlocked,
    })
  ) {
    throw createHttpError(
      403,
      'You do not have permission to view this status.',
      ERROR_CODES.NOT_ALLOWED
    );
  }

  return { status, isOwner: false, isContact: true, isBlocked: false };
};

/**
 * Resolves a batch of S3 media keys to short-lived presigned GET URLs in parallel.
 */
const presignStatusMediaKeys = async (statuses = []) => {
  const uniqueKeys = Array.from(
    new Set(
      statuses
        .map((s) => s?.mediaKey)
        .filter((k) => typeof k === 'string' && k.length > 0)
    )
  );

  const urlMap = new Map();
  if (uniqueKeys.length === 0) return urlMap;

  await Promise.all(
    uniqueKeys.map(async (key) => {
      const url = await getPresignedGetUrl(key);
      urlMap.set(key, url || '');
    })
  );

  return urlMap;
};

/**
 * Formats a Status document for either the owner or an allowed contact.
 * Never exposes viewer lists, hidden audience lists, or internal S3 keys to non-owners.
 */
const formatStatusForViewer = (
  statusDoc,
  viewerId,
  {
    isOwner = false,
    ownerFormatted = null,
    presignedUrl = undefined,
    blockedSet = null,
  } = {}
) => {
  const plain = typeof statusDoc.toObject === 'function' ? statusDoc.toObject() : statusDoc;
  const viewerIdStr = viewerId.toString();
  const ownerIdStr = (plain.owner?._id || plain.owner)?.toString() || '';

  const hasMedia = plain.type === 'image' || plain.type === 'video';
  const mediaUrl = hasMedia ? presignedUrl || '' : '';
  const viewersArr = Array.isArray(plain.viewers) ? plain.viewers : [];
  const viewedByMe = viewersArr.some(
    (v) => (v.user?._id || v.user)?.toString() === viewerIdStr
  );
  const likesArr = Array.isArray(plain.likes) ? plain.likes : [];
  const likedByMe = likesArr.some(
    (l) => (l.user?._id || l.user)?.toString() === viewerIdStr
  );

  const payload = {
    _id: plain._id.toString(),
    ownerId: ownerIdStr,
    ...(ownerFormatted ? { owner: ownerFormatted } : {}),
    type: plain.type,
    text: plain.text || '',
    backgroundColor: plain.backgroundColor || DEFAULT_STATUS_BACKGROUND,
    caption: plain.caption || '',
    mediaUrl,
    mediaMimeType: plain.mediaMimeType || '',
    mediaSize: plain.mediaSize || 0,
    mediaDuration: plain.mediaDuration || 0,
    mediaExpiresAt:
      hasMedia && mediaUrl ? Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000 : 0,
    unavailable: hasMedia ? !mediaUrl : false,
    createdAt: plain.createdAt,
    expiresAt: plain.expiresAt,
    viewedByMe,
    likedByMe,
    isMine: isOwner,
  };

  if (isOwner) {
    const visibleViewers = blockedSet
      ? viewersArr.filter(
          (v) => !blockedSet.has((v.user?._id || v.user)?.toString() || '')
        )
      : viewersArr;
    const visibleLikes = blockedSet
      ? likesArr.filter(
          (l) => !blockedSet.has((l.user?._id || l.user)?.toString() || '')
        )
      : likesArr;
    payload.privacy = plain.privacy || 'contacts';
    payload.selectedUsers = (plain.selectedUsers || []).map((id) => id.toString());
    payload.exceptUsers = (plain.exceptUsers || []).map((id) => id.toString());
    payload.viewersCount = visibleViewers.length;
    payload.likesCount = visibleLikes.length;
  }

  return payload;
};

/**
 * Returns accepted, non-blocked contact IDs allowed by statusDoc's privacy rule.
 */
const getAllowedStatusRecipientIds = async (statusDoc, ownerId) => {
  const ownerIdStr = ownerId.toString();
  const [contactSet, blockedIds] = await Promise.all([
    getAcceptedContactIdSet(ownerIdStr),
    getBlockedUserIdsFor(ownerIdStr),
  ]);
  const blockedSet = new Set(blockedIds);

  const selectedSet = new Set(
    (statusDoc.selectedUsers || []).map((id) => id.toString())
  );
  const exceptSet = new Set((statusDoc.exceptUsers || []).map((id) => id.toString()));

  const recipients = [];
  for (const contactId of contactSet) {
    if (contactId === ownerIdStr || blockedSet.has(contactId)) continue;
    if (statusDoc.privacy === 'selected' && !selectedSet.has(contactId)) continue;
    if (statusDoc.privacy === 'exceptWho' && exceptSet.has(contactId)) continue;
    recipients.push(contactId);
  }

  return recipients;
};

/**
 * Emits "status:new" to the owner's sockets and to each online allowed contact
 * with privacy-safe owner metadata.
 */
const emitStatusNewEvents = async (io, { ownerUserDoc, statusDoc, isUserOnline }) => {
  if (!io || !ownerUserDoc || !statusDoc) return;

  const ownerIdStr = ownerUserDoc._id.toString();
  const presignedUrl = statusDoc.mediaKey
    ? await getPresignedGetUrl(statusDoc.mediaKey)
    : '';

  // 1. Emit owner view to owner's open tabs
  const selfFormattedOwner = formatUserForViewer(ownerUserDoc, { isSelf: true });
  await hydrateAvatarUrls(selfFormattedOwner);
  const ownerStatusPayload = formatStatusForViewer(statusDoc, ownerIdStr, {
    isOwner: true,
    ownerFormatted: selfFormattedOwner,
    presignedUrl,
  });
  io.to(ownerIdStr).emit('status:new', {
    status: ownerStatusPayload,
    ownerId: ownerIdStr,
    isMine: true,
  });

  // 2. Emit viewer-safe status to online allowed contacts
  const recipientIds = await getAllowedStatusRecipientIds(statusDoc, ownerIdStr);
  const onlineRecipients = recipientIds.filter((uid) => isUserOnline(uid));
  if (onlineRecipients.length === 0) return;

  const recipientDocs = await User.find({ _id: { $in: onlineRecipients } })
    .select('settings')
    .lean();
  const privacyByViewer = new Map(
    recipientDocs.map((doc) => [
      doc._id.toString(),
      normalizeSettings(doc.settings).privacy,
    ])
  );

  await Promise.all(
    onlineRecipients.map(async (recipientId) => {
      const viewerPrivacy = privacyByViewer.get(recipientId) || null;
      const formattedOwner = formatUserForViewer(ownerUserDoc, {
        isContact: true,
        isBlocked: false,
        viewerPrivacy,
      });
      await hydrateAvatarUrls(formattedOwner);

      const viewerStatusPayload = formatStatusForViewer(statusDoc, recipientId, {
        isOwner: false,
        ownerFormatted: formattedOwner,
        presignedUrl,
      });

      io.to(recipientId).emit('status:new', {
        status: viewerStatusPayload,
        ownerId: ownerIdStr,
        isMine: false,
      });
    })
  );
};

/**
 * Emits "status:deleted" to the owner's sockets and online allowed contacts.
 */
const emitStatusDeletedEvents = async (io, { ownerId, statusDoc, isUserOnline }) => {
  if (!io || !ownerId || !statusDoc) return;
  const ownerIdStr = ownerId.toString();
  const payload = {
    statusId: statusDoc._id.toString(),
    ownerId: ownerIdStr,
  };

  io.to(ownerIdStr).emit('status:deleted', payload);

  const recipientIds = await getAllowedStatusRecipientIds(statusDoc, ownerIdStr);
  recipientIds
    .filter((uid) => isUserOnline(uid))
    .forEach((recipientId) => {
      io.to(recipientId).emit('status:deleted', payload);
    });
};

module.exports = {
  DEFAULT_STATUS_BACKGROUND,
  MAX_STATUS_TEXT_LENGTH,
  MAX_STATUS_CAPTION_LENGTH,
  USER_STATUS_POPULATE_FIELDS,
  stripUnsafeControlChars,
  normalizeBackgroundColor,
  parseFormUserIdList,
  resolveStatusPrivacyForCreate,
  canUserViewStatusDoc,
  assertCanViewStatus,
  presignStatusMediaKeys,
  formatStatusForViewer,
  getAllowedStatusRecipientIds,
  emitStatusNewEvents,
  emitStatusDeletedEvents,
};
