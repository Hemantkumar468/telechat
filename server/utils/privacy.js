const Connection = require('../models/Connection');
const { AppError, ERROR_CODES } = require('./AppError');

const ALLOWED_THEMES = new Set(['light', 'dark', 'system']);
const ALLOWED_PRIVACY = new Set(['everyone', 'contacts', 'nobody']);
const ALLOWED_SETTINGS_KEYS = new Set(['theme', 'notifications', 'privacy']);
const ALLOWED_NOTIFICATION_KEYS = new Set(['sound', 'preview']);
const ALLOWED_PRIVACY_KEYS = new Set(['lastSeen', 'profilePhoto', 'onlineStatus']);

const DEFAULT_SETTINGS = {
  theme: 'dark',
  notifications: {
    sound: true,
    preview: true,
  },
  privacy: {
    lastSeen: 'everyone',
    profilePhoto: 'everyone',
    onlineStatus: 'everyone',
  },
};

const isPlainObject = (val) =>
  Boolean(val) && typeof val === 'object' && !Array.isArray(val);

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
    lastSeen: ALLOWED_PRIVACY.has(rawSettings?.privacy?.lastSeen)
      ? rawSettings.privacy.lastSeen
      : DEFAULT_SETTINGS.privacy.lastSeen,
    profilePhoto: ALLOWED_PRIVACY.has(rawSettings?.privacy?.profilePhoto)
      ? rawSettings.privacy.profilePhoto
      : DEFAULT_SETTINGS.privacy.profilePhoto,
    onlineStatus: ALLOWED_PRIVACY.has(rawSettings?.privacy?.onlineStatus)
      ? rawSettings.privacy.onlineStatus
      : DEFAULT_SETTINGS.privacy.onlineStatus,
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

/**
 * Formats a user object according to the target user's privacy settings and relationship.
 * Strips internal settings from other users and hides avatar/lastSeen when restricted.
 */
const sanitizeLegacyAvatar = (avatar) =>
  typeof avatar === 'string' && !avatar.includes('res.cloudinary.com/') ? avatar : '';

const formatUserForViewer = (
  userDoc,
  { isContact = false, isBlocked = false, isSelf = false } = {}
) => {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === 'function' ? userDoc.toObject() : userDoc;
  const settings = normalizeSettings(plain.settings);
  const safePublicAvatar = sanitizeLegacyAvatar(plain.avatar);

  if (isSelf) {
    return {
      _id: plain._id,
      name: plain.name,
      email: plain.email,
      username: plain.username || null,
      bio: plain.bio || '',
      avatar: plain.avatarKey ? '' : safePublicAvatar,
      ...(plain.avatarKey ? { _avatarKey: plain.avatarKey } : {}),
      lastSeen: plain.lastSeen || plain.createdAt || null,
      settings,
      createdAt: plain.createdAt,
    };
  }

  const canSeePhoto = canViewerSeeField(
    settings.privacy.profilePhoto,
    isContact,
    isBlocked
  );
  const canSeeLastSeen = canViewerSeeField(
    settings.privacy.lastSeen,
    isContact,
    isBlocked
  );
  const canSeeOnline = canViewerSeeField(
    settings.privacy.onlineStatus,
    isContact,
    isBlocked
  );

  return {
    _id: plain._id,
    name: plain.name,
    ...(plain.email && !isBlocked ? { email: plain.email } : {}),
    username: isBlocked ? null : plain.username || null,
    bio: isBlocked ? '' : plain.bio || '',
    avatar: canSeePhoto && !plain.avatarKey ? safePublicAvatar : '',
    ...(canSeePhoto && plain.avatarKey ? { _avatarKey: plain.avatarKey } : {}),
    lastSeen: canSeeLastSeen ? plain.lastSeen || null : null,
    canSeeOnline,
    createdAt: plain.createdAt,
  };
};

/**
 * Builds the strict profile payload for GET /api/users/:id/profile.
 * Completely omits any field hidden by block status or target user's privacy settings.
 */
const buildViewedProfile = (
  userDoc,
  { isContact = false, isBlocked = false, isSelf = false, isOnline = false } = {}
) => {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === 'function' ? userDoc.toObject() : userDoc;
  const rawPrivacy = isPlainObject(plain.settings?.privacy)
    ? plain.settings.privacy
    : {};
  const safePublicAvatar = sanitizeLegacyAvatar(plain.avatar);

  if (isBlocked) {
    return {
      _id: plain._id,
      name: plain.name,
    };
  }

  if (isSelf) {
    return {
      _id: plain._id,
      name: plain.name,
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

  const getPrivacyRule = (key) =>
    ALLOWED_PRIVACY.has(rawPrivacy[key]) ? rawPrivacy[key] : 'everyone';

  const canSeePhoto = canViewerSeeField(
    getPrivacyRule('profilePhoto'),
    isContact,
    false
  );
  const canSeeBio = canViewerSeeField(getPrivacyRule('bio'), isContact, false);
  const canSeeEmail = canViewerSeeField(getPrivacyRule('email'), isContact, false);
  const canSeeLastSeen = canViewerSeeField(
    getPrivacyRule('lastSeen'),
    isContact,
    false
  );
  const canSeeOnline = canViewerSeeField(
    getPrivacyRule('onlineStatus'),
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
    if (!isPlainObject(body.privacy)) {
      throw new AppError(
        'Please check your privacy settings.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    const privKeys = Object.keys(body.privacy);
    for (const pk of privKeys) {
      if (!ALLOWED_PRIVACY_KEYS.has(pk) || !ALLOWED_PRIVACY.has(body.privacy[pk])) {
        throw new AppError(
          'Please pick Everyone, My contacts, or Nobody.',
          400,
          ERROR_CODES.VALIDATION_ERROR
        );
      }
      mongoSet[`settings.privacy.${pk}`] = body.privacy[pk];
    }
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
  normalizeSettings,
  canViewerSeeField,
  formatUserForViewer,
  buildViewedProfile,
  getAcceptedContactIdSet,
  validateSettingsPatch,
};
