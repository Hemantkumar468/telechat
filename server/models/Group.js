const mongoose = require('mongoose');

const MAX_GROUP_MEMBERS = 256;
const MAX_GROUP_NAME_LENGTH = 50;
const MAX_GROUP_DESCRIPTION_LENGTH = 250;
const MAX_PINNED_MESSAGES = 3;
const INVITE_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

const pinnedMessageSchema = new mongoose.Schema(
  {
    message: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Message',
      required: true,
    },
    pinnedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    pinnedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const joinRequestSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    requestedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const groupMemberSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    role: {
      type: String,
      enum: ['admin', 'member'],
      default: 'member',
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const groupSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    minlength: 1,
    maxlength: MAX_GROUP_NAME_LENGTH,
  },
  description: {
    type: String,
    default: '',
    trim: true,
    maxlength: MAX_GROUP_DESCRIPTION_LENGTH,
  },
  avatar: {
    type: String,
    default: '',
    trim: true,
    maxlength: 500,
  },
  avatarKey: {
    type: String,
    default: '',
  },
  settings: {
    onlyAdminsCanMessage: {
      type: Boolean,
      default: false,
    },
    onlyAdminsCanEditInfo: {
      type: Boolean,
      default: false,
    },
    onlyAdminsCanPin: {
      type: Boolean,
      default: false,
    },
    requireAdminApproval: {
      type: Boolean,
      default: false,
    },
  },
  pinnedMessages: {
    type: [pinnedMessageSchema],
    default: [],
    validate: {
      validator: (arr) => !Array.isArray(arr) || arr.length <= MAX_PINNED_MESSAGES,
      message: `A group can have at most ${MAX_PINNED_MESSAGES} pinned messages`,
    },
  },
  inviteCode: {
    type: String,
    trim: true,
    default: undefined,
  },
  inviteEnabled: {
    type: Boolean,
    default: false,
  },
  inviteUpdatedAt: {
    type: Date,
    default: null,
  },
  joinRequests: {
    type: [joinRequestSchema],
    default: [],
  },
  members: {
    type: [groupMemberSchema],
    validate: [
      {
        validator: (arr) => Array.isArray(arr) && arr.length >= 1 && arr.length <= MAX_GROUP_MEMBERS,
        message: `Group must have between 1 and ${MAX_GROUP_MEMBERS} members`,
      },
      {
        validator: (arr) => {
          const ids = arr.map((m) => m.user && m.user.toString());
          return new Set(ids).size === ids.length;
        },
        message: 'Duplicate users are not allowed in group members',
      },
    ],
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Speed up finding all groups for a user on socket connect and GET /api/groups
groupSchema.index({ 'members.user': 1 });
// Fast unique lookup for active invite links (skips docs without inviteCode)
groupSchema.index({ inviteCode: 1 }, { unique: true, sparse: true });

const Group = mongoose.model('Group', groupSchema);
Group.MAX_GROUP_MEMBERS = MAX_GROUP_MEMBERS;
Group.MAX_GROUP_NAME_LENGTH = MAX_GROUP_NAME_LENGTH;
Group.MAX_GROUP_DESCRIPTION_LENGTH = MAX_GROUP_DESCRIPTION_LENGTH;
Group.MAX_PINNED_MESSAGES = MAX_PINNED_MESSAGES;
Group.INVITE_TOKEN_REGEX = INVITE_TOKEN_REGEX;

module.exports = Group;
