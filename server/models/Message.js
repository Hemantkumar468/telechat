const mongoose = require('mongoose');

const fileMetadataSchema = new mongoose.Schema(
  {
    key: { type: String, default: '' },
    name: { type: String, default: '' },
    size: { type: Number, default: 0 },
    mimeType: { type: String, default: '' },
    duration: { type: Number, default: 0 },
  },
  { _id: false }
);

const callMetaSchema = new mongoose.Schema(
  {
    callId: { type: mongoose.Schema.Types.ObjectId, ref: 'Call' },
    callerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    calleeId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    type: { type: String, enum: ['audio', 'video'], default: 'audio' },
    callType: { type: String, enum: ['audio', 'video'], default: 'audio' },
    status: { type: String, default: '' },
    duration: { type: Number, default: 0 },
    startedAt: { type: Date, default: null },
  },
  { _id: false }
);

const statusReplySchema = new mongoose.Schema(
  {
    statusId: { type: mongoose.Schema.Types.ObjectId, ref: 'Status' },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    ownerName: { type: String, default: '', trim: true, maxlength: 80 },
    type: { type: String, enum: ['text', 'image', 'video'], default: 'text' },
    text: { type: String, default: '', trim: true, maxlength: 200 },
    caption: { type: String, default: '', trim: true, maxlength: 200 },
    backgroundColor: { type: String, default: '' },
    mediaKey: { type: String, default: '' },
    mediaMimeType: { type: String, default: '' },
  },
  { _id: false }
);

const receiptEntrySchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    at: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema({
  sender: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  // Either receiver (1-to-1) OR group (group chat) must be set, never both
  receiver: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: undefined,
    required: [
      function requireReceiverOrGroup() {
        return !this.group;
      },
      'Message must target either a receiver or a group',
    ],
    validate: {
      validator: function validateNoGroupWithReceiver() {
        return !(this.receiver && this.group);
      },
      message: 'Message cannot have both receiver and group',
    },
  },
  group: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Group',
    default: undefined,
    required: [
      function requireGroupOrReceiver() {
        return !this.receiver;
      },
      'Message must target either a receiver or a group',
    ],
    validate: {
      validator: function validateNoReceiverWithGroup() {
        return !(this.receiver && this.group);
      },
      message: 'Message cannot have both receiver and group',
    },
  },
  type: {
    type: String,
    enum: ['text', 'image', 'video', 'document', 'audio', 'system'],
    default: 'text',
  },
  text: {
    type: String,
    default: '',
    trim: true,
    maxlength: 4000,
  },
  file: {
    type: fileMetadataSchema,
    default: undefined,
  },
  callMeta: {
    type: callMetaSchema,
    default: undefined,
  },
  statusReply: {
    type: statusReplySchema,
    default: undefined,
  },
  duration: {
    type: Number,
    default: 0,
    min: 0,
    max: 300,
  },
  seen: {
    type: Boolean,
    default: false,
  },
  replyTo: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Message',
    default: null,
  },
  mentions: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  forwarded: {
    type: Boolean,
    default: false,
  },
  deliveredTo: {
    type: [receiptEntrySchema],
    default: [],
  },
  seenBy: {
    type: [receiptEntrySchema],
    default: [],
  },
  deletedFor: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  ],
  deletedForEveryone: {
    type: Boolean,
    default: false,
  },
  deletedAt: {
    type: Date,
    default: null,
  },
  deletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Enforce valid content for the message type (runs on validate() / save())
messageSchema.pre('validate', function validateMessageContent(next) {
  if (this.type === 'text' || this.type === 'system') {
    if (!this.text || !this.text.trim()) {
      return next(new Error(`Message text is required for ${this.type} messages`));
    }
  } else if (!this.file || !this.file.key) {
    return next(new Error('File metadata (key) is required for media messages'));
  }
  return next();
});

// Indexes for 1-to-1 chats, shared media, and group chats
messageSchema.index({ sender: 1, receiver: 1, createdAt: -1, _id: -1 });
messageSchema.index({ receiver: 1, sender: 1, createdAt: -1, _id: -1 });
messageSchema.index({ receiver: 1, sender: 1, seen: 1 });
messageSchema.index({ sender: 1, receiver: 1, type: 1, createdAt: -1 });
messageSchema.index({ group: 1, createdAt: -1, _id: -1 });
messageSchema.index({ group: 1, type: 1, createdAt: -1 });

module.exports = mongoose.model('Message', messageSchema);
