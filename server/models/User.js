const mongoose = require('mongoose');

const PRIVACY_LEVELS = ['everyone', 'contacts', 'nobody'];
const STATUS_PRIVACY_LEVELS = ['contacts', 'selected', 'exceptWho'];

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 60,
  },
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  // Optional unique username; sparse index keeps old users without a username working
  username: {
    type: String,
    unique: true,
    sparse: true,
    lowercase: true,
    trim: true,
    minlength: 3,
    maxlength: 20,
    match: [
      /^[a-z0-9_]+$/,
      'Username can only contain lowercase letters, numbers, and underscores',
    ],
    default: undefined,
  },
  bio: {
    type: String,
    default: '',
    trim: true,
    maxlength: 150,
  },
  avatar: {
    type: String,
    default: '',
  },
  avatarKey: {
    type: String,
    default: '',
  },
  googleId: {
    type: String,
    required: true,
    unique: true,
  },
  lastSeen: {
    type: Date,
    default: Date.now,
  },
  mutedUsers: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  mutedGroups: [
    {
      _id: false,
      group: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Group',
        required: true,
      },
      mutedUntil: {
        type: Date,
        default: null,
      },
    },
  ],
  pushSubscriptions: {
    type: [
      {
        endpoint: { type: String, required: true },
        keys: {
          p256dh: { type: String, required: true },
          auth: { type: String, required: true },
        },
        userAgent: { type: String, default: '' },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
    select: false,
  },
  settings: {
    theme: {
      type: String,
      enum: ['light', 'dark', 'system'],
      default: 'dark',
    },
    notifications: {
      sound: { type: Boolean, default: true },
      preview: { type: Boolean, default: true },
    },
    privacy: {
      profilePhoto: {
        type: String,
        enum: PRIVACY_LEVELS,
        default: 'everyone',
      },
      bio: {
        type: String,
        enum: PRIVACY_LEVELS,
        default: 'everyone',
      },
      email: {
        type: String,
        enum: PRIVACY_LEVELS,
        default: 'contacts',
      },
      lastSeen: {
        type: String,
        enum: PRIVACY_LEVELS,
        default: 'everyone',
      },
      onlineStatus: {
        type: String,
        enum: PRIVACY_LEVELS,
        default: 'everyone',
      },
      whoCanMessageMe: {
        type: String,
        enum: ['everyone', 'contacts'],
        default: 'everyone',
      },
      statusPrivacy: {
        type: String,
        enum: STATUS_PRIVACY_LEVELS,
        default: 'contacts',
      },
      statusSelectedUsers: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      ],
      statusExceptUsers: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      ],
    },
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

userSchema.index({ name: 1 });

module.exports = mongoose.model('User', userSchema);
