const {
  PRESIGNED_URL_TTL_SECONDS,
  getPresignedGetUrl,
} = require('../config/s3');

const isLegacyCloudinaryUrl = (url) =>
  typeof url === 'string' && url.includes('res.cloudinary.com/');

/**
 * Resolves any `_avatarKey` properties across nested user objects, arrays,
 * groups, connections, or blocks into short-lived S3 presigned GET URLs
 * without leaking internal `_avatarKey` metadata.
 */
const hydrateAvatarUrls = async (root) => {
  if (!root || typeof root !== 'object') return root;

  const keyToTargets = new Map();

  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }

    if (typeof node.avatar === 'string' && isLegacyCloudinaryUrl(node.avatar)) {
      node.avatar = '';
    }

    const rawKey = node._avatarKey || node.avatarKey;
    if (typeof rawKey === 'string' && rawKey) {
      delete node._avatarKey;
      delete node.avatarKey;
      if (!keyToTargets.has(rawKey)) {
        keyToTargets.set(rawKey, []);
      }
      keyToTargets.get(rawKey).push(node);
    } else {
      if ('_avatarKey' in node) delete node._avatarKey;
      if ('avatarKey' in node) delete node.avatarKey;
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object' && !(val instanceof Date)) {
        collect(val);
      }
    }
  };

  collect(root);

  if (keyToTargets.size === 0) return root;

  await Promise.all(
    Array.from(keyToTargets.entries()).map(async ([key, targets]) => {
      const url = await getPresignedGetUrl(key);
      targets.forEach((target) => {
        target.avatar = url || '';
      });
    })
  );

  return root;
};

/**
 * Attaches a 1-hour presigned GET URL for S3-backed message attachments, or flags
 * legacy Cloudinary / missing-key media as `{ unavailable: true, url: '' }`.
 */
const hydrateMessageMedia = async (messageDoc) => {
  if (!messageDoc) return messageDoc;
  const msg =
    typeof messageDoc.toObject === 'function' ? messageDoc.toObject() : { ...messageDoc };

  await hydrateAvatarUrls(msg);

  const isMediaType =
    msg.type && !['text', 'system'].includes(msg.type);

  if (!isMediaType && !msg.file) {
    return msg;
  }

  const rawFile = msg.file || {};
  const duration = rawFile.duration || msg.duration || 0;

  if (rawFile.key) {
    const url = await getPresignedGetUrl(rawFile.key);
    msg.file = {
      key: rawFile.key,
      name: rawFile.name || 'File',
      size: rawFile.size || 0,
      mimeType: rawFile.mimeType || '',
      duration,
      url,
      expiresAt: url ? Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000 : 0,
      unavailable: !url,
    };
    return msg;
  }

  // Legacy Cloudinary URL (or empty metadata): mark unavailable rather than exposing broken links
  msg.file = {
    key: '',
    name: rawFile.name || 'File',
    size: rawFile.size || 0,
    mimeType: rawFile.mimeType || '',
    duration,
    url: '',
    expiresAt: 0,
    unavailable: true,
  };
  return msg;
};

const hydrateMessagesList = (messages = []) =>
  Promise.all(messages.map((m) => hydrateMessageMedia(m)));

module.exports = {
  isLegacyCloudinaryUrl,
  hydrateAvatarUrls,
  hydrateMessageMedia,
  hydrateMessagesList,
};
