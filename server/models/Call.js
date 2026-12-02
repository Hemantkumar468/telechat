const mongoose = require('mongoose');

const CALL_TYPES = ['audio', 'video'];
const CALL_STATUSES = [
  'ringing',
  'ongoing',
  'answered',
  'missed',
  'declined',
  'cancelled',
  'busy',
  'completed',
  'rejected',
  'failed',
];

const callSchema = new mongoose.Schema(
  {
    caller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    callee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      required: [
        function requireCalleeForDirectCall() {
          return !this.group;
        },
        'Callee is required for direct calls',
      ],
      index: true,
    },
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      default: null,
      index: true,
    },
    // Indexed array lets call history queries use a single fast $in/equality index scan
    participants: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'User',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: CALL_TYPES,
      required: true,
    },
    status: {
      type: String,
      enum: CALL_STATUSES,
      default: 'ringing',
      index: true,
    },
    endReason: {
      type: String,
      enum: [
        '',
        'normal',
        'timeout',
        'rejected',
        'cancelled',
        'busy',
        'unavailable',
        'disconnect',
        'blocked',
        'failed',
        'left',
        'declined',
        'group_deleted',
      ],
      default: '',
    },
    startedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    answeredAt: {
      type: Date,
      default: null,
    },
    endedAt: {
      type: Date,
      default: null,
    },
    duration: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  }
);

callSchema.pre('validate', function syncParticipants(next) {
  if (!this.group && this.caller && this.callee) {
    this.participants = [this.caller, this.callee];
  } else if (this.group) {
    const unique = new Map();
    if (this.caller) {
      unique.set(this.caller.toString(), this.caller);
    }
    if (Array.isArray(this.participants)) {
      this.participants.forEach((pid) => {
        if (pid) unique.set(pid.toString(), pid);
      });
    }
    this.participants = Array.from(unique.values());
  }
  next();
});

callSchema.index({ participants: 1, startedAt: -1 });

module.exports = mongoose.model('Call', callSchema);
module.exports.CALL_TYPES = CALL_TYPES;
module.exports.CALL_STATUSES = CALL_STATUSES;
