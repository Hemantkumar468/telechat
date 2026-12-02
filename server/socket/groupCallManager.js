const mongoose = require('mongoose');
const Call = require('../models/Call');
const Group = require('../models/Group');
const User = require('../models/User');
const { formatUserForViewer } = require('../utils/privacy');
const { hydrateAvatarUrls } = require('../utils/s3Media');
const { createSystemMessageAndEmit } = require('../utils/groupHelpers');
const { sendIncomingCallPushNotification } = require('../utils/webPush');
const { ERROR_CODES } = require('../utils/AppError');
const callRegistry = require('./callRegistry');

const GROUP_RING_TIMEOUT_MS = 30000;
const GROUP_DISCONNECT_GRACE_MS = 8000;
const MAX_GROUP_CALL_PARTICIPANTS = 8;
const CALL_TYPES = new Set(['audio', 'video']);
const MAX_SDP_BYTES = 64 * 1024;

// Active in-memory group calls keyed by callId, groupId, and participant userId
const groupCallsById = new Map(); // callId -> session
const groupCallByGroupId = new Map(); // groupId -> callId
const userActiveGroupCall = new Map(); // userId -> callId
const pendingGroupCallStarts = new Set(); // groupId lock during setup

const isValidObjectId = (id) =>
  typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

const emitGroupCallError = (socket, ack, code, message) => {
  const payload = {
    success: false,
    code: code || ERROR_CODES.SERVER_ERROR,
    message: message || 'Could not complete the group call right now.',
  };
  socket.emit('group:call:error', payload);
  if (typeof ack === 'function') ack(payload);
  return payload;
};

const formatDurationShort = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

const buildGroupCallEndText = (type, status, duration) => {
  const isVideo = type === 'video';
  const kindWord = isVideo ? 'video' : 'voice';
  const KindWord = isVideo ? 'Video' : 'Voice';

  if (status === 'completed' || status === 'answered') {
    return `${KindWord} call, ${formatDurationShort(duration)}`;
  }
  if (status === 'declined' || status === 'rejected') {
    return 'Declined call';
  }
  if (status === 'cancelled') {
    return 'Cancelled call';
  }
  return `Missed ${kindWord} call`;
};

const buildGroupSummary = async (groupDoc) => {
  const summary = {
    _id: groupDoc._id.toString(),
    name: groupDoc.name || 'Group',
    avatar: groupDoc.avatar || '',
    avatarUrl: '',
  };
  await hydrateAvatarUrls(summary);
  return summary;
};

const buildParticipantSummary = async (userId) => {
  const userDoc = await User.findById(userId).select('-__v').lean();
  const summary = userDoc
    ? formatUserForViewer(userDoc, { isContact: true, isBlocked: false })
    : { _id: String(userId), name: 'TeleChat User', avatar: '' };
  await hydrateAvatarUrls(summary);
  return summary;
};

const serializeParticipant = (p) => ({
  _id: p.userId,
  userId: p.userId,
  name: p.userSummary?.name || 'TeleChat User',
  avatar: p.userSummary?.avatar || '',
  avatarUrl: p.userSummary?.avatarUrl || '',
  email: p.userSummary?.email || '',
  username: p.userSummary?.username || '',
  audioMuted: Boolean(p.audioMuted),
  videoOff: Boolean(p.videoOff),
  joinedAt: p.joinedAt,
});

const serializeGroupCall = (session) => {
  if (!session) return null;
  return {
    callId: session.callId,
    groupId: session.groupId,
    isGroup: true,
    group: session.groupSummary,
    type: session.type,
    callerId: session.callerId,
    caller: session.callerSummary,
    status: session.status,
    startedAt: session.startedAt,
    connectedAt: session.connectedAt || null,
    expiresAt: session.expiresAt || null,
    participantCount: session.participants.size,
    participants: Array.from(session.participants.values()).map(serializeParticipant),
  };
};

const getLiveGroupMemberIds = async (groupId, fallbackIds = []) => {
  try {
    const groupDoc = await Group.findById(groupId).select('members').lean();
    if (groupDoc?.members) {
      return groupDoc.members.map((m) => (m.user?._id || m.user).toString());
    }
  } catch {
    // Fall back to known member IDs if group was just deleted
  }
  return Array.isArray(fallbackIds) ? fallbackIds : [];
};

const broadcastGroupCallState = async (io, groupId, sessionOrNull, fallbackMemberIds = []) => {
  if (!io || !groupId) return;
  const memberIds = await getLiveGroupMemberIds(groupId, fallbackMemberIds);
  const serialized = sessionOrNull ? serializeGroupCall(sessionOrNull) : null;
  const payload = { groupId: String(groupId), activeCall: serialized };
  memberIds.forEach((uid) => {
    io.to(uid).emit('group:call:state', payload);
  });
};

const clearParticipantTimers = (participant) => {
  if (participant?.disconnectTimer) {
    clearTimeout(participant.disconnectTimer);
    participant.disconnectTimer = null;
  }
};

const clearSessionTimers = (session) => {
  if (!session) return;
  if (session.ringTimer) {
    clearTimeout(session.ringTimer);
    session.ringTimer = null;
  }
  session.participants.forEach((p) => clearParticipantTimers(p));
};

const clearGroupCallLocks = (session) => {
  if (!session) return;
  clearSessionTimers(session);
  groupCallsById.delete(session.callId);
  if (groupCallByGroupId.get(session.groupId) === session.callId) {
    groupCallByGroupId.delete(session.groupId);
  }
  session.participants.forEach((_, uid) => {
    if (userActiveGroupCall.get(uid) === session.callId) {
      userActiveGroupCall.delete(uid);
    }
    callRegistry.clearGroupCallBusy(uid, session.callId);
  });
};

const finalizeGroupCallSession = async (
  io,
  session,
  {
    status = 'completed',
    endReason = 'normal',
    endedBy = null,
    eventName = 'group:call:ended',
    skipSystemMessage = false,
  } = {}
) => {
  if (!session || session.finalized) return null;
  session.finalized = true;

  const participantIds = Array.from(session.participants.keys());
  const notifyUserIds = new Set([
    ...participantIds,
    ...Array.from(session.invitedUserIds || []),
    session.callerId,
  ]);

  clearGroupCallLocks(session);

  const endedAt = new Date();
  const duration =
    session.everConnected && session.connectedAt
      ? Math.max(0, Math.round((endedAt.getTime() - session.connectedAt.getTime()) / 1000))
      : 0;
  const persistedStatus = session.everConnected
    ? 'answered'
    : status === 'missed'
    ? 'missed'
    : status === 'declined'
    ? 'declined'
    : 'cancelled';

  try {
    await Call.findByIdAndUpdate(session.callId, {
      $set: {
        status: persistedStatus,
        endReason: endReason || '',
        answeredAt: session.connectedAt || null,
        endedAt,
        duration,
      },
    });
  } catch (err) {
    console.error('Failed to persist ended group call:', err.message);
  }

  const historySummary = {
    _id: session.callId,
    callId: session.callId,
    isGroup: true,
    groupId: session.groupId,
    group: session.groupSummary,
    partner: session.groupSummary,
    callerId: session.callerId,
    caller: session.callerSummary,
    type: session.type,
    status: persistedStatus,
    endReason: endReason || '',
    startedAt: session.startedAt,
    answeredAt: session.connectedAt || null,
    endedAt,
    duration,
  };

  const payload = {
    callId: session.callId,
    groupId: session.groupId,
    type: session.type,
    status: persistedStatus,
    reason: endReason,
    endedBy: endedBy || null,
    duration,
    call: historySummary,
  };

  const historyRecipients = new Set([
    ...notifyUserIds,
    ...(Array.isArray(session.memberIds) ? session.memberIds : []),
  ]);

  if (io) {
    notifyUserIds.forEach((uid) => {
      io.to(uid).emit(eventName, payload);
      io.to(uid).emit('group:call:handled', {
        callId: session.callId,
        groupId: session.groupId,
      });
    });

    historyRecipients.forEach((uid) => {
      io.to(uid).emit('call:history:new', { call: historySummary });
    });

    await broadcastGroupCallState(io, session.groupId, null, session.memberIds);
  }

  if (!skipSystemMessage) {
    try {
      const text = buildGroupCallEndText(session.type, persistedStatus, duration);
      await createSystemMessageAndEmit(io, session.groupId, session.callerId, text, {
        callMeta: {
          callId: session.callId,
          callerId: session.callerId,
          type: session.type,
          callType: session.type,
          status: persistedStatus,
          duration,
          startedAt: session.startedAt,
        },
        createdAt: endedAt,
        seen: persistedStatus !== 'missed',
      });
    } catch (err) {
      console.error('Failed to persist group call end message:', err.message);
    }
  }

  return payload;
};

const removeParticipantFromGroupCall = async (
  io,
  session,
  targetUserId,
  { reason = 'left', emitToRemovedUser = false } = {}
) => {
  if (!session || session.finalized) return;
  const uid = String(targetUserId);
  const participant = session.participants.get(uid);
  if (!participant) return;

  clearParticipantTimers(participant);
  session.participants.delete(uid);

  if (userActiveGroupCall.get(uid) === session.callId) {
    userActiveGroupCall.delete(uid);
  }
  callRegistry.clearGroupCallBusy(uid, session.callId);

  if (emitToRemovedUser && io) {
    io.to(uid).emit('group:call:ended', {
      callId: session.callId,
      groupId: session.groupId,
      type: session.type,
      status: session.everConnected ? 'completed' : 'cancelled',
      reason,
      endedBy: uid,
      duration: 0,
    });
  }

  // If caller cancels before anyone joins, or last user leaves a 0-participant room
  if (session.participants.size === 0) {
    await finalizeGroupCallSession(io, session, {
      status: session.everConnected ? 'completed' : 'cancelled',
      endReason: reason === 'disconnect' ? 'disconnect' : 'cancelled',
      endedBy: uid,
      eventName: session.everConnected ? 'group:call:ended' : 'group:call:cancelled',
    });
    return;
  }

  // If the call was ongoing and only 1 person remains alone, end the call cleanly
  if (session.everConnected && session.participants.size <= 1) {
    await finalizeGroupCallSession(io, session, {
      status: 'completed',
      endReason: reason === 'disconnect' ? 'disconnect' : 'normal',
      endedBy: uid,
      eventName: 'group:call:ended',
    });
    return;
  }

  // Otherwise 2+ participants remain: tell peers this participant left and sync group state
  if (io) {
    const leavePayload = {
      callId: session.callId,
      groupId: session.groupId,
      userId: uid,
      reason,
      participantCount: session.participants.size,
    };
    session.participants.forEach((p) => {
      if (p.socketId) {
        io.to(p.socketId).emit('group:call:participant-left', leavePayload);
      }
    });
    await broadcastGroupCallState(io, session.groupId, session, session.memberIds);
  }
};

/**
 * Syncs ongoing/ringing group calls to a user's socket right after connection.
 */
const handleGroupCallSocketReconnect = async (io, socket) => {
  const userId = socket?.userId;
  if (!userId) return;

  try {
    const groups = await Group.find({ 'members.user': userId }).select('_id').lean();
    for (const g of groups) {
      const gid = g._id.toString();
      const activeCallId = groupCallByGroupId.get(gid);
      if (!activeCallId) continue;
      const session = groupCallsById.get(activeCallId);
      if (!session || session.finalized) continue;

      const existingParticipant = session.participants.get(userId);
      if (existingParticipant?.disconnectTimer) {
        clearTimeout(existingParticipant.disconnectTimer);
        existingParticipant.disconnectTimer = null;
      }

      const serialized = serializeGroupCall(session);
      io.to(socket.id).emit('group:call:state', {
        groupId: gid,
        activeCall: serialized,
      });

      if (
        session.status === 'ringing' &&
        session.callerId !== userId &&
        !existingParticipant &&
        !session.declinedUserIds.has(userId) &&
        !callRegistry.isUserBusyInAnyCall(userId) &&
        session.expiresAt > Date.now()
      ) {
        const remainingMs = Math.max(0, session.expiresAt - Date.now());
        session.invitedUserIds.add(userId);
        io.to(socket.id).emit('group:call:incoming', {
          ...serialized,
          remainingMs,
        });

        // Notify caller's device right away so status flips from Calling to Ringing + ringback
        const callerEntry = session.participants.get(session.callerId);
        io.to(callerEntry?.socketId || session.callerId).emit('group:call:ringing', {
          ...serialized,
          ringingMemberCount: session.invitedUserIds.size,
          remainingMs,
        });
      }
    }
  } catch (err) {
    console.error('Group call reconnect sync error:', err.message);
  }
};

/**
 * Registers all group voice & video call Socket.io handlers for an authenticated socket.
 */
const registerGroupCallHandlers = (io, socket, { isUserOnline }) => {
  const userId = socket.userId;

  handleGroupCallSocketReconnect(io, socket).catch(() => {});

  // 0. Check if a group currently has an active call
  socket.on('group:call:active', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const groupId = typeof payload?.groupId === 'string' ? payload.groupId.trim() : '';
      if (!isValidObjectId(groupId)) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.VALIDATION_ERROR,
          'Please choose a valid group.'
        );
      }

      const isMember = await Group.exists({ _id: groupId, 'members.user': userId });
      if (!isMember) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.FORBIDDEN,
          'You must be a member of this group.'
        );
      }

      const activeCallId = groupCallByGroupId.get(groupId);
      const session = activeCallId ? groupCallsById.get(activeCallId) : null;

      return ack({
        success: true,
        activeCall: session && !session.finalized ? serializeGroupCall(session) : null,
      });
    } catch (err) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        err.message || 'Could not check active group call.'
      );
    }
  });

  // 1. Start a new group call (or join smoothly if one is already live in this group)
  socket.on('group:call:start', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    const groupId = typeof payload?.groupId === 'string' ? payload.groupId.trim() : '';
    const type = CALL_TYPES.has(payload?.type) ? payload.type : '';

    if (!isValidObjectId(groupId)) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.VALIDATION_ERROR,
        'Choose a valid group to call.'
      );
    }

    if (!type) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.VALIDATION_ERROR,
        'Please pick voice or video call.'
      );
    }

    if (pendingGroupCallStarts.has(groupId)) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.CONFLICT,
        'Starting the group call. Please wait a moment.'
      );
    }

    pendingGroupCallStarts.add(groupId);

    try {
      const groupDoc = await Group.findOne({ _id: groupId, 'members.user': userId })
        .select('name avatar avatarKey members')
        .lean();

      if (!groupDoc) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.FORBIDDEN,
          'You are not a member of this group.'
        );
      }

      const memberIds = (groupDoc.members || []).map((m) =>
        (m.user?._id || m.user).toString()
      );
      if (memberIds.length < 2) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.VALIDATION_ERROR,
          'Add at least one more member to start a group call.'
        );
      }

      // Check if user is busy in a DIFFERENT call
      const existingGroupCallId = groupCallByGroupId.get(groupId);
      const userBusyGroupCallId = userActiveGroupCall.get(userId);
      const busyInOneToOne = callRegistry.isUserBusyInOneToOneCall(userId);

      if (
        busyInOneToOne ||
        (userBusyGroupCallId && userBusyGroupCallId !== existingGroupCallId)
      ) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.CONFLICT,
          'You are already on another call.'
        );
      }

      // If an active call already exists in this group, join that ongoing call directly
      if (existingGroupCallId) {
        const existingSession = groupCallsById.get(existingGroupCallId);
        if (existingSession && !existingSession.finalized) {
          if (
            !existingSession.participants.has(userId) &&
            existingSession.participants.size >= MAX_GROUP_CALL_PARTICIPANTS
          ) {
            return emitGroupCallError(
              socket,
              ack,
              ERROR_CODES.CONFLICT,
              `Group calls support up to ${MAX_GROUP_CALL_PARTICIPANTS} people at once.`
            );
          }

          const joinerSummary = await buildParticipantSummary(userId);
          const wasFirstConnect = !existingSession.everConnected;
          existingSession.memberIds = memberIds;
          existingSession.everConnected = true;
          existingSession.status = 'ongoing';
          if (!existingSession.connectedAt) existingSession.connectedAt = new Date();
          if (wasFirstConnect) {
            Call.findByIdAndUpdate(existingSession.callId, {
              $set: {
                status: 'ongoing',
                answeredAt: existingSession.connectedAt,
              },
            }).catch(() => {});
          }
          if (existingSession.ringTimer) {
            clearTimeout(existingSession.ringTimer);
            existingSession.ringTimer = null;
          }
          existingSession.declinedUserIds.delete(userId);

          const prevEntry = existingSession.participants.get(userId);
          if (prevEntry) clearParticipantTimers(prevEntry);

          const participantRecord = {
            userId,
            socketId: socket.id,
            userSummary: joinerSummary,
            audioMuted: false,
            videoOff: existingSession.type !== 'video',
            joinedAt: new Date(),
            disconnectTimer: null,
          };
          existingSession.participants.set(userId, participantRecord);
          userActiveGroupCall.set(userId, existingSession.callId);
          callRegistry.setGroupCallBusy(userId, existingSession.callId);

          const joinPayload = {
            callId: existingSession.callId,
            groupId,
            userId,
            participant: serializeParticipant(participantRecord),
            connectedAt: existingSession.connectedAt,
            rejoined: Boolean(prevEntry),
          };
          existingSession.participants.forEach((p, pid) => {
            if (pid !== userId && p.socketId) {
              io.to(p.socketId).emit('group:call:participant-joined', joinPayload);
            }
          });

          const serializedExisting = serializeGroupCall(existingSession);
          await broadcastGroupCallState(io, groupId, existingSession, memberIds);

          return ack({
            success: true,
            joinedExisting: true,
            call: serializedExisting,
          });
        }
      }

      const [groupSummary, callerSummary] = await Promise.all([
        buildGroupSummary(groupDoc),
        buildParticipantSummary(userId),
      ]);

      const startedAt = new Date();
      const expiresAt = startedAt.getTime() + GROUP_RING_TIMEOUT_MS;
      const callDoc = await Call.create({
        caller: userId,
        callee: null,
        group: groupId,
        participants: memberIds,
        type,
        status: 'ringing',
        startedAt,
      });
      const callId = callDoc._id.toString();

      const session = {
        callId,
        groupId,
        groupSummary,
        memberIds,
        type,
        callerId: userId,
        callerSummary,
        status: 'ringing',
        startedAt,
        expiresAt,
        connectedAt: null,
        everConnected: false,
        finalized: false,
        participants: new Map(),
        invitedUserIds: new Set(),
        declinedUserIds: new Set(),
        ringTimer: null,
      };

      const callerParticipant = {
        userId,
        socketId: socket.id,
        userSummary: callerSummary,
        audioMuted: false,
        videoOff: type !== 'video',
        joinedAt: startedAt,
        disconnectTimer: null,
      };

      session.participants.set(userId, callerParticipant);
      groupCallsById.set(callId, session);
      groupCallByGroupId.set(groupId, callId);
      userActiveGroupCall.set(userId, callId);
      callRegistry.setGroupCallBusy(userId, callId);

      // Ring timeout if nobody else answers within 30 seconds
      session.ringTimer = setTimeout(async () => {
        const liveSession = groupCallsById.get(callId);
        if (!liveSession || liveSession.finalized || liveSession.everConnected) return;

        await finalizeGroupCallSession(io, liveSession, {
          status: 'missed',
          endReason: 'timeout',
          endedBy: userId,
          eventName: 'group:call:missed',
        });
      }, GROUP_RING_TIMEOUT_MS);

      const serialized = serializeGroupCall(session);
      const otherMemberIds = memberIds.filter((mid) => mid !== userId);

      // Determine which online members can be rung right now
      let ringingMemberCount = 0;
      for (const mid of otherMemberIds) {
        if (callRegistry.isUserBusyInAnyCall(mid)) continue;

        let memberReachable = isUserOnline(mid);
        if (!memberReachable) {
          try {
            const roomSockets = await io.in(mid).fetchSockets();
            memberReachable = Array.isArray(roomSockets) && roomSockets.length > 0;
          } catch {
            memberReachable = false;
          }
        }

        if (memberReachable) {
          ringingMemberCount += 1;
          session.invitedUserIds.add(mid);
          io.to(mid).emit('group:call:incoming', {
            ...serialized,
            remainingMs: GROUP_RING_TIMEOUT_MS,
          });
        } else {
          // Offline / background member: send Web Push notification if subscribed
          sendIncomingCallPushNotification({
            calleeId: mid,
            callerId: userId,
            callerName: callerSummary?.name || socket.user?.name,
            groupId,
            groupName: groupSummary?.name || groupDoc.name,
            callType: type,
            callId,
            missed: false,
          }).catch(() => {});
        }
      }

      io.to(socket.id).emit('group:call:ringing', {
        ...serialized,
        ringingMemberCount,
        remainingMs: GROUP_RING_TIMEOUT_MS,
      });

      await broadcastGroupCallState(io, groupId, session, memberIds);

      return ack({
        success: true,
        joinedExisting: false,
        ringingMemberCount,
        call: serialized,
      });
    } catch (error) {
      console.error('Socket group:call:start error:', error.message);
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not start the group call right now.'
      );
    } finally {
      pendingGroupCallStarts.delete(groupId);
    }
  });

  // 2. Join an incoming or ongoing group call
  socket.on('group:call:join', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const requestedCallId = typeof payload?.callId === 'string' ? payload.callId.trim() : '';
      const requestedGroupId = typeof payload?.groupId === 'string' ? payload.groupId.trim() : '';

      let session = requestedCallId ? groupCallsById.get(requestedCallId) : null;
      if (!session && isValidObjectId(requestedGroupId)) {
        const mappedId = groupCallByGroupId.get(requestedGroupId);
        if (mappedId) session = groupCallsById.get(mappedId);
      }

      if (!session || session.finalized) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.NOT_FOUND,
          'This group call has already ended.'
        );
      }

      const groupDoc = await Group.findOne({ _id: session.groupId, 'members.user': userId })
        .select('members')
        .lean();

      if (!groupDoc) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.FORBIDDEN,
          'You are no longer a member of this group.'
        );
      }

      const memberIds = (groupDoc.members || []).map((m) =>
        (m.user?._id || m.user).toString()
      );
      session.memberIds = memberIds;

      const currentBusyGroupCallId = userActiveGroupCall.get(userId);
      if (
        callRegistry.isUserBusyInOneToOneCall(userId) ||
        (currentBusyGroupCallId && currentBusyGroupCallId !== session.callId)
      ) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.CONFLICT,
          'You are already on another call.'
        );
      }

      const existingEntry = session.participants.get(userId);
      if (!existingEntry && session.participants.size >= MAX_GROUP_CALL_PARTICIPANTS) {
        return emitGroupCallError(
          socket,
          ack,
          ERROR_CODES.CONFLICT,
          `Group calls support up to ${MAX_GROUP_CALL_PARTICIPANTS} people at once.`
        );
      }

      const joinerSummary = existingEntry?.userSummary || (await buildParticipantSummary(userId));

      const wasFirstConnect = !session.everConnected;
      session.everConnected = true;
      session.status = 'ongoing';
      if (!session.connectedAt) session.connectedAt = new Date();
      if (wasFirstConnect) {
        Call.findByIdAndUpdate(session.callId, {
          $set: {
            status: 'ongoing',
            answeredAt: session.connectedAt,
          },
        }).catch(() => {});
      }
      if (session.ringTimer) {
        clearTimeout(session.ringTimer);
        session.ringTimer = null;
      }
      session.declinedUserIds.delete(userId);

      if (existingEntry) {
        clearParticipantTimers(existingEntry);
      }

      const participantRecord = {
        userId,
        socketId: socket.id,
        userSummary: joinerSummary,
        audioMuted: false,
        videoOff: session.type !== 'video',
        joinedAt: existingEntry?.joinedAt || new Date(),
        disconnectTimer: null,
      };
      session.participants.set(userId, participantRecord);
      userActiveGroupCall.set(userId, session.callId);
      callRegistry.setGroupCallBusy(userId, session.callId);

      const joinPayload = {
        callId: session.callId,
        groupId: session.groupId,
        userId,
        participant: serializeParticipant(participantRecord),
        connectedAt: session.connectedAt,
        rejoined: Boolean(existingEntry),
      };

      session.participants.forEach((p, pid) => {
        if (pid !== userId && p.socketId) {
          io.to(p.socketId).emit('group:call:participant-joined', joinPayload);
        }
      });

      // Dismiss incoming ring modal on any other open tabs of this user
      socket.to(userId).emit('group:call:handled', {
        callId: session.callId,
        groupId: session.groupId,
      });

      await broadcastGroupCallState(io, session.groupId, session, memberIds);

      return ack({
        success: true,
        call: serializeGroupCall(session),
      });
    } catch (error) {
      console.error('Socket group:call:join error:', error.message);
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not join the group call.'
      );
    }
  });

  // 3. Decline an incoming group call ring
  socket.on('group:call:decline', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const callId = typeof payload?.callId === 'string' ? payload.callId.trim() : '';
      const session = groupCallsById.get(callId);
      if (!session || session.finalized) {
        return ack({ success: true });
      }

      session.declinedUserIds.add(userId);
      session.invitedUserIds.delete(userId);

      io.to(userId).emit('group:call:handled', {
        callId: session.callId,
        groupId: session.groupId,
      });

      // If call hasn't connected yet and nobody else is still being rung, end early cleanly
      if (
        !session.everConnected &&
        session.participants.size <= 1 &&
        session.invitedUserIds.size === 0
      ) {
        await finalizeGroupCallSession(io, session, {
          status: 'declined',
          endReason: 'declined',
          endedBy: userId,
          eventName: 'group:call:ended',
        });
      }

      return ack({ success: true });
    } catch (error) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not decline group call.'
      );
    }
  });

  // 4. Leave or cancel a group call
  socket.on('group:call:leave', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const requestedCallId = typeof payload?.callId === 'string' ? payload.callId.trim() : '';
      const session =
        groupCallsById.get(requestedCallId) ||
        groupCallsById.get(userActiveGroupCall.get(userId));

      if (!session || session.finalized) {
        return ack({ success: true });
      }

      const reason = typeof payload?.reason === 'string' ? payload.reason : 'left';
      await removeParticipantFromGroupCall(io, session, userId, {
        reason,
        emitToRemovedUser: false,
      });

      return ack({ success: true });
    } catch (error) {
      return emitGroupCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not leave the group call.'
      );
    }
  });

  // 5. Mesh WebRTC SDP offer relay between two joined participants in the same group call
  socket.on('group:call:offer', (payload) => {
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const toUserId = typeof payload?.toUserId === 'string' ? payload.toUserId : '';
    const sdp = payload?.sdp;
    const session = groupCallsById.get(callId);

    if (!session || session.finalized) return;
    if (!session.participants.has(userId) || !session.participants.has(toUserId) || toUserId === userId) {
      return;
    }
    if (!sdp || typeof sdp !== 'object' || typeof sdp.sdp !== 'string') return;
    if (sdp.sdp.length > MAX_SDP_BYTES) return;

    const target = session.participants.get(toUserId);
    if (!target?.socketId) return;

    io.to(target.socketId).emit('group:call:offer', {
      callId,
      groupId: session.groupId,
      fromUserId: userId,
      sdp,
      iceRestart: Boolean(payload?.iceRestart),
    });
  });

  // 6. Mesh WebRTC SDP answer relay
  socket.on('group:call:answer', (payload) => {
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const toUserId = typeof payload?.toUserId === 'string' ? payload.toUserId : '';
    const sdp = payload?.sdp;
    const session = groupCallsById.get(callId);

    if (!session || session.finalized) return;
    if (!session.participants.has(userId) || !session.participants.has(toUserId) || toUserId === userId) {
      return;
    }
    if (!sdp || typeof sdp !== 'object' || typeof sdp.sdp !== 'string') return;
    if (sdp.sdp.length > MAX_SDP_BYTES) return;

    const target = session.participants.get(toUserId);
    if (!target?.socketId) return;

    io.to(target.socketId).emit('group:call:answer', {
      callId,
      groupId: session.groupId,
      fromUserId: userId,
      sdp,
    });
  });

  // 7. Mesh WebRTC ICE candidate relay
  socket.on('group:call:ice-candidate', (payload) => {
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const toUserId = typeof payload?.toUserId === 'string' ? payload.toUserId : '';
    const candidate = payload?.candidate;
    const session = groupCallsById.get(callId);

    if (!session || session.finalized) return;
    if (!session.participants.has(userId) || !session.participants.has(toUserId) || toUserId === userId) {
      return;
    }
    if (!candidate || typeof candidate !== 'object' || typeof candidate.candidate !== 'string') return;

    const target = session.participants.get(toUserId);
    if (!target?.socketId) return;

    io.to(target.socketId).emit('group:call:ice-candidate', {
      callId,
      groupId: session.groupId,
      fromUserId: userId,
      candidate,
    });
  });

  // 8. Live mic mute / camera toggle broadcast inside a group call
  socket.on('group:call:media-state', (payload) => {
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const session = groupCallsById.get(callId);
    if (!session || session.finalized) return;

    const participant = session.participants.get(userId);
    if (!participant) return;

    const audioMuted = Boolean(payload?.audioMuted);
    const videoOff = Boolean(payload?.videoOff);
    participant.audioMuted = audioMuted;
    participant.videoOff = videoOff;

    session.participants.forEach((p, pid) => {
      if (pid !== userId && p.socketId) {
        io.to(p.socketId).emit('group:call:media-state', {
          callId,
          groupId: session.groupId,
          userId,
          audioMuted,
          videoOff,
        });
      }
    });
  });
};

/**
 * Cleans up a disconnected participant cleanly after a brief reconnect grace window.
 */
const handleGroupCallSocketDisconnect = async (io, socket, { isUserOnline }) => {
  const userId = socket?.userId;
  if (!userId) return;

  const callId = userActiveGroupCall.get(userId);
  if (!callId) return;

  const session = groupCallsById.get(callId);
  if (!session || session.finalized) return;

  const participant = session.participants.get(userId);
  if (!participant || participant.socketId !== socket.id) return;

  clearParticipantTimers(participant);
  participant.disconnectTimer = setTimeout(async () => {
    const liveSession = groupCallsById.get(callId);
    if (!liveSession || liveSession.finalized) return;

    const liveParticipant = liveSession.participants.get(userId);
    if (!liveParticipant) return;
    if (liveParticipant.socketId !== socket.id && isUserOnline(userId)) return;

    await removeParticipantFromGroupCall(io, liveSession, userId, {
      reason: 'disconnect',
      emitToRemovedUser: false,
    });
  }, GROUP_DISCONNECT_GRACE_MS);
};

/**
 * Ejects a member from any active call in a group when they leave or are removed.
 */
const evictMemberFromGroupCall = async (io, groupId, userId, reason = 'removed') => {
  if (!groupId || !userId) return;
  const gid = String(groupId);
  const uid = String(userId);
  const callId = groupCallByGroupId.get(gid);
  if (!callId) return;

  const session = groupCallsById.get(callId);
  if (!session || session.finalized) return;

  if (session.invitedUserIds.has(uid)) {
    session.invitedUserIds.delete(uid);
    if (io) {
      io.to(uid).emit('group:call:handled', { callId, groupId: gid });
    }
  }

  if (session.participants.has(uid)) {
    await removeParticipantFromGroupCall(io, session, uid, {
      reason,
      emitToRemovedUser: true,
    });
  }
};

/**
 * Immediately terminates an active group call when a group is permanently deleted.
 */
const endGroupCallForDeletedGroup = async (io, groupId) => {
  if (!groupId) return;
  const gid = String(groupId);
  const callId = groupCallByGroupId.get(gid);
  if (!callId) return;

  const session = groupCallsById.get(callId);
  if (!session || session.finalized) return;

  await finalizeGroupCallSession(io, session, {
    status: session.everConnected ? 'completed' : 'cancelled',
    endReason: 'group_deleted',
    eventName: 'group:call:ended',
    skipSystemMessage: true,
  });
};

module.exports = {
  GROUP_RING_TIMEOUT_MS,
  MAX_GROUP_CALL_PARTICIPANTS,
  registerGroupCallHandlers,
  handleGroupCallSocketDisconnect,
  handleGroupCallSocketReconnect,
  evictMemberFromGroupCall,
  endGroupCallForDeletedGroup,
};
