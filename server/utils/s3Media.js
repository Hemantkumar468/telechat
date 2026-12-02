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

  const avatarKeyToTargets = new Map();
  const photoKeyToTargets = new Map();

  const registerKey = (map, key, node) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(node);
  };

  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }

    if (typeof node.avatar === 'string' && isLegacyCloudinaryUrl(node.avatar)) {
      node.avatar = '';
    }

    const rawAvatarKey = node._avatarKey || node.avatarKey;
    if (typeof rawAvatarKey === 'string' && rawAvatarKey) {
      delete node._avatarKey;
      delete node.avatarKey;
      registerKey(avatarKeyToTargets, rawAvatarKey, node);
    } else {
      if ('_avatarKey' in node) delete node._avatarKey;
      if ('avatarKey' in node) delete node.avatarKey;
    }

    const rawPhotoKey = node._photoKey || node.photoKey;
    if (typeof rawPhotoKey === 'string' && rawPhotoKey) {
      delete node._photoKey;
      delete node.photoKey;
      registerKey(photoKeyToTargets, rawPhotoKey, node);
    } else {
      if ('_photoKey' in node) delete node._photoKey;
      if ('photoKey' in node) delete node.photoKey;
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object' && !(val instanceof Date)) {
        collect(val);
      }
    }
  };

  collect(root);

  const uniqueKeys = Array.from(
    new Set([...avatarKeyToTargets.keys(), ...photoKeyToTargets.keys()])
  );
  if (uniqueKeys.length === 0) return root;

  await Promise.all(
    uniqueKeys.map(async (key) => {
      const url = await getPresignedGetUrl(key);
      if (avatarKeyToTargets.has(key)) {
        avatarKeyToTargets.get(key).forEach((target) => {
          target.avatar = url || '';
        });
      }
      if (photoKeyToTargets.has(key)) {
        photoKeyToTargets.get(key).forEach((target) => {
          target.photo = url || '';
        });
      }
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

  if (msg.statusReply && typeof msg.statusReply === 'object') {
    const rawReply = msg.statusReply;
    const rawMediaKey = rawReply.mediaKey;
    const isMediaStatus = rawReply.type === 'image' || rawReply.type === 'video';
    let mediaUrl = '';
    if (isMediaStatus && typeof rawMediaKey === 'string' && rawMediaKey) {
      mediaUrl = await getPresignedGetUrl(rawMediaKey);
    }
    msg.statusReply = {
      statusId: rawReply.statusId?.toString?.() || rawReply.statusId || '',
      owner: rawReply.owner?._id?.toString?.() || rawReply.owner?.toString?.() || '',
      ownerName: rawReply.ownerName || '',
      type: rawReply.type || 'text',
      text: rawReply.text || '',
      caption: rawReply.caption || '',
      backgroundColor: rawReply.backgroundColor || '',
      mediaMimeType: rawReply.mediaMimeType || '',
      mediaUrl,
      unavailable: isMediaStatus ? !mediaUrl : false,
    };
  }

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
