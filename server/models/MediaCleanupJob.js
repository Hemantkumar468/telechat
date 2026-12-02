const mongoose = require('mongoose');

/**
 * Tracks private S3 objects tied to expiring records (e.g. 24-hour statuses)
 * so the daily cleanup job can still remove S3 objects after MongoDB TTL
 * removes the parent document, or retry failed immediate deletes.
 */
const mediaCleanupJobSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
    trim: true,
  },
  sourceType: {
    type: String,
    enum: ['status', 'channel'],
    default: 'status',
  },
  sourceId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
  },
  expiresAt: {
    type: Date,
    required: true,
  },
  status: {
    type: String,
    enum: ['scheduled', 'pending_delete'],
    default: 'scheduled',
  },
  attempts: {
    type: Number,
    default: 0,
    min: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

mediaCleanupJobSchema.index({ status: 1, expiresAt: 1 });
mediaCleanupJobSchema.index({ expiresAt: 1 });

module.exports = mongoose.model('MediaCleanupJob', mediaCleanupJobSchema);
