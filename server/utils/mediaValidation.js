const path = require('path');

const MB = 1024 * 1024;

// Single source of truth for allowed media categories, MIME types, extensions, and size limits
const MEDIA_RULES = {
  image: {
    maxBytes: 10 * MB,
    resourceType: 'image',
    mimeTypes: {
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
    },
    allowedExtensions: new Set(['.jpg', '.jpeg', '.png', '.webp']),
  },
  video: {
    maxBytes: 50 * MB,
    resourceType: 'video',
    mimeTypes: {
      'video/mp4': '.mp4',
      'video/webm': '.webm',
    },
    allowedExtensions: new Set(['.mp4', '.webm']),
  },
  document: {
    maxBytes: 25 * MB,
    resourceType: 'raw',
    mimeTypes: {
      'application/pdf': '.pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
      'application/zip': '.zip',
      'application/x-zip-compressed': '.zip',
    },
    allowedExtensions: new Set(['.pdf', '.docx', '.xlsx', '.zip']),
  },
};

// Maximum upload ceiling passed to multer before per-type size enforcement
const MAX_UPLOAD_BYTES = 50 * MB;

/**
 * Strips paths, null bytes, and unsafe characters from user-supplied filenames.
 */
const sanitizeFilename = (rawName, fallbackExt = '') => {
  const baseName = path.basename(String(rawName || 'file')).replace(/\0/g, '');
  const ext = path.extname(baseName).toLowerCase();
  const stemRaw = ext ? baseName.slice(0, -ext.length) : baseName;

  const cleanStem = stemRaw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);

  const safeStem = cleanStem || 'file';
  const safeExt = (ext || fallbackExt).replace(/[^a-z0-9.]/gi, '');
  return `${safeStem}${safeExt}`;
};

/**
 * Finds which media category ("image" | "video" | "document") owns a MIME type.
 */
const detectCategoryByMime = (mimeType) => {
  const normalized = String(mimeType || '').toLowerCase().split(';')[0].trim();
  for (const [category, rule] of Object.entries(MEDIA_RULES)) {
    if (Object.prototype.hasOwnProperty.call(rule.mimeTypes, normalized)) {
      return {
        category,
        rule,
        normalizedMime: normalized,
        defaultExt: rule.mimeTypes[normalized],
      };
    }
  }
  return null;
};

/**
 * Validates a multer memory file against MIME whitelist, extension match, and size limit.
 * Throws an Error with statusCode = 400 on invalid input.
 */
const validateUploadedFile = (multerFile) => {
  if (!multerFile || !multerFile.buffer) {
    const err = new Error('No file provided');
    err.statusCode = 400;
    throw err;
  }

  if (multerFile.size <= 0) {
    const err = new Error('Uploaded file is empty');
    err.statusCode = 400;
    throw err;
  }

  const detected = detectCategoryByMime(multerFile.mimetype);
  if (!detected) {
    const err = new Error(
      'Unsupported file type. Allowed: jpg, png, webp, mp4, webm, pdf, docx, xlsx, zip'
    );
    err.statusCode = 400;
    throw err;
  }

  const { category, rule, normalizedMime, defaultExt } = detected;
  const originalExt = path.extname(String(multerFile.originalname || '')).toLowerCase();

  if (originalExt && !rule.allowedExtensions.has(originalExt)) {
    const err = new Error(`File extension "${originalExt}" does not match ${category} type`);
    err.statusCode = 400;
    throw err;
  }

  if (multerFile.size > rule.maxBytes) {
    const maxMb = Math.round(rule.maxBytes / MB);
    const err = new Error(`${category} files must be ${maxMb} MB or less`);
    err.statusCode = 400;
    throw err;
  }

  const sanitizedName = sanitizeFilename(multerFile.originalname, defaultExt);

  return {
    category,
    resourceType: rule.resourceType,
    sanitizedName,
    mimeType: normalizedMime,
    size: multerFile.size,
  };
};

/**
 * Validates media metadata submitted over Socket.io "message:send".
 * Returns sanitized file object or throws a descriptive Error.
 */
const validateSocketMediaPayload = (type, file) => {
  const rule = MEDIA_RULES[type];
  if (!rule) {
    throw new Error('Invalid media message type');
  }

  if (!file || typeof file !== 'object') {
    throw new Error('File metadata is required for media messages');
  }

  const { url, publicId, name, size, mimeType } = file;
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const expectedPrefix = cloudName
    ? `https://res.cloudinary.com/${cloudName}/`
    : 'https://res.cloudinary.com/';

  if (typeof url !== 'string' || !url.startsWith(expectedPrefix)) {
    throw new Error('Invalid file URL');
  }

  if (typeof publicId !== 'string' || !publicId.trim() || publicId.length > 300) {
    throw new Error('Invalid file publicId');
  }

  const normalizedMime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (!Object.prototype.hasOwnProperty.call(rule.mimeTypes, normalizedMime)) {
    throw new Error(`Invalid MIME type for ${type}`);
  }

  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || size > rule.maxBytes) {
    throw new Error('Invalid or oversized file metadata');
  }

  return {
    url: url.trim(),
    publicId: publicId.trim(),
    name: sanitizeFilename(name, rule.mimeTypes[normalizedMime]),
    size,
    mimeType: normalizedMime,
  };
};

/**
 * Shared validator for both 1-to-1 and group Socket.io message payloads.
 * Returns { type, text, file } or throws an Error with a user-friendly message.
 */
const validateOutgoingMessageContent = ({ type = 'text', text, file }) => {
  if (!['text', 'image', 'video', 'document'].includes(type)) {
    throw new Error('Invalid message type');
  }

  const trimmedText = typeof text === 'string' ? text.trim() : '';

  if (type === 'text') {
    if (!trimmedText || trimmedText.length > 4000) {
      throw new Error('Message text must be between 1 and 4000 characters');
    }
    return { type, text: trimmedText, file: undefined };
  }

  if (trimmedText.length > 1000) {
    throw new Error('Media caption must be 1000 characters or less');
  }

  const validatedFile = validateSocketMediaPayload(type, file);
  return { type, text: trimmedText, file: validatedFile };
};

module.exports = {
  MEDIA_RULES,
  MAX_UPLOAD_BYTES,
  sanitizeFilename,
  validateUploadedFile,
  validateSocketMediaPayload,
  validateOutgoingMessageContent,
};
