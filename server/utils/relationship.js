const Connection = require('../models/Connection');
const Block = require('../models/Block');

/**
 * Checks whether either user has blocked the other.
 * Returns the matching Block document (lean) or null.
 */
const getBlockBetween = (userIdA, userIdB) =>
  Block.findOne({
    $or: [
      { blocker: userIdA, blocked: userIdB },
      { blocker: userIdB, blocked: userIdA },
    ],
  }).lean();

/**
 * Returns all user IDs excluded from discovery/contacts for a user
 * (both users I blocked and users who blocked me).
 */
const getBlockedUserIdsFor = async (userId) => {
  const [myBlocks, blocksAgainstMe] = await Promise.all([
    Block.find({ blocker: userId }).select('blocked').lean(),
    Block.find({ blocked: userId }).select('blocker').lean(),
  ]);

  const idSet = new Set();
  myBlocks.forEach((b) => idSet.add(b.blocked.toString()));
  blocksAgainstMe.forEach((b) => idSet.add(b.blocker.toString()));

  return Array.from(idSet);
};

/**
 * Ensures two users have an "accepted" Connection and NO Block in either direction.
 * Throws an Error with statusCode = 403 if chatting is not allowed.
 */
const assertCanChat = async (userIdA, userIdB) => {
  const pairKey = Connection.buildPairKey(userIdA, userIdB);

  const [block, connection] = await Promise.all([
    getBlockBetween(userIdA, userIdB),
    Connection.findOne({ pairKey }).lean(),
  ]);

  if (block) {
    const error = new Error('Messaging is unavailable because a block exists');
    error.statusCode = 403;
    throw error;
  }

  if (!connection || connection.status !== 'accepted') {
    const error = new Error('You can only message accepted contacts');
    error.statusCode = 403;
    throw error;
  }

  return connection;
};

/**
 * Non-throwing wrapper for Socket.io checks (e.g. typing indicators).
 */
const canUsersChat = async (userIdA, userIdB) => {
  try {
    await assertCanChat(userIdA, userIdB);
    return { allowed: true };
  } catch (error) {
    return {
      allowed: false,
      statusCode: error.statusCode || 403,
      message: error.message,
    };
  }
};

module.exports = {
  getBlockBetween,
  getBlockedUserIdsFor,
  assertCanChat,
  canUsersChat,
};
