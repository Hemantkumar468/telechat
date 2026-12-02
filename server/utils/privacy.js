const mongoose = require('mongoose');
const Connection = require('../models/Connection');
const { getBlockedUserIdsFor } = require('./relationship');
const { AppError, ERROR_CODES } = require('./AppError');

const ALLOWED_THEMES = new Set(['light', 'dark', 'system']);
const ALLOWED_PRIVACY = new Set(['everyone', 'contacts', 'nobody']);
const ALLOWED_WHO_CAN_MESSAGE = new Set(['everyone', 'contacts']);
const ALLOWED_STATUS_PRIVACY = new Set(['contacts', 'selected', 'exceptWho']);
const ALLOWED_SETTINGS_KEYS = new Set(['theme', 'notifications', 'privacy']);
const ALLOWED_NOTIFICATION_KEYS = new Set(['sound', 'preview']);
const ALLOWED_PRIVACY_KEYS = new Set([
  'profilePhoto',
  'bio',
  'email',
  'lastSeen',
  'onlineStatus',
  'whoCanMessageMe',
  'statusPrivacy',
  'statusSelectedUsers',
  'statusExceptUsers',
]);

const DEFAULT_SETTINGS = {
  theme: 'dark',
  notifications: {
    sound: true,
    preview: true,
  },
  privacy: {
    profilePhoto: 'everyone',
    bio: 'everyone',
    email: 'contacts',
    lastSeen: 'everyone',
    onlineStatus: 'everyone',
    whoCanMessageMe: 'everyone',
    statusPrivacy: 'contacts',
    statusSelectedUsers: [],
    statusExceptUsers: [],
  },
};

const isPlainObject = (val) =>
  Boolean(val) && typeof val === 'object' && !Array.isArray(val);

const normalizeStatusPrivacyValue = (rawValue) => {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trim();
  if (trimmed === 'except' || trimmed.toLowerCase() === 'exceptwho') {
    return 'exceptWho';
  }
  return ALLOWED_STATUS_PRIVACY.has(trimmed) ? trimmed : '';
};

const normalizeStoredUserIdArray = (rawList) => {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const normalized = [];
  rawList.forEach((item) => {
    const idStr = (item?._id || item)?.toString?.().trim() || '';
    if (mongoose.Types.ObjectId.isValid(idStr) && !seen.has(idStr)) {
      seen.add(idStr);
      normalized.push(idStr);
    }
  });
  return normalized;
};

const parseAudienceUserIdArray = (rawList) => {
  if (!Array.isArray(rawList)) {
    throw new AppError(
      'Please choose a valid list of contacts.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  if (rawList.length > 500) {
    throw new AppError(
      'You can select up to 500 contacts at a time.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const seen = new Set();
  const ids = [];
  for (const item of rawList) {
    const idStr =
      typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object' && typeof item._id === 'string'
        ? item._id.trim()
        : '';
    if (!mongoose.Types.ObjectId.isValid(idStr)) {
      throw new AppError(
        'One or more selected contacts look invalid.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    if (!seen.has(idStr)) {
      seen.add(idStr);
      ids.push(idStr);
    }
  }
  return ids;
};

/**
 * Merges stored user settings with safe defaults so legacy user documents always work.
 */
const normalizeSettings = (rawSettings = {}) => ({
  theme: ALLOWED_THEMES.has(rawSettings?.theme)
    ? rawSettings.theme
    : DEFAULT_SETTINGS.theme,
  notifications: {
    sound:
      typeof rawSettings?.notifications?.sound === 'boolean'
        ? rawSettings.notifications.sound
        : DEFAULT_SETTINGS.notifications.sound,
    preview:
      typeof rawSettings?.notifications?.preview === 'boolean'
        ? rawSettings.notifications.preview
        : DEFAULT_SETTINGS.notifications.preview,
  },
  privacy: {
    profilePhoto: ALLOWED_PRIVACY.has(rawSettings?.privacy?.profilePhoto)
      ? rawSettings.privacy.profilePhoto
      : DEFAULT_SETTINGS.privacy.profilePhoto,
    bio: ALLOWED_PRIVACY.has(rawSettings?.privacy?.bio)
      ? rawSettings.privacy.bio
      : DEFAULT_SETTINGS.privacy.bio,
    email: ALLOWED_PRIVACY.has(rawSettings?.privacy?.email)
      ? rawSettings.privacy.email
      : DEFAULT_SETTINGS.privacy.email,
    lastSeen: ALLOWED_PRIVACY.has(rawSettings?.privacy?.lastSeen)
      ? rawSettings.privacy.lastSeen
      : DEFAULT_SETTINGS.privacy.lastSeen,
    onlineStatus: ALLOWED_PRIVACY.has(rawSettings?.privacy?.onlineStatus)
      ? rawSettings.privacy.onlineStatus
      : DEFAULT_SETTINGS.privacy.onlineStatus,
    whoCanMessageMe: ALLOWED_WHO_CAN_MESSAGE.has(rawSettings?.privacy?.whoCanMessageMe)
      ? rawSettings.privacy.whoCanMessageMe
      : DEFAULT_SETTINGS.privacy.whoCanMessageMe,
    statusPrivacy:
      normalizeStatusPrivacyValue(rawSettings?.privacy?.statusPrivacy) ||
      DEFAULT_SETTINGS.privacy.statusPrivacy,
    statusSelectedUsers: normalizeStoredUserIdArray(
      rawSettings?.privacy?.statusSelectedUsers
    ),
    statusExceptUsers: normalizeStoredUserIdArray(
      rawSettings?.privacy?.statusExceptUsers
    ),
  },
});

/**
 * Checks if a viewer is allowed to see a target user's privacy-controlled field.
 * Blocked users NEVER see anything.
 */
const canViewerSeeField = (settingValue, isContact, isBlocked = false) => {
  if (isBlocked) return false;
  if (settingValue === 'everyone') return true;
  if (settingValue === 'contacts') return Boolean(isContact);
  return false; // 'nobody' or unknown
};

const canViewerSeeLastSeen = (
  targetLastSeenSetting,
  isContact,
  isBlocked = false,
  viewerPrivacy = null
) => {
  if (isBlocked) return false;
  // Telegram-style reciprocal rule: if viewer hides their last seen from nobody, they also don't see others'
  if (viewerPrivacy?.lastSeen === 'nobody') return false;
  return canViewerSeeField(targetLastSeenSetting, isContact, isBlocked);
};

const canViewerMessageOrRequest = (targetUserDoc, isContact, isBlocked = false) => {
  if (isBlocked) return false;
  if (isContact) return true;
  const settings = normalizeSettings(targetUserDoc?.settings);
  return settings.privacy.whoCanMessageMe === 'everyone';
};

const sanitizeLegacyAvatar = (avatar) =>
  typeof avatar === 'string' && !avatar.includes('res.cloudinary.com/') ? avatar : '';

/**
 * Resolves a safe non-empty display name for any user record (falling back to email prefix,
 * username, or "Unknown user" when legacy/null/empty names exist in MongoDB).
 */
const resolveUserDisplayName = (userDoc) => {
  const rawName = typeof userDoc?.name === 'string' ? userDoc.name.trim() : '';
  if (rawName) return rawName;

  const rawEmail = typeof userDoc?.email === 'string' ? userDoc.email.trim() : '';
  if (rawEmail && rawEmail.includes('@')) {
    const prefix = rawEmail.split('@')[0].trim();
    if (prefix) return prefix;
  }

  const rawUsername =
    typeof userDoc?.username === 'string' ? userDoc.username.trim() : '';
  if (rawUsername) return rawUsername;

  return 'Unknown user';
};

/**
 * Formats a user object according to the target user's privacy settings and relationship.
 * Hidden fields are completely omitted from the output object (never leaked to the client).
 */
const formatUserForViewer = (
  userDoc,
  { isContact = false, isBlocked = false, isSelf = false, viewerPrivacy = null } = {}
) => {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === 'function' ? userDoc.toObject() : userDoc;
  const settings = normalizeSettings(plain.settings);
  const safePublicAvatar = sanitizeLegacyAvatar(plain.avatar);
  const safeName = resolveUserDisplayName(plain);

  if (isSelf) {
    return {
      _id: plain._id,
      name: safeName,
      email: plain.email,
      username: plain.username || null,
      bio: plain.bio || '',
      avatar: plain.avatarKey ? '' : safePublicAvatar,
      ...(plain.avatarKey ? { _avatarKey: plain.avatarKey } : {}),
      lastSeen: plain.lastSeen || plain.createdAt || null,
      mutedUsers: Array.isArray(plain.mutedUsers) ? plain.mutedUsers : [],
      settings,
      createdAt: plain.createdAt,
    };
  }

  if (isBlocked) {
    return {
      _id: plain._id,
      name: safeName,
      createdAt: plain.createdAt,
    };
  }

  const canSeePhoto = canViewerSeeField(
    settings.privacy.profilePhoto,
    isContact,
    false
  );
  const canSeeBio = canViewerSeeField(settings.privacy.bio, isContact, false);
  const canSeeEmail = canViewerSeeField(settings.privacy.email, isContact, false);
  const canSeeLastSeen = canViewerSeeLastSeen(
    settings.privacy.lastSeen,
    isContact,
    false,
    viewerPrivacy
  );
  const canSeeOnline = canViewerSeeField(
    settings.privacy.onlineStatus,
    isContact,
    false
  );

  const formatted = {
    _id: plain._id,
    name: safeName,
    canSeeOnline,
    createdAt: plain.createdAt,
  };

  if (plain.username) {
    formatted.username = plain.username;
  }

  if (canSeeEmail && plain.email) {
    formatted.email = plain.email;
  }

  if (canSeeBio && plain.bio) {
    formatted.bio = plain.bio;
  }

  if (canSeePhoto) {
    if (plain.avatarKey) {
      formatted._avatarKey = plain.avatarKey;
    } else if (safePublicAvatar) {
      formatted.avatar = safePublicAvatar;
    }
  }

  if (canSeeLastSeen) {
    formatted.lastSeen = plain.lastSeen || null;
  }

  return formatted;
};

/**
 * Builds the strict profile payload for GET /api/users/:id/profile.
 * Completely omits any field hidden by block status or target user's privacy settings.
 */
const buildViewedProfile = (
  userDoc,
  {
    isContact = false,
    isBlocked = false,
    isSelf = false,
    isOnline = false,
    viewerPrivacy = null,
  } = {}
) => {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === 'function' ? userDoc.toObject() : userDoc;
  const settings = normalizeSettings(plain.settings);
  const safePublicAvatar = sanitizeLegacyAvatar(plain.avatar);
  const safeName = resolveUserDisplayName(plain);

  if (isBlocked) {
    return {
      _id: plain._id,
      name: safeName,
    };
  }

  if (isSelf) {
    return {
      _id: plain._id,
      name: safeName,
      ...(plain.username ? { username: plain.username } : {}),
      ...(plain.bio ? { bio: plain.bio } : {}),
      ...(plain.email ? { email: plain.email } : {}),
      ...(plain.avatarKey
        ? { _avatarKey: plain.avatarKey }
        : safePublicAvatar
        ? { avatar: safePublicAvatar }
        : {}),
      lastSeen: plain.lastSeen || plain.createdAt || null,
      isOnline: Boolean(isOnline),
      createdAt: plain.createdAt,
    };
  }

  const canSeePhoto = canViewerSeeField(
    settings.privacy.profilePhoto,
    isContact,
    false
  );
  const canSeeBio = canViewerSeeField(settings.privacy.bio, isContact, false);
  const canSeeEmail = canViewerSeeField(settings.privacy.email, isContact, false);
  const canSeeLastSeen = canViewerSeeLastSeen(
    settings.privacy.lastSeen,
    isContact,
    false,
    viewerPrivacy
  );
  const canSeeOnline = canViewerSeeField(
    settings.privacy.onlineStatus,
    isContact,
    false
  );

  const profile = {
    _id: plain._id,
    name: plain.name,
    createdAt: plain.createdAt,
  };

  if (plain.username) {
    profile.username = plain.username;
  }

  if (canSeePhoto) {
    if (plain.avatarKey) {
      profile._avatarKey = plain.avatarKey;
    } else if (safePublicAvatar) {
      profile.avatar = safePublicAvatar;
    }
  }

  if (canSeeBio && plain.bio) {
    profile.bio = plain.bio;
  }

  if (canSeeEmail && plain.email) {
    profile.email = plain.email;
  }

  if (canSeeLastSeen) {
    profile.lastSeen = plain.lastSeen || null;
  }

  if (canSeeOnline) {
    profile.isOnline = Boolean(isOnline);
  }

  return profile;
};

/**
 * Returns a Set of accepted contact user ID strings for the given user.
 */
const getAcceptedContactIdSet = async (userId) => {
  const myId = userId.toString();
  const accepted = await Connection.find({
    status: 'accepted',
    $or: [{ requester: userId }, { recipient: userId }],
  })
    .select('requester recipient')
    .lean();

  const set = new Set();
  accepted.forEach((conn) => {
    const reqId = conn.requester.toString();
    const recId = conn.recipient.toString();
    set.add(reqId === myId ? recId : reqId);
  });
  return set;
};

/**
 * Validates and whitelists a flat privacy patch object for GET/PATCH /api/settings/privacy
 * and nested privacy inside PATCH /api/settings.
 */
const validatePrivacyPatch = (privacyBody) => {
  if (!isPlainObject(privacyBody)) {
    throw new AppError(
      'Please check your privacy settings.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const privKeys = Object.keys(privacyBody);
  if (privKeys.length === 0) {
    throw new AppError(
      'Please choose at least one privacy setting to save.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const mongoSet = {};
  for (const pk of privKeys) {
    if (!ALLOWED_PRIVACY_KEYS.has(pk)) {
      throw new AppError(
        'That privacy option cannot be changed.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    const value = privacyBody[pk];
    if (pk === 'whoCanMessageMe') {
      if (!ALLOWED_WHO_CAN_MESSAGE.has(value)) {
        throw new AppError(
          'Please pick Everyone or Contacts only.',
          400,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet[`settings.privacy.${pk}`] = value;
    } else if (pk === 'statusPrivacy') {
      const normalizedStatusPrivacy = normalizeStatusPrivacyValue(value);
      if (!normalizedStatusPrivacy) {
        throw new AppError(
          'Please pick My contacts, Only share with, or My contacts except.',
          400,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet[`settings.privacy.${pk}`] = normalizedStatusPrivacy;
    } else if (pk === 'statusSelectedUsers' || pk === 'statusExceptUsers') {
      mongoSet[`settings.privacy.${pk}`] = parseAudienceUserIdArray(value);
    } else if (!ALLOWED_PRIVACY.has(value)) {
      throw new AppError(
        'Please pick Everyone, My contacts, or Nobody.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    } else {
      mongoSet[`settings.privacy.${pk}`] = value;
    }
  }

  return mongoSet;
};

/**
 * Restricts status audience lists saved in privacy settings to the user's accepted,
 * non-blocked contacts (never strangers or blocked users).
 */
const sanitizeStatusPrivacyPatch = async (ownerId, mongoSet) => {
  const hasSelected = Object.prototype.hasOwnProperty.call(
    mongoSet,
    'settings.privacy.statusSelectedUsers'
  );
  const hasExcept = Object.prototype.hasOwnProperty.call(
    mongoSet,
    'settings.privacy.statusExceptUsers'
  );
  if (!hasSelected && !hasExcept) {
    return mongoSet;
  }

  const myIdStr = ownerId.toString();
  const [contactSet, blockedIds] = await Promise.all([
    getAcceptedContactIdSet(ownerId),
    getBlockedUserIdsFor(ownerId),
  ]);
  const blockedSet = new Set(blockedIds);

  if (hasSelected) {
    mongoSet['settings.privacy.statusSelectedUsers'] = mongoSet[
      'settings.privacy.statusSelectedUsers'
    ].filter((uid) => uid !== myIdStr && contactSet.has(uid) && !blockedSet.has(uid));
  }
  if (hasExcept) {
    mongoSet['settings.privacy.statusExceptUsers'] = mongoSet[
      'settings.privacy.statusExceptUsers'
    ].filter((uid) => uid !== myIdStr && contactSet.has(uid) && !blockedSet.has(uid));
  }

  return mongoSet;
};

/**
 * Strictly validates and whitelists PATCH /api/settings payload.
 * Returns a flat MongoDB $set object or throws an Error with statusCode = 400.
 */
const validateSettingsPatch = (body) => {
  if (!isPlainObject(body)) {
    throw new AppError(
      'Please check your settings and try again.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new AppError(
      'Please choose at least one setting to save.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  for (const key of keys) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      throw new AppError(
        'That setting cannot be changed.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
  }

  const mongoSet = {};

  if (body.theme !== undefined) {
    if (!ALLOWED_THEMES.has(body.theme)) {
      throw new AppError(
        'Please pick Light, Dark, or System for your theme.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    mongoSet['settings.theme'] = body.theme;
  }

  if (body.notifications !== undefined) {
    if (!isPlainObject(body.notifications)) {
      throw new AppError(
        'Please check your notification settings.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    const notifKeys = Object.keys(body.notifications);
    for (const nk of notifKeys) {
      if (!ALLOWED_NOTIFICATION_KEYS.has(nk) || typeof body.notifications[nk] !== 'boolean') {
        throw new AppError(
          'Please turn notification options on or off cleanly.',
          400,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet[`settings.notifications.${nk}`] = body.notifications[nk];
    }
  }

  if (body.privacy !== undefined) {
    Object.assign(mongoSet, validatePrivacyPatch(body.privacy));
  }

  if (Object.keys(mongoSet).length === 0) {
    throw new AppError(
      'Please choose at least one setting to save.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  return mongoSet;
};

module.exports = {
  DEFAULT_SETTINGS,
  ALLOWED_PRIVACY_KEYS,
  normalizeStatusPrivacyValue,
  normalizeSettings,
  canViewerSeeField,
  canViewerSeeLastSeen,
  canViewerMessageOrRequest,
  resolveUserDisplayName,
  formatUserForViewer,
  buildViewedProfile,
  getAcceptedContactIdSet,
  validatePrivacyPatch,
  sanitizeStatusPrivacyPatch,
  validateSettingsPatch,
};
