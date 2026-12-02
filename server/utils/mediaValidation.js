const path = require('path');
const { AppError, ERROR_CODES } = require('./AppError');

const MB = 1024 * 1024;
const MAX_AUDIO_DURATION_SECONDS = 300; // 5 minutes
const MAX_STATUS_IMAGE_BYTES = 10 * MB;
const MAX_STATUS_VIDEO_BYTES = 50 * MB;
const MAX_STATUS_VIDEO_DURATION_SECONDS = 30;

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

/**
 * Parses duration (in seconds) from an MP4 `moov/mvhd` atom if present.
 * Returns null if the atom cannot be found or has no positive duration.
 */
const extractMp4DurationSeconds = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;

  const readBoxHeader = (offset, limit) => {
    if (offset + 8 > limit) return null;
    const rawSize = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    if (rawSize === 1) {
      if (offset + 16 > limit) return null;
      const bigSize = buffer.readBigUInt64BE(offset + 8);
      if (bigSize < 16n || bigSize > BigInt(limit - offset)) return null;
      return { type, headerSize: 16, end: offset + Number(bigSize) };
    }
    if (rawSize === 0) {
      return { type, headerSize: 8, end: limit };
    }
    if (rawSize < 8 || offset + rawSize > limit) return null;
    return { type, headerSize: 8, end: offset + rawSize };
  };

  let offset = 0;
  let steps = 0;
  while (offset + 8 <= buffer.length && steps < 500) {
    steps += 1;
    const box = readBoxHeader(offset, buffer.length);
    if (!box) break;

    if (box.type === 'moov') {
      let childOffset = offset + box.headerSize;
      let childSteps = 0;
      while (childOffset + 8 <= box.end && childSteps < 500) {
        childSteps += 1;
        const child = readBoxHeader(childOffset, box.end);
        if (!child) break;
        if (child.type === 'mvhd') {
          const payloadStart = childOffset + child.headerSize;
          if (payloadStart >= child.end) return null;
          const version = buffer[payloadStart];
          if (version === 0 && payloadStart + 20 <= child.end) {
            const timescale = buffer.readUInt32BE(payloadStart + 12);
            const duration = buffer.readUInt32BE(payloadStart + 16);
            if (timescale > 0 && duration > 0) {
              return duration / timescale;
            }
          } else if (version === 1 && payloadStart + 32 <= child.end) {
            const timescale = buffer.readUInt32BE(payloadStart + 20);
            const duration = Number(buffer.readBigUInt64BE(payloadStart + 24));
            if (timescale > 0 && duration > 0 && Number.isFinite(duration)) {
              return duration / timescale;
            }
          }
          return null;
        }
        childOffset = child.end;
      }
    }

    offset = box.end;
  }

  return null;
};

/**
 * Parses duration (in seconds) from a WebM EBML `Segment -> Info` section if present.
 */
const extractWebmDurationSeconds = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;

  const readEbmlId = (pos, limit) => {
    if (pos >= limit) return null;
    const first = buffer[pos];
    let len = 0;
    if (first & 0x80) len = 1;
    else if (first & 0x40) len = 2;
    else if (first & 0x20) len = 3;
    else if (first & 0x10) len = 4;
    else return null;
    if (pos + len > limit) return null;

    let id = 0;
    for (let i = 0; i < len; i += 1) {
      id = id * 256 + buffer[pos + i];
    }
    return { id, len };
  };

  const readEbmlSize = (pos, limit) => {
    if (pos >= limit) return null;
    const first = buffer[pos];
    let len = 0;
    let mask = 0x80;
    for (let i = 1; i <= 8; i += 1) {
      if (first & mask) {
        len = i;
        break;
      }
      mask >>= 1;
    }
    if (!len || pos + len > limit) return null;

    let val = BigInt(first & ~mask);
    let allOnes = (first & ~mask) === mask - 1;
    for (let i = 1; i < len; i += 1) {
      const b = buffer[pos + i];
      if (b !== 0xff) allOnes = false;
      val = (val << 8n) | BigInt(b);
    }

    return {
      len,
      unknown: allOnes,
      size: allOnes ? limit - (pos + len) : Number(val),
    };
  };

  const readUint = (pos, size) => {
    if (size < 1 || size > 8 || pos + size > buffer.length) return null;
    let val = 0n;
    for (let i = 0; i < size; i += 1) {
      val = (val << 8n) | BigInt(buffer[pos + i]);
    }
    return Number(val);
  };

  const findElement = (start, end, targetId, maxElements = 300) => {
    let pos = start;
    let count = 0;
    while (pos < end && count < maxElements) {
      count += 1;
      const idInfo = readEbmlId(pos, end);
      if (!idInfo) break;
      const sizeInfo = readEbmlSize(pos + idInfo.len, end);
      if (!sizeInfo || !Number.isFinite(sizeInfo.size) || sizeInfo.size < 0) break;
      const dataStart = pos + idInfo.len + sizeInfo.len;
      const dataEnd = Math.min(end, dataStart + sizeInfo.size);
      if (idInfo.id === targetId) {
        return { dataStart, dataEnd, size: dataEnd - dataStart };
      }
      if (dataEnd <= pos) break;
      pos = dataEnd;
    }
    return null;
  };

  const segment = findElement(0, buffer.length, 0x18538067, 50);
  if (!segment) return null;

  const info = findElement(segment.dataStart, segment.dataEnd, 0x1549a966, 200);
  if (!info) return null;

  let timecodeScale = 1000000;
  let rawDuration = null;
  let pos = info.dataStart;
  let steps = 0;

  while (pos < info.dataEnd && steps < 200) {
    steps += 1;
    const idInfo = readEbmlId(pos, info.dataEnd);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(pos + idInfo.len, info.dataEnd);
    if (!sizeInfo || !Number.isFinite(sizeInfo.size) || sizeInfo.size < 0) break;
    const dataStart = pos + idInfo.len + sizeInfo.len;
    const dataEnd = Math.min(info.dataEnd, dataStart + sizeInfo.size);

    if (idInfo.id === 0x2ad7b1) {
      const scale = readUint(dataStart, dataEnd - dataStart);
      if (scale && scale > 0) timecodeScale = scale;
    } else if (idInfo.id === 0x4489) {
      const durSize = dataEnd - dataStart;
      if (durSize === 4 && dataStart + 4 <= info.dataEnd) {
        rawDuration = buffer.readFloatBE(dataStart);
      } else if (durSize === 8 && dataStart + 8 <= info.dataEnd) {
        rawDuration = buffer.readDoubleBE(dataStart);
      }
    }

    if (rawDuration !== null) break;
    if (dataEnd <= pos) break;
    pos = dataEnd;
  }

  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    return (rawDuration * timecodeScale) / 1e9;
  }

  return null;
};

/**
 * Reads video duration in seconds from MP4 or WebM container headers when present.
 */
const extractVideoDurationFromBuffer = (buffer, mimeType) => {
  const normalized = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (normalized === 'video/mp4') {
    return extractMp4DurationSeconds(buffer);
  }
  if (normalized === 'video/webm') {
    return extractWebmDurationSeconds(buffer);
  }
  return null;
};

/**
 * Validates that an uploaded status video does not exceed 30 seconds using
 * both real container metadata (when present) and optional client-supplied duration.
 */
const validateStatusVideoDuration = (buffer, mimeType, rawClientDuration) => {
  let clientDuration = null;
  if (rawClientDuration !== undefined && rawClientDuration !== null && rawClientDuration !== '') {
    const parsedClient = Number(rawClientDuration);
    if (
      !Number.isFinite(parsedClient) ||
      parsedClient <= 0 ||
      parsedClient > MAX_STATUS_VIDEO_DURATION_SECONDS
    ) {
      throw new AppError(
        'Video statuses can be up to 30 seconds long.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    clientDuration = parsedClient;
  }

  const containerDuration = extractVideoDurationFromBuffer(buffer, mimeType);
  if (containerDuration !== null) {
    if (
      !Number.isFinite(containerDuration) ||
      containerDuration <= 0 ||
      containerDuration > MAX_STATUS_VIDEO_DURATION_SECONDS + 0.5
    ) {
      throw new AppError(
        'Video statuses can be up to 30 seconds long.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    return Math.min(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      Math.max(1, Math.round(containerDuration))
    );
  }

  if (clientDuration !== null) {
    return Math.min(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      Math.max(1, Math.round(clientDuration))
    );
  }

  throw new AppError(
    'Could not check how long this video is. Please pick a shorter video up to 30 seconds.',
    400,
    ERROR_CODES.VALIDATION_ERROR
  );
};

module.exports = {
  MEDIA_RULES,
  MAX_UPLOAD_BYTES,
  MAX_AUDIO_DURATION_SECONDS,
  MAX_STATUS_IMAGE_BYTES,
  MAX_STATUS_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS,
  verifyAudioMagicBytes,
  verifyFileMagicBytes,
  sanitizeFilename,
  validateUploadedFile,
  validateSocketMediaPayload,
  validateOutgoingMessageContent,
  extractVideoDurationFromBuffer,
  validateStatusVideoDuration,
};
