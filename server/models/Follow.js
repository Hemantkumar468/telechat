const mongoose = require('mongoose');

const followSchema = new mongoose.Schema({
  channel: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Channel',
    required: true,
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  mutedAt: {
    type: Date,
    default: null,
  },
  lastReadAt: {
    type: Date,
    default: Date.now,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

followSchema.index({ channel: 1, user: 1 }, { unique: true });
followSchema.index({ user: 1, createdAt: -1 });
followSchema.index({ channel: 1, createdAt: -1 });

module.exports = mongoose.model('Follow', followSchema);
