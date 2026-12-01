const mongoose = require('mongoose');

const MAX_GROUP_MEMBERS = 200;
const MAX_GROUP_NAME_LENGTH = 80;
const MAX_GROUP_DESCRIPTION_LENGTH = 300;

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

const Group = mongoose.model('Group', groupSchema);
Group.MAX_GROUP_MEMBERS = MAX_GROUP_MEMBERS;
Group.MAX_GROUP_NAME_LENGTH = MAX_GROUP_NAME_LENGTH;
Group.MAX_GROUP_DESCRIPTION_LENGTH = MAX_GROUP_DESCRIPTION_LENGTH;

module.exports = Group;
