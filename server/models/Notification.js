const mongoose = require('mongoose');

const NOTIFICATION_TYPES = [
  'request',
  'request_accepted',
  'missed_call',
  'incoming_call',
];

const NOTIFICATION_ACTION_STATUSES = ['', 'accepted', 'rejected', 'cancelled'];
const NOTIFICATION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const notificationSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  type: {
    type: String,
    enum: NOTIFICATION_TYPES,
    required: true,
  },
  actor: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  refId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
  },
  callType: {
    type: String,
    enum: ['audio', 'video', ''],
    default: '',
  },
  actionStatus: {
    type: String,
    enum: NOTIFICATION_ACTION_STATUSES,
    default: '',
  },
  read: {
    type: Boolean,
    default: false,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

notificationSchema.index({ user: 1, createdAt: -1 });
notificationSchema.index({ user: 1, read: 1, createdAt: -1 });
notificationSchema.index({ user: 1, type: 1, refId: 1 });
notificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: NOTIFICATION_TTL_SECONDS }
);

const Notification = mongoose.model('Notification', notificationSchema);
Notification.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
Notification.NOTIFICATION_TTL_SECONDS = NOTIFICATION_TTL_SECONDS;

module.exports = Notification;
