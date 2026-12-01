const mongoose = require('mongoose');

/**
 * Generates an order-independent key for a pair of users so that
 * A -> B and B -> A map to the exact same pairKey.
 */
const buildPairKey = (userIdA, userIdB) =>
  [userIdA.toString(), userIdB.toString()].sort().join(':');

const connectionSchema = new mongoose.Schema({
  requester: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  recipient: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  status: {
    type: String,
    enum: ['pending', 'accepted', 'rejected'],
    default: 'pending',
  },
  // Canonical sorted user-pair key guarantees only one Connection document
  // can ever exist between any two users (in either direction).
  pairKey: {
    type: String,
    required: true,
    unique: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Automatically populate pairKey before Mongoose runs schema validation
connectionSchema.pre('validate', function setPairKey(next) {
  if (this.requester && this.recipient) {
    this.pairKey = buildPairKey(this.requester, this.recipient);
  }
  next();
});

// Unique compound index on (requester, recipient) plus lookup indexes for incoming/outgoing queries
connectionSchema.index({ requester: 1, recipient: 1 }, { unique: true });
connectionSchema.index({ recipient: 1, status: 1, createdAt: -1 });
connectionSchema.index({ requester: 1, status: 1, createdAt: -1 });

const Connection = mongoose.model('Connection', connectionSchema);
Connection.buildPairKey = buildPairKey;

module.exports = Connection;
