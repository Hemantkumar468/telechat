const Connection = require('../models/Connection');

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
const formatUserForViewer = (
  userDoc,
  { isContact = false, isBlocked = false, isSelf = false } = {}
) => {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === 'function' ? userDoc.toObject() : userDoc;
  const settings = normalizeSettings(plain.settings);

  if (isSelf) {
    return {
      _id: plain._id,
      name: plain.name,
      email: plain.email,
      username: plain.username || null,
      bio: plain.bio || '',
      avatar: plain.avatar || '',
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
    avatar: canSeePhoto ? plain.avatar || '' : '',
    lastSeen: canSeeLastSeen ? plain.lastSeen || null : null,
    canSeeOnline,
    createdAt: plain.createdAt,
  };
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
    const err = new Error('Settings payload must be a JSON object');
    err.statusCode = 400;
    throw err;
  }

  const keys = Object.keys(body);
  if (keys.length === 0) {
    const err = new Error('Provide at least one setting field to update');
    err.statusCode = 400;
    throw err;
  }

  for (const key of keys) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      const err = new Error(`Unsupported setting field: ${key}`);
      err.statusCode = 400;
      throw err;
    }
  }

  const mongoSet = {};

  if (body.theme !== undefined) {
    if (!ALLOWED_THEMES.has(body.theme)) {
      const err = new Error('theme must be "light", "dark", or "system"');
      err.statusCode = 400;
      throw err;
    }
    mongoSet['settings.theme'] = body.theme;
  }

  if (body.notifications !== undefined) {
    if (!isPlainObject(body.notifications)) {
      const err = new Error('notifications must be an object');
      err.statusCode = 400;
      throw err;
    }
    const notifKeys = Object.keys(body.notifications);
    for (const nk of notifKeys) {
      if (!ALLOWED_NOTIFICATION_KEYS.has(nk)) {
        const err = new Error(`Unsupported notifications key: ${nk}`);
        err.statusCode = 400;
        throw err;
      }
      if (typeof body.notifications[nk] !== 'boolean') {
        const err = new Error(`notifications.${nk} must be a boolean`);
        err.statusCode = 400;
        throw err;
      }
      mongoSet[`settings.notifications.${nk}`] = body.notifications[nk];
    }
  }

  if (body.privacy !== undefined) {
    if (!isPlainObject(body.privacy)) {
      const err = new Error('privacy must be an object');
      err.statusCode = 400;
      throw err;
    }
    const privKeys = Object.keys(body.privacy);
    for (const pk of privKeys) {
      if (!ALLOWED_PRIVACY_KEYS.has(pk)) {
        const err = new Error(`Unsupported privacy key: ${pk}`);
        err.statusCode = 400;
        throw err;
      }
      if (!ALLOWED_PRIVACY.has(body.privacy[pk])) {
        const err = new Error(
          `privacy.${pk} must be "everyone", "contacts", or "nobody"`
        );
        err.statusCode = 400;
        throw err;
      }
      mongoSet[`settings.privacy.${pk}`] = body.privacy[pk];
    }
  }

  if (Object.keys(mongoSet).length === 0) {
    const err = new Error('Provide at least one setting field to update');
    err.statusCode = 400;
    throw err;
  }

  return mongoSet;
};

module.exports = {
  DEFAULT_SETTINGS,
  normalizeSettings,
  canViewerSeeField,
  formatUserForViewer,
  getAcceptedContactIdSet,
  validateSettingsPatch,
};
