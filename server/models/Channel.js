const mongoose = require('mongoose');

const MAX_CHANNEL_NAME_LENGTH = 60;
const MAX_CHANNEL_DESCRIPTION_LENGTH = 300;
const CHANNEL_VISIBILITY_MODES = ['public', 'private'];
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const INVITE_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

const channelSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    minlength: 1,
    maxlength: MAX_CHANNEL_NAME_LENGTH,
  },
  description: {
    type: String,
    default: '',
    trim: true,
    maxlength: MAX_CHANNEL_DESCRIPTION_LENGTH,
  },
  photo: {
    type: String,
    default: '',
    trim: true,
    maxlength: 500,
  },
  photoKey: {
    type: String,
    default: '',
    trim: true,
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  admins: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  slug: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    minlength: 3,
    maxlength: 40,
  },
  visibility: {
    type: String,
    enum: CHANNEL_VISIBILITY_MODES,
    default: 'public',
  },
  inviteToken: {
    type: String,
    required: true,
    unique: true,
    trim: true,
  },
  followersCount: {
    type: Number,
    default: 1,
    min: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

channelSchema.index({ visibility: 1, followersCount: -1, createdAt: -1 });
channelSchema.index({ name: 1 });

const Channel = mongoose.model('Channel', channelSchema);
Channel.MAX_CHANNEL_NAME_LENGTH = MAX_CHANNEL_NAME_LENGTH;
Channel.MAX_CHANNEL_DESCRIPTION_LENGTH = MAX_CHANNEL_DESCRIPTION_LENGTH;
Channel.CHANNEL_VISIBILITY_MODES = CHANNEL_VISIBILITY_MODES;
Channel.SLUG_REGEX = SLUG_REGEX;
Channel.INVITE_TOKEN_REGEX = INVITE_TOKEN_REGEX;

module.exports = Channel;
