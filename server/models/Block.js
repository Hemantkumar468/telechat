const mongoose = require('mongoose');

const blockSchema = new mongoose.Schema({
  blocker: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  blocked: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Prevent duplicate block records for the same (blocker, blocked) pair
blockSchema.index({ blocker: 1, blocked: 1 }, { unique: true });
// Speed up reverse lookups ("who blocked me?")
blockSchema.index({ blocked: 1, blocker: 1 });

module.exports = mongoose.model('Block', blockSchema);
