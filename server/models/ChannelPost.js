const mongoose = require('mongoose');

const CHANNEL_POST_TYPES = ['text', 'image', 'video', 'file', 'poll'];
const MAX_POST_CONTENT_LENGTH = 4000;
const MAX_POLL_OPTIONS = 10;

const reactionBucketSchema = new mongoose.Schema(
  {
    emoji: {
      type: String,
      required: true,
      trim: true,
      maxlength: 16,
    },
    count: {
      type: Number,
      default: 0,
      min: 0,
    },
    users: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
  },
  { _id: false }
);

const pollOptionSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    voters: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
  },
  { _id: false }
);

const pollDataSchema = new mongoose.Schema(
  {
    question: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },
    options: {
      type: [pollOptionSchema],
      default: [],
      validate: {
        validator: (opts) =>
          !Array.isArray(opts) || (opts.length >= 2 && opts.length <= MAX_POLL_OPTIONS),
        message: `Polls must have between 2 and ${MAX_POLL_OPTIONS} options`,
      },
    },
  },
  { _id: false }
);

const channelPostSchema = new mongoose.Schema({
  channel: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Channel',
    required: true,
  },
  type: {
    type: String,
    enum: CHANNEL_POST_TYPES,
    default: 'text',
    required: true,
  },
  content: {
    type: String,
    default: '',
    trim: true,
    maxlength: MAX_POST_CONTENT_LENGTH,
  },
  mediaKey: {
    type: String,
    default: '',
    trim: true,
  },
  mediaName: {
    type: String,
    default: '',
    trim: true,
  },
  mediaSize: {
    type: Number,
    default: 0,
    min: 0,
  },
  mediaMimeType: {
    type: String,
    default: '',
    trim: true,
  },
  mediaDuration: {
    type: Number,
    default: 0,
    min: 0,
  },
  poll: {
    type: pollDataSchema,
    default: undefined,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  reactions: {
    type: [reactionBucketSchema],
    default: [],
  },
  viewsCount: {
    type: Number,
    default: 0,
    min: 0,
  },
  viewedBy: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

channelPostSchema.pre('validate', function validateChannelPost(next) {
  if (this.type === 'text') {
    if (!this.content || !this.content.trim()) {
      return next(new Error('Post content is required for text posts'));
    }
  } else if (this.type === 'poll') {
    if (!this.poll || !this.poll.question || !Array.isArray(this.poll.options) || this.poll.options.length < 2) {
      return next(new Error('Poll question and at least 2 options are required'));
    }
  } else if (!this.mediaKey || !this.mediaKey.trim()) {
    return next(new Error('Media key is required for media and file posts'));
  }
  return next();
});

channelPostSchema.index({ channel: 1, createdAt: -1, _id: -1 });

const ChannelPost = mongoose.model('ChannelPost', channelPostSchema);
ChannelPost.CHANNEL_POST_TYPES = CHANNEL_POST_TYPES;
ChannelPost.MAX_POST_CONTENT_LENGTH = MAX_POST_CONTENT_LENGTH;
ChannelPost.MAX_POLL_OPTIONS = MAX_POLL_OPTIONS;

module.exports = ChannelPost;
