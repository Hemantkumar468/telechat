const crypto = require('crypto');
const mongoose = require('mongoose');
const Channel = require('../models/Channel');
const Follow = require('../models/Follow');
const ChannelPost = require('../models/ChannelPost');
const Block = require('../models/Block');
const MediaCleanupJob = require('../models/MediaCleanupJob');
const {
  PRESIGNED_URL_TTL_SECONDS,
  deleteObjectFromS3,
  getPresignedGetUrl,
  isS3Configured,
} = require('../config/s3');
const { getBlockedUserIdsFor } = require('./relationship');
const { hydrateAvatarUrls } = require('./s3Media');
const { AppError, ERROR_CODES, defaultCodeForStatus } = require('./AppError');

const DEFAULT_CHANNEL_EMOJIS = ['👍', '❤️', '🔥', '😂', '😮', '😢', '👏', '🎉'];
const INVITE_TOKEN_FALLBACK_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

const createHttpError = (statusCode, message, code) =>
  new AppError(message, statusCode, code || defaultCodeForStatus(statusCode));

const getChannelRoomName = (channelId) => `channel:${channelId.toString()}`;

const generateInviteToken = () => crypto.randomBytes(24).toString('base64url');

const isValidInviteToken = (token) => {
  if (typeof token !== 'string') return false;
  const regex = Channel.INVITE_TOKEN_REGEX || INVITE_TOKEN_FALLBACK_REGEX;
  return regex.test(token.trim());
};

const getIdStr = (val) => {
  if (!val) return '';
  if (val._id) return val._id.toString();
  return val.toString();
};

const normalizeSlugInput = (rawSlug) => {
  if (typeof rawSlug !== 'string') return '';
  return rawSlug
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
};

const buildUniqueSlugFromName = async (name) => {
  const base = normalizeSlugInput(name) || 'channel';
  const safeStem = base.slice(0, 30).replace(/-+$/g, '') || 'channel';

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const candidate = `${safeStem}-${suffix}`.slice(0, 40);
    if (candidate.length >= 3) {
      const taken = await Channel.exists({ slug: candidate });
      if (!taken) return candidate;
    }
  }

  return `ch-${crypto.randomBytes(5).toString('hex')}`;
};

/**
 * Loads a Channel by ObjectId or unique slug; throws 404 when missing.
 */
const resolveChannelByIdOrSlug = async (idOrSlug) => {
  const raw = typeof idOrSlug === 'string' ? idOrSlug.trim() : '';
  if (!raw) {
    throw createHttpError(404, 'Channel not found.', ERROR_CODES.NOT_FOUND);
  }

  let channel = null;
  if (mongoose.Types.ObjectId.isValid(raw)) {
    channel = await Channel.findById(raw);
  }
  if (!channel) {
    channel = await Channel.findOne({ slug: raw.toLowerCase() });
  }

  if (!channel) {
    throw createHttpError(404, 'Channel not found.', ERROR_CODES.NOT_FOUND);
  }

  return channel;
};

/**
 * Returns the acting role of userId in channelDoc: 'owner' | 'admin' | 'none'.
 */
const getChannelRole = (channelDoc, userId) => {
  if (!channelDoc || !userId) return 'none';
  const uid = userId.toString();
  if (getIdStr(channelDoc.owner) === uid) return 'owner';
  if (
    Array.isArray(channelDoc.admins) &&
    channelDoc.admins.some((a) => getIdStr(a) === uid)
  ) {
    return 'admin';
  }
  return 'none';
};

/**
 * Enforces that no block exists in either direction between userId and the channel owner.
 */
const assertNotBlockedFromChannel = async (channelDoc, userId) => {
  const uid = userId.toString();
  const ownerId = getIdStr(channelDoc.owner);
  if (!ownerId || ownerId === uid) return;

  const block = await Block.findOne({
    $or: [
      { blocker: userId, blocked: ownerId },
      { blocker: ownerId, blocked: userId },
    ],
  }).lean();

  if (block) {
    throw createHttpError(
      403,
      'You cannot access or follow this channel.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
};

const assertChannelOwner = async (idOrSlug, userId) => {
  const channel = await resolveChannelByIdOrSlug(idOrSlug);
  if (getChannelRole(channel, userId) !== 'owner') {
    throw createHttpError(
      403,
      'Only the channel owner can make this change.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return { channel };
};

const assertChannelAdmin = async (idOrSlug, userId) => {
  const channel = await resolveChannelByIdOrSlug(idOrSlug);
  const role = getChannelRole(channel, userId);
  if (role !== 'owner' && role !== 'admin') {
    throw createHttpError(
      403,
      'Only channel admins can make this change.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return { channel, role };
};

const assertCanReadChannel = async (channelDoc, userId) => {
  await assertNotBlockedFromChannel(channelDoc, userId);
  const role = getChannelRole(channelDoc, userId);
  const follow = await Follow.findOne({
    channel: channelDoc._id,
    user: userId,
  }).lean();

  const isAdminOrOwner = role === 'owner' || role === 'admin';
  if (channelDoc.visibility === 'private' && !isAdminOrOwner && !follow) {
    throw createHttpError(
      403,
      'This channel is private. You need an invite link to view it.',
      ERROR_CODES.NOT_ALLOWED
    );
  }

  return {
    follow,
    role,
    isAdminOrOwner,
    isFollowing: Boolean(follow),
  };
};

const assertCanReactOrVote = async (channelDoc, userId) => {
  const ctx = await assertCanReadChannel(channelDoc, userId);
  if (!ctx.isAdminOrOwner && !ctx.isFollowing) {
    throw createHttpError(
      403,
      'Follow this channel to react to posts.',
      ERROR_CODES.NOT_ALLOWED
    );
  }
  return ctx;
};

/**
 * Formats a Channel safely for a specific viewer without leaking internal keys or private invite tokens.
 */
const sanitizeChannelForViewer = (
  channelDoc,
  viewerId,
  { followDoc = null, unreadCount = 0, lastPost = null } = {}
) => {
  if (!channelDoc) return null;
  const plain =
    typeof channelDoc.toObject === 'function' ? channelDoc.toObject() : { ...channelDoc };

  const adminRole = viewerId ? getChannelRole(plain, viewerId) : 'none';
  const isAdminOrOwner = adminRole === 'owner' || adminRole === 'admin';
  const isFollowing = Boolean(followDoc);
  const myRole =
    adminRole !== 'none' ? adminRole : isFollowing ? 'follower' : null;

  const sanitized = {
    _id: plain._id.toString(),
    name: plain.name,
    description: plain.description || '',
    photo: plain.photoKey ? '' : plain.photo || '',
    ...(plain.photoKey ? { _photoKey: plain.photoKey } : {}),
    slug: plain.slug,
    visibility: plain.visibility || 'public',
    ownerId: getIdStr(plain.owner),
    followersCount: Math.max(0, Number(plain.followersCount) || 0),
    myRole,
    isOwner: adminRole === 'owner',
    isAdmin: isAdminOrOwner,
    canPost: isAdminOrOwner,
    isFollowing,
    isMuted: Boolean(followDoc?.mutedAt),
    mutedAt: followDoc?.mutedAt || null,
    unreadCount: Math.max(0, Number(unreadCount) || 0),
    createdAt: plain.createdAt,
  };

  if (lastPost) {
    sanitized.lastPost = lastPost;
  }

  // Regular followers cannot view/rotate private invite links; public links use slug
  if (isAdminOrOwner || plain.visibility === 'public') {
    sanitized.inviteToken = plain.inviteToken || '';
  }

  return sanitized;
};

const sanitizeReactionsForViewer = (reactions = [], viewerId = null) => {
  const viewerIdStr = viewerId ? viewerId.toString() : '';
  return (Array.isArray(reactions) ? reactions : [])
    .filter((r) => Number(r?.count) > 0 && typeof r.emoji === 'string' && r.emoji)
    .map((r) => ({
      emoji: r.emoji,
      count: Number(r.count) || 0,
      ...(viewerIdStr
        ? {
            reactedByMe: Array.isArray(r.users)
              ? r.users.some((u) => getIdStr(u) === viewerIdStr)
              : false,
          }
        : {}),
    }));
};

const presignChannelPostKeys = async (posts = []) => {
  const uniqueKeys = Array.from(
    new Set(
      posts
        .map((p) => p?.mediaKey)
        .filter((k) => typeof k === 'string' && k.length > 0)
    )
  );
  const map = new Map();
  if (uniqueKeys.length === 0) return map;

  await Promise.all(
    uniqueKeys.map(async (key) => {
      const url = await getPresignedGetUrl(key);
      map.set(key, url || '');
    })
  );
  return map;
};

const formatChannelPostForViewer = (
  postDoc,
  viewerId,
  { presignedUrl = undefined, canDelete = false } = {}
) => {
  if (!postDoc) return null;
  const plain = typeof postDoc.toObject === 'function' ? postDoc.toObject() : { ...postDoc };
  const viewerIdStr = viewerId ? viewerId.toString() : '';
  const hasMedia = ['image', 'video', 'file'].includes(plain.type);
  const mediaUrl = hasMedia ? presignedUrl || '' : '';

  let pollPayload;
  if (plain.type === 'poll' && plain.poll) {
    const options = (plain.poll.options || []).map((opt) => {
      const voters = Array.isArray(opt.voters) ? opt.voters : [];
      return {
        id: opt.id,
        text: opt.text,
        count: voters.length,
        votedByMe: viewerIdStr
          ? voters.some((uid) => getIdStr(uid) === viewerIdStr)
          : false,
      };
    });
    const totalVotes = options.reduce((sum, opt) => sum + opt.count, 0);
    pollPayload = {
      question: plain.poll.question,
      totalVotes,
      options,
    };
  }

  return {
    _id: plain._id.toString(),
    channelId: getIdStr(plain.channel),
    type: plain.type,
    content: plain.content || '',
    mediaName: plain.mediaName || '',
    mediaSize: plain.mediaSize || 0,
    mediaMimeType: plain.mediaMimeType || '',
    mediaDuration: plain.mediaDuration || 0,
    mediaUrl,
    mediaExpiresAt:
      hasMedia && mediaUrl ? Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000 : 0,
    unavailable: hasMedia ? !mediaUrl : false,
    ...(pollPayload ? { poll: pollPayload } : {}),
    reactions: sanitizeReactionsForViewer(plain.reactions, viewerIdStr),
    viewsCount: Math.max(0, Number(plain.viewsCount) || 0),
    createdBy: getIdStr(plain.createdBy),
    createdAt: plain.createdAt,
    canDelete: Boolean(canDelete),
  };
};

const deleteS3KeysWithRetryQueue = async (keys = [], sourceId = null) => {
  const uniqueKeys = Array.from(
    new Set(keys.filter((k) => typeof k === 'string' && k.trim().length > 0))
  );
  if (uniqueKeys.length === 0) return 0;

  let deletedCount = 0;
  await Promise.all(
    uniqueKeys.map(async (key) => {
      let ok = false;
      if (isS3Configured()) {
        try {
          await deleteObjectFromS3(key);
          ok = true;
          deletedCount += 1;
        } catch (err) {
          console.error('Channel S3 delete error:', err?.name || 'Error');
        }
      }
      if (!ok) {
        await MediaCleanupJob.findOneAndUpdate(
          { key },
          {
            $set: {
              sourceType: 'channel',
              sourceId,
              expiresAt: new Date(),
              status: 'pending_delete',
            },
            $setOnInsert: { key, attempts: 0 },
          },
          { upsert: true }
        ).catch(() => {});
      }
    })
  );

  return deletedCount;
};

/**
 * Permanently deletes a channel, all its posts, all follow records, and all S3 files,
 * then emits "channel:deleted" and evicts connected follower sockets from the room.
 */
const permanentlyDeleteChannelResources = async ({
  channel,
  io = null,
  deletedByUser = null,
}) => {
  const channelId = channel._id;
  const channelIdStr = channelId.toString();
  const roomName = getChannelRoomName(channelIdStr);

  const mediaPosts = await ChannelPost.find({
    channel: channelId,
    mediaKey: { $ne: '' },
  })
    .select('mediaKey')
    .lean();

  const keysToDelete = [];
  if (channel.photoKey) keysToDelete.push(channel.photoKey);
  mediaPosts.forEach((p) => {
    if (p.mediaKey) keysToDelete.push(p.mediaKey);
  });

  const followerRows = await Follow.find({ channel: channelId })
    .select('user')
    .lean();

  await Promise.all([
    Channel.deleteOne({ _id: channelId }),
    ChannelPost.deleteMany({ channel: channelId }),
    Follow.deleteMany({ channel: channelId }),
  ]);

  const deletedS3KeysCount = await deleteS3KeysWithRetryQueue(keysToDelete, channelId);

  if (io) {
    const payload = {
      channelId: channelIdStr,
      deletedBy: deletedByUser?._id?.toString?.() || null,
      deletedByName: deletedByUser?.name || '',
    };
    io.to(roomName).emit('channel:deleted', payload);
    followerRows.forEach((f) => {
      if (f?.user) {
        io.to(f.user.toString()).emit('channel:deleted', payload);
      }
    });
    await io.in(roomName).socketsLeave(roomName);
  }

  return {
    deletedChannelId: channelIdStr,
    deletedS3KeysCount,
  };
};

/**
 * Removes any Follow / admin memberships where a block now exists between a channel's
 * owner/admin and a follower, updating counts and disconnecting socket rooms immediately.
 */
const removeBlockedChannelFollowsBetweenUsers = async (io, userIdA, userIdB) => {
  if (!userIdA || !userIdB) return;

  const [channelsOwnedByA, channelsOwnedByB] = await Promise.all([
    Channel.find({ owner: userIdA }).select('_id').lean(),
    Channel.find({ owner: userIdB }).select('_id').lean(),
  ]);

  const tasks = [];
  const detachUserFromChannels = async (targetUserId, channelDocs) => {
    for (const ch of channelDocs) {
      const cid = ch._id;
      const roomName = getChannelRoomName(cid);
      const removed = await Follow.findOneAndDelete({
        channel: cid,
        user: targetUserId,
      });
      await Channel.updateOne(
        { _id: cid },
        {
          $pull: { admins: targetUserId },
          ...(removed ? { $inc: { followersCount: -1 } } : {}),
        }
      );
      if (removed) {
        await Channel.updateOne(
          { _id: cid, followersCount: { $lt: 1 } },
          { $set: { followersCount: 1 } }
        );
      }
      if (io) {
        await io.in(targetUserId.toString()).socketsLeave(roomName);
        io.to(targetUserId.toString()).emit('channel:unfollowed', {
          channelId: cid.toString(),
          reason: 'blocked',
        });
      }
    }
  };

  if (channelsOwnedByA.length > 0) {
    tasks.push(detachUserFromChannels(userIdB, channelsOwnedByA));
  }
  if (channelsOwnedByB.length > 0) {
    tasks.push(detachUserFromChannels(userIdA, channelsOwnedByB));
  }

  await Promise.all(tasks);
};

/**
 * Validates an emoji reaction string cleanly without HTML or multi-word abuse.
 */
const validateReactionEmoji = (rawEmoji) => {
  if (typeof rawEmoji !== 'string') {
    throw createHttpError(
      400,
      'Please pick an emoji reaction.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  const trimmed = rawEmoji.trim();
  if (!trimmed || trimmed.length > 16 || /[<>\s]/.test(trimmed)) {
    throw createHttpError(
      400,
      'Please pick a valid emoji reaction.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  if (!DEFAULT_CHANNEL_EMOJIS.includes(trimmed) && !/\p{Extended_Pictographic}/u.test(trimmed)) {
    throw createHttpError(
      400,
      'Please pick a valid emoji reaction.',
      ERROR_CODES.VALIDATION_ERROR
    );
  }
  return trimmed;
};

module.exports = {
  DEFAULT_CHANNEL_EMOJIS,
  getChannelRoomName,
  generateInviteToken,
  isValidInviteToken,
  normalizeSlugInput,
  buildUniqueSlugFromName,
  resolveChannelByIdOrSlug,
  getChannelRole,
  assertNotBlockedFromChannel,
  assertChannelOwner,
  assertChannelAdmin,
  assertCanReadChannel,
  assertCanReactOrVote,
  sanitizeChannelForViewer,
  sanitizeReactionsForViewer,
  presignChannelPostKeys,
  formatChannelPostForViewer,
  deleteS3KeysWithRetryQueue,
  permanentlyDeleteChannelResources,
  removeBlockedChannelFollowsBetweenUsers,
  validateReactionEmoji,
  hydrateChannelMedia: hydrateAvatarUrls,
};
