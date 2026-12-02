const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { AppError, ERROR_CODES } = require('../utils/AppError');

const REQUIRED_S3_VARS = [
  'AWS_REGION',
  'S3_BUCKET',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
];

const S3_KEY_PREFIX = 'telechat/';
const PRESIGNED_URL_TTL_SECONDS = 3600; // 1 hour

let cachedClient = null;
let cachedConfigSignature = '';

const getMissingS3Vars = () =>
  REQUIRED_S3_VARS.filter((name) => !String(process.env[name] || '').trim());

const isS3Configured = () => getMissingS3Vars().length === 0;

/**
 * Logs a clear startup status without ever printing credentials or bucket secrets.
 */
const logS3StartupStatus = () => {
  const missing = getMissingS3Vars();
  if (missing.length > 0) {
    console.warn(
      `AWS S3 uploads disabled — missing environment variable(s): ${missing.join(', ')}`
    );
    return false;
  }

  console.log('AWS S3 configured');
  return true;
};

const getS3Client = () => {
  if (!isS3Configured()) {
    throw new AppError(
      'File storage is temporarily unavailable. Please try again later.',
      500,
      ERROR_CODES.UPLOAD_FAILED
    );
  }

  const region = process.env.AWS_REGION.trim();
  const bucket = process.env.S3_BUCKET.trim();
  const signature = `${region}:${bucket}`;

  if (!cachedClient || cachedConfigSignature !== signature) {
    cachedClient = new S3Client({
      region,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID.trim(),
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY.trim(),
      },
    });
    cachedConfigSignature = signature;
  }

  return cachedClient;
};

const buildChatObjectKey = (userId, ext = '') =>
  `${S3_KEY_PREFIX}chat/${userId.toString()}/${crypto.randomUUID()}${ext}`;

const buildAvatarObjectKey = (userId, ext = '') =>
  `${S3_KEY_PREFIX}avatars/${userId.toString()}/${crypto.randomUUID()}${ext}`;

const buildGroupAvatarObjectKey = (targetId, ext = '') =>
  `${S3_KEY_PREFIX}groups/${targetId.toString()}/${crypto.randomUUID()}${ext}`;

const buildStatusObjectKey = (userId, ext = '') =>
  `${S3_KEY_PREFIX}statuses/${userId.toString()}/${crypto.randomUUID()}${ext}`;

const buildChannelPhotoObjectKey = (channelId, ext = '') =>
  `${S3_KEY_PREFIX}channels/${channelId.toString()}/photo-${crypto.randomUUID()}${ext}`;

const buildChannelPostObjectKey = (channelId, ext = '') =>
  `${S3_KEY_PREFIX}channels/${channelId.toString()}/posts/${crypto.randomUUID()}${ext}`;

/**
 * Uploads an in-memory Buffer to the private S3 bucket using PutObjectCommand.
 */
const uploadBufferToS3 = async ({ key, buffer, contentType }) => {
  const client = getS3Client();
  const bucket = process.env.S3_BUCKET.trim();

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );
    return { key };
  } catch (error) {
    console.error('AWS S3 upload error:', {
      name: error?.name,
      message: error?.message,
    });
    throw new AppError(
      'Could not upload your file right now. Please try again.',
      502,
      ERROR_CODES.UPLOAD_FAILED
    );
  }
};

/**
 * Generates a short-lived presigned GET URL (default 1 hour) for a private S3 object.
 */
const getPresignedGetUrl = async (key, { expiresIn = PRESIGNED_URL_TTL_SECONDS } = {}) => {
  if (!key || typeof key !== 'string' || !isS3Configured()) {
    return '';
  }

  try {
    const client = getS3Client();
    const bucket = process.env.S3_BUCKET.trim();
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
    });
    return await getSignedUrl(client, command, { expiresIn });
  } catch (error) {
    console.error('AWS S3 presign error:', {
      name: error?.name,
      message: error?.message,
    });
    return '';
  }
};

/**
 * Copies an existing private S3 object to a new key (used when forwarding files so deletes remain independent).
 */
const copyObjectInS3 = async (sourceKey, destinationKey, contentType = '') => {
  if (!sourceKey || !destinationKey || !isS3Configured()) {
    throw new AppError(
      'File storage is temporarily unavailable. Please try again later.',
      500,
      ERROR_CODES.UPLOAD_FAILED
    );
  }

  const client = getS3Client();
  const bucket = process.env.S3_BUCKET.trim();
  const encodedSource = `${bucket}/${sourceKey
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}`;

  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: encodedSource,
        Key: destinationKey,
        ...(contentType ? { ContentType: contentType, MetadataDirective: 'REPLACE' } : {}),
      })
    );
    return { key: destinationKey };
  } catch (error) {
    console.error('AWS S3 copy error:', {
      name: error?.name,
      message: error?.message,
    });
    throw new AppError(
      'Could not forward this file right now. Please try again.',
      502,
      ERROR_CODES.UPLOAD_FAILED
    );
  }
};

/**
 * Deletes an object from the private S3 bucket using DeleteObjectCommand.
 */
const deleteObjectFromS3 = async (key) => {
  if (!key || typeof key !== 'string' || !isS3Configured()) {
    return null;
  }

  const client = getS3Client();
  const bucket = process.env.S3_BUCKET.trim();
  return client.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    })
  );
};

module.exports = {
  S3_KEY_PREFIX,
  PRESIGNED_URL_TTL_SECONDS,
  getMissingS3Vars,
  isS3Configured,
  logS3StartupStatus,
  buildChatObjectKey,
  buildAvatarObjectKey,
  buildGroupAvatarObjectKey,
  buildStatusObjectKey,
  buildChannelPhotoObjectKey,
  buildChannelPostObjectKey,
  uploadBufferToS3,
  getPresignedGetUrl,
  copyObjectInS3,
  deleteObjectFromS3,
};
