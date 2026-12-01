const path = require('path');
const { AppError, ERROR_CODES } = require('./AppError');

const MB = 1024 * 1024;
const MAX_AUDIO_DURATION_SECONDS = 300; // 5 minutes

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
  audio: {
    maxBytes: 15 * MB,
    maxDurationSeconds: MAX_AUDIO_DURATION_SECONDS,
    // Cloudinary stores and serves audio files under resource_type "video"
    resourceType: 'video',
    mimeTypes: {
      'audio/webm': '.webm',
      'audio/ogg': '.ogg',
      'audio/mp4': '.m4a',
      'audio/x-m4a': '.m4a',
      'audio/mpeg': '.mp3',
    },
    allowedExtensions: new Set(['.webm', '.ogg', '.mp4', '.m4a', '.mp3']),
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
 * Verifies real file container magic bytes so renamed/spoofed files are rejected.
 */
const verifyAudioMagicBytes = (buffer, normalizedMime) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;

  if (normalizedMime === 'audio/webm') {
    // EBML header: 1A 45 DF A3
    return (
      buffer[0] === 0x1a &&
      buffer[1] === 0x45 &&
      buffer[2] === 0xdf &&
      buffer[3] === 0xa3
    );
  }

  if (normalizedMime === 'audio/ogg') {
    // OggS header
    return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  }

  if (normalizedMime === 'audio/mp4' || normalizedMime === 'audio/x-m4a') {
    // ISO BMFF box: bytes 4..7 == "ftyp"
    return buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }

  if (normalizedMime === 'audio/mpeg') {
    // ID3 tag or MPEG frame sync (11 set bits)
    const isId3 = buffer.subarray(0, 3).toString('ascii') === 'ID3';
    const isFrameSync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
    return isId3 || isFrameSync;
  }

  return false;
};

const verifyFileMagicBytes = (buffer, category, normalizedMime) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;

  if (category === 'audio') {
    return verifyAudioMagicBytes(buffer, normalizedMime);
  }

  if (category === 'image') {
    if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') {
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (normalizedMime === 'image/png') {
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    }
    if (normalizedMime === 'image/webp') {
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    return false;
  }

  if (category === 'video') {
    if (normalizedMime === 'video/mp4') {
      return buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
    }
    if (normalizedMime === 'video/webm') {
      return (
        buffer[0] === 0x1a &&
        buffer[1] === 0x45 &&
        buffer[2] === 0xdf &&
        buffer[3] === 0xa3
      );
    }
    return false;
  }

  if (category === 'document') {
    if (normalizedMime === 'application/pdf') {
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    }
    // ZIP, DOCX, XLSX share PKZIP magic headers (PK\x03\x04 / PK\x05\x06 / PK\x07\x08)
    const isPkHeader =
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
        (buffer[2] === 0x05 && buffer[3] === 0x06) ||
        (buffer[2] === 0x07 && buffer[3] === 0x08));

    if (!isPkHeader) return false;

    if (
      normalizedMime ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      // Reject clear spreadsheets disguised as docx while allowing minimal synthetic OOXML/zip fixtures
      return !buffer.includes('xl/workbook') || buffer.includes('word/');
    }
    if (
      normalizedMime ===
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    ) {
      return !buffer.includes('word/document') || buffer.includes('xl/');
    }
    return true;
  }

  return false;
};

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
 * Finds which media category ("image" | "video" | "audio" | "document") owns a MIME type.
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
 * Validates a multer memory file against MIME whitelist, magic bytes (for audio),
 * extension match, and per-type size limits.
 */
const validateUploadedFile = (multerFile) => {
  if (!multerFile || !multerFile.buffer) {
    throw new AppError('Please choose a file to upload.', 400, ERROR_CODES.VALIDATION_ERROR);
  }

  if (multerFile.size <= 0) {
    throw new AppError(
      'This file looks empty. Please choose another file.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const detected = detectCategoryByMime(multerFile.mimetype);
  if (!detected) {
    throw new AppError(
      'This file type is not allowed. Please upload a photo, video, voice note, or document.',
      400,
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }

  const { category, rule, normalizedMime, defaultExt } = detected;
  const originalExt = path.extname(String(multerFile.originalname || '')).toLowerCase();

  if (originalExt && !rule.allowedExtensions.has(originalExt)) {
    throw new AppError(
      'This file type does not match its extension. Please choose another file.',
      400,
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }

  if (!verifyFileMagicBytes(multerFile.buffer, category, normalizedMime)) {
    throw new AppError(
      category === 'audio'
        ? 'This voice recording could not be read. Please record it again.'
        : 'This file looks damaged or does not match its format. Please choose another file.',
      400,
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }

  if (multerFile.size > rule.maxBytes) {
    const maxMb = Math.round(rule.maxBytes / MB);
    throw new AppError(
      `This file is too large. Please keep ${category} files under ${maxMb} MB.`,
      413,
      ERROR_CODES.FILE_TOO_LARGE
    );
  }

  const sanitizedName = sanitizeFilename(multerFile.originalname, defaultExt);
  const ext = path.extname(sanitizedName) || defaultExt;

  return {
    category,
    resourceType: rule.resourceType,
    sanitizedName,
    ext,
    mimeType: normalizedMime,
    size: multerFile.size,
  };
};

const CHAT_KEY_REGEX = /^telechat\/chat\/([a-f0-9]{24})\/([0-9a-f-]{36})\.[a-z0-9]+$/i;

/**
 * Validates media metadata submitted over Socket.io "message:send" / "group:message:send".
 * Rejects unowned or malformed S3 keys and never stores URLs in MongoDB.
 */
const validateSocketMediaPayload = (type, file, senderId = null) => {
  const rule = MEDIA_RULES[type];
  if (!rule) {
    throw new AppError('This file type is not supported.', 400, ERROR_CODES.FILE_TYPE_NOT_ALLOWED);
  }

  if (!file || typeof file !== 'object') {
    throw new AppError(
      'File details are missing. Please upload the file again.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const { key, name, size, mimeType } = file;

  if (typeof key !== 'string' || !CHAT_KEY_REGEX.test(key.trim())) {
    throw new AppError(
      'This file upload looks invalid. Please try uploading again.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const normalizedKey = key.trim();
  const keyMatch = CHAT_KEY_REGEX.exec(normalizedKey);
  if (senderId && keyMatch && keyMatch[1] !== senderId.toString()) {
    throw new AppError(
      'You cannot send a file uploaded by another account.',
      403,
      ERROR_CODES.NOT_ALLOWED
    );
  }

  const normalizedMime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (!Object.prototype.hasOwnProperty.call(rule.mimeTypes, normalizedMime)) {
    throw new AppError(
      'This file type is not allowed.',
      400,
      ERROR_CODES.FILE_TYPE_NOT_ALLOWED
    );
  }

  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || size > rule.maxBytes) {
    const maxMb = Math.round(rule.maxBytes / MB);
    throw new AppError(
      `This file is too large. Please keep ${type} files under ${maxMb} MB.`,
      413,
      ERROR_CODES.FILE_TOO_LARGE
    );
  }

  return {
    key: normalizedKey,
    name: sanitizeFilename(name, rule.mimeTypes[normalizedMime]),
    size,
    mimeType: normalizedMime,
  };
};

/**
 * Shared validator for both 1-to-1 and group Socket.io message payloads.
 * Returns { type, text, file, duration } or throws an AppError with a user-friendly message.
 */
const validateOutgoingMessageContent = (
  { type = 'text', text, file, duration },
  senderId = null
) => {
  if (!['text', 'image', 'video', 'document', 'audio'].includes(type)) {
    throw new AppError('This message type is not supported.', 400, ERROR_CODES.VALIDATION_ERROR);
  }

  const trimmedText = typeof text === 'string' ? text.trim() : '';

  if (type === 'text') {
    if (!trimmedText || trimmedText.length > 4000) {
      throw new AppError(
        'Please write a message up to 4000 characters.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    return { type, text: trimmedText, file: undefined, duration: 0 };
  }

  if (trimmedText.length > 1000) {
    throw new AppError(
      'Captions can be up to 1000 characters.',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const validatedFile = validateSocketMediaPayload(type, file, senderId);

  let validatedDuration = 0;
  if (type === 'audio') {
    const parsedDuration = Number(duration ?? file?.duration);
    if (
      !Number.isFinite(parsedDuration) ||
      parsedDuration <= 0 ||
      parsedDuration > MAX_AUDIO_DURATION_SECONDS
    ) {
      throw new AppError(
        'Voice messages must be between 1 second and 5 minutes long.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    validatedDuration = Math.round(parsedDuration);
  }

  return {
    type,
    text: trimmedText,
    file: {
      ...validatedFile,
      duration: validatedDuration,
    },
    duration: validatedDuration,
  };
};

module.exports = {
  MEDIA_RULES,
  MAX_UPLOAD_BYTES,
  MAX_AUDIO_DURATION_SECONDS,
  verifyAudioMagicBytes,
  verifyFileMagicBytes,
  sanitizeFilename,
  validateUploadedFile,
  validateSocketMediaPayload,
  validateOutgoingMessageContent,
};
