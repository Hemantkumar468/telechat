const mongoose = require('mongoose');

const STATUS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const STATUS_TYPES = ['text', 'image', 'video'];
const STATUS_PRIVACY_MODES = ['contacts', 'selected', 'exceptWho'];

const viewerEntrySchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    viewedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const likeEntrySchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    likedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const statusSchema = new mongoose.Schema({
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  type: {
    type: String,
    enum: STATUS_TYPES,
    required: true,
  },
  text: {
    type: String,
    default: '',
    trim: true,
    maxlength: 700,
  },
  backgroundColor: {
    type: String,
    default: '#0f766e',
    trim: true,
    maxlength: 64,
  },
  mediaKey: {
    type: String,
    default: '',
    trim: true,
  },
  mediaMimeType: {
    type: String,
    default: '',
    trim: true,
  },
  mediaSize: {
    type: Number,
    default: 0,
    min: 0,
  },
  mediaDuration: {
    type: Number,
    default: 0,
    min: 0,
    max: 30,
  },
  caption: {
    type: String,
    default: '',
    trim: true,
    maxlength: 500,
  },
  privacy: {
    type: String,
    enum: STATUS_PRIVACY_MODES,
    default: 'contacts',
  },
  selectedUsers: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  exceptUsers: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  viewers: {
    type: [viewerEntrySchema],
    default: [],
  },
  likes: {
    type: [likeEntrySchema],
    default: [],
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  expiresAt: {
    type: Date,
    default: () => new Date(Date.now() + STATUS_TTL_MS),
    required: true,
  },
});

statusSchema.pre('validate', function validateStatusPayload(next) {
  if (this.type === 'text') {
    if (!this.text || !this.text.trim()) {
      return next(new Error('Status text is required for text statuses'));
    }
  } else if (!this.mediaKey || !this.mediaKey.trim()) {
    return next(new Error('Media key is required for image and video statuses'));
  }
  return next();
});

// MongoDB TTL auto-expiry at expiresAt (24 hours after creation)
statusSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
statusSchema.index({ owner: 1, expiresAt: 1, createdAt: -1 });
statusSchema.index({ expiresAt: 1, owner: 1 });

const Status = mongoose.model('Status', statusSchema);
Status.STATUS_TTL_MS = STATUS_TTL_MS;
Status.STATUS_TYPES = STATUS_TYPES;
Status.STATUS_PRIVACY_MODES = STATUS_PRIVACY_MODES;

module.exports = Status;
