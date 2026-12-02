const mongoose = require('mongoose');
const Call = require('../models/Call');
const Message = require('../models/Message');
const User = require('../models/User');
const { canUsersChat } = require('../utils/relationship');
const { formatUserForViewer } = require('../utils/privacy');
const { hydrateAvatarUrls } = require('../utils/s3Media');
const { sendIncomingCallPushNotification } = require('../utils/webPush');
const { createAndEmitNotification } = require('../utils/notificationHelpers');
const { ERROR_CODES } = require('../utils/AppError');
const callRegistry = require('./callRegistry');

// Single authoritative server ring timeout: 20 seconds
const RING_TIMEOUT_MS = 20000;
// Short grace period so transient socket reconnects do not drop ongoing calls
const DISCONNECT_GRACE_MS = 8000;
const CALL_TYPES = new Set(['audio', 'video']);
const MAX_SDP_BYTES = 64 * 1024;

// Active in-memory signaling state keyed cleanly by callId and userId
const activeCalls = new Map(); // callId -> session
const userActiveCall = new Map(); // userId -> callId
const pendingCallSetupUsers = new Set(); // guards concurrent call:start races

const emitCallError = (socket, ack, code, message) => {
  const payload = {
    success: false,
    code: code || ERROR_CODES.SERVER_ERROR,
    message: message || 'Could not complete the call right now.',
  };
  socket.emit('call:error', payload);
  if (typeof ack === 'function') ack(payload);
  return payload;
};

const isValidObjectId = (id) =>
  typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

const canUsersCall = async (callerId, calleeId) => {
  const check = await canUsersChat(callerId, calleeId);
  if (check.allowed) return { allowed: true };

  const message =
    check.message && check.message.includes('not available')
      ? 'This person is not available.'
      : 'You can only call people in your contacts.';

  return {
    allowed: false,
    code: check.code || ERROR_CODES.NOT_ALLOWED,
    message,
  };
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

const buildCallSystemMessageText = (type, status, duration) => {
  const isVideo = type === 'video';
  const kindWord = isVideo ? 'video' : 'voice';
  const KindWord = isVideo ? 'Video' : 'Voice';

  if (status === 'answered' || status === 'completed') {
    return `${KindWord} call, ${formatDurationShort(duration)}`;
  }
  if (status === 'declined' || status === 'rejected') {
    return 'Declined call';
  }
  if (status === 'cancelled') {
    return 'Cancelled call';
  }
  if (status === 'busy') {
    return 'Busy';
  }
  return `Missed ${kindWord} call`;
};

const clearSessionTimers = (session) => {
  if (!session) return;
  if (session.ringTimer) {
    clearTimeout(session.ringTimer);
    session.ringTimer = null;
  }
  if (session.callerDisconnectTimer) {
    clearTimeout(session.callerDisconnectTimer);
    session.callerDisconnectTimer = null;
  }
  if (session.calleeDisconnectTimer) {
    clearTimeout(session.calleeDisconnectTimer);
    session.calleeDisconnectTimer = null;
  }
};

const clearCallLocks = (session) => {
  if (!session) return;
  clearSessionTimers(session);
  activeCalls.delete(session.callId);
  if (userActiveCall.get(session.callerId) === session.callId) {
    userActiveCall.delete(session.callerId);
  }
  if (userActiveCall.get(session.calleeId) === session.callId) {
    userActiveCall.delete(session.calleeId);
  }
  callRegistry.clearOneToOneBusy(session.callerId, session.callId);
  callRegistry.clearOneToOneBusy(session.calleeId, session.callId);
};

const serializeCallDoc = (callDoc, callerSummary = null, calleeSummary = null) => ({
  _id: callDoc._id.toString(),
  callId: callDoc._id.toString(),
  callerId: callDoc.caller.toString(),
  calleeId: callDoc.callee.toString(),
  type: callDoc.type,
  status: callDoc.status,
  endReason: callDoc.endReason || '',
  startedAt: callDoc.startedAt,
  answeredAt: callDoc.answeredAt || null,
  endedAt: callDoc.endedAt || null,
  duration: callDoc.duration || 0,
  ...(callerSummary ? { caller: callerSummary } : {}),
  ...(calleeSummary ? { callee: calleeSummary } : {}),
});

const loadParticipantSummaries = async (callerId, calleeId) => {
  const [callerDoc, calleeDoc] = await Promise.all([
    User.findById(callerId).select('-__v').lean(),
    User.findById(calleeId).select('-__v').lean(),
  ]);

  const callerSummary = callerDoc
    ? formatUserForViewer(callerDoc, { isContact: true, isBlocked: false })
    : { _id: callerId, name: 'TeleChat User' };

  const calleeSummary = calleeDoc
    ? formatUserForViewer(calleeDoc, { isContact: true, isBlocked: false })
    : { _id: calleeId, name: 'TeleChat User' };

  await hydrateAvatarUrls([callerSummary, calleeSummary]);
  return { callerSummary, calleeSummary };
};

/**
 * Inserts a WhatsApp-style call log system message into the 1-to-1 chat
 * and emits it live to both participants (respecting contact/block rules).
 */
const createCallSystemMessageAndEmit = async (
  io,
  { callId, callerId, calleeId, type, status, duration = 0, startedAt, endedAt }
) => {
  try {
    const allowed = await canUsersChat(callerId, calleeId);
    if (!allowed.allowed) return null;

    const resolvedType = type === 'video' ? 'video' : 'audio';
    const text = buildCallSystemMessageText(resolvedType, status, duration);
    const createdDoc = await Message.create({
      sender: callerId,
      receiver: calleeId,
      type: 'system',
      text,
      callMeta: {
        callId,
        callerId,
        calleeId,
        type: resolvedType,
        callType: resolvedType,
        status,
        duration: Number(duration) || 0,
        startedAt: startedAt || new Date(),
      },
      seen: status === 'answered' || status === 'cancelled' || status === 'declined',
      createdAt: endedAt || new Date(),
    });

    const msgPayload = {
      _id: createdDoc._id.toString(),
      sender: callerId.toString(),
      receiver: calleeId.toString(),
      type: 'system',
      text: createdDoc.text,
      callMeta: {
        callId: String(callId),
        callerId: callerId.toString(),
        calleeId: calleeId.toString(),
        type: resolvedType,
        callType: resolvedType,
        status,
        duration: Number(duration) || 0,
        startedAt: startedAt || createdDoc.createdAt,
      },
      seen: createdDoc.seen,
      createdAt: createdDoc.createdAt,
    };

    io.to(callerId.toString()).emit('message:receive', msgPayload);
    io.to(calleeId.toString()).emit('message:receive', msgPayload);
    return msgPayload;
  } catch (err) {
    console.error('Failed to insert call system message:', err.message);
    return null;
  }
};

const finalizeCallSession = async (
  io,
  session,
  { status, endReason, endedBy = null, eventName = 'call:end' }
) => {
  if (!session || session.finalized) return null;
  session.finalized = true;
  clearCallLocks(session);

  const endedAt = new Date();
  const isAnswered = status === 'answered' || status === 'completed';
  const duration =
    isAnswered && session.answeredAt
      ? Math.max(0, Math.round((endedAt.getTime() - session.answeredAt.getTime()) / 1000))
      : 0;

  let updatedDoc = null;
  try {
    updatedDoc = await Call.findByIdAndUpdate(
      session.callId,
      {
        $set: {
          status,
          endReason: endReason || '',
          endedAt,
          duration,
        },
      },
      { new: true }
    ).lean();
  } catch (err) {
    console.error('Failed to persist ended call:', err.message);
  }

  const serialized = updatedDoc
    ? serializeCallDoc(updatedDoc, session.callerSummary, session.calleeSummary)
    : {
        _id: session.callId,
        callId: session.callId,
        callerId: session.callerId,
        calleeId: session.calleeId,
        type: session.type,
        status,
        endReason: endReason || '',
        startedAt: session.startedAt,
        answeredAt: session.answeredAt,
        endedAt,
        duration,
        caller: session.callerSummary,
        callee: session.calleeSummary,
      };

  const payload = {
    callId: session.callId,
    status,
    reason: endReason || 'normal',
    endedBy,
    duration,
    call: serialized,
  };

  io.to(session.callerId).emit(eventName, payload);
  io.to(session.calleeId).emit(eventName, payload);
  io.to(session.callerId).emit('call:history:new', { call: serialized });
  io.to(session.calleeId).emit('call:history:new', { call: serialized });

  await createCallSystemMessageAndEmit(io, {
    callId: session.callId,
    callerId: session.callerId,
    calleeId: session.calleeId,
    type: session.type,
    status,
    duration,
    startedAt: session.startedAt,
    endedAt,
  });

  if (status === 'missed' && endReason !== 'blocked') {
    await createAndEmitNotification(io, {
      userId: session.calleeId,
      type: 'missed_call',
      actorId: session.callerId,
      refId: session.callId,
      callType: session.type,
    });
  }

  return serialized;
};

const isCalleeReachable = async (io, calleeId, isUserOnline) => {
  if (isUserOnline(calleeId)) return true;
  try {
    const roomSockets = await io.in(calleeId).fetchSockets();
    return Array.isArray(roomSockets) && roomSockets.length > 0;
  } catch {
    return false;
  }
};

/**
 * Delivers an active incoming call (with remaining ring time) when a callee connects or refreshes mid-ring,
 * and seamlessly restores ongoing sessions if a socket blips and reconnects.
 */
const handleSocketReconnect = (io, socket) => {
  const userId = socket?.userId;
  if (!userId) return;

  const callId = userActiveCall.get(userId);
  if (!callId) return;

  const session = activeCalls.get(callId);
  if (!session || session.finalized) return;

  if (session.callerId === userId) {
    if (session.callerDisconnectTimer) {
      clearTimeout(session.callerDisconnectTimer);
      session.callerDisconnectTimer = null;
    }
    session.callerSocketId = socket.id;
    return;
  }

  if (session.calleeId === userId) {
    if (session.calleeDisconnectTimer) {
      clearTimeout(session.calleeDisconnectTimer);
      session.calleeDisconnectTimer = null;
    }

    if (session.status === 'ringing') {
      const remainingMs = Math.max(0, session.expiresAt - Date.now());
      if (remainingMs <= 0) return;

      const incomingPayload = {
        callId,
        callerId: session.callerId,
        type: session.type,
        caller: session.callerSummary,
        expiresAt: session.expiresAt,
        remainingMs,
        call: {
          _id: callId,
          callId,
          callerId: session.callerId,
          calleeId: session.calleeId,
          type: session.type,
          status: session.status,
          startedAt: session.startedAt,
        },
      };

      io.to(socket.id).emit('call:incoming', incomingPayload);

      // Update caller from "Calling..." (waiting) to "Ringing..." once callee comes online
      if (!session.calleeOnline) {
        session.calleeOnline = true;
        io.to(session.callerSocketId || session.callerId).emit('call:ringing', {
          callId,
          calleeId: session.calleeId,
          type: session.type,
          calleeOnline: true,
          expiresAt: session.expiresAt,
          remainingMs,
        });
      }
    } else if (session.status === 'ongoing') {
      session.calleeSocketId = socket.id;
    }
  }
};

/**
 * Registers all WebRTC signaling listeners for a single authenticated socket.
 */
const registerCallHandlers = (io, socket, { isUserOnline }) => {
  const userId = socket.userId;

  handleSocketReconnect(io, socket);

  // 1. Start an outgoing 1-to-1 voice or video call
  socket.on('call:start', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    const calleeId =
      typeof payload?.calleeId === 'string' ? payload.calleeId.trim() : '';
    const type = CALL_TYPES.has(payload?.type) ? payload.type : '';

    if (!isValidObjectId(calleeId) || calleeId === userId) {
      return emitCallError(
        socket,
        ack,
        ERROR_CODES.VALIDATION_ERROR,
        'Choose a contact to call.'
      );
    }

    if (!type) {
      return emitCallError(
        socket,
        ack,
        ERROR_CODES.VALIDATION_ERROR,
        'Please pick voice or video call.'
      );
    }

    if (
      userActiveCall.has(userId) ||
      pendingCallSetupUsers.has(userId) ||
      callRegistry.isUserBusyInAnyCall(userId)
    ) {
      return emitCallError(
        socket,
        ack,
        ERROR_CODES.CONFLICT,
        'You are already on another call.'
      );
    }

    pendingCallSetupUsers.add(userId);
    callRegistry.setOneToOnePending(userId);

    try {
      // Server-enforced accepted contact & no-block check
      const access = await canUsersCall(userId, calleeId);
      if (!access.allowed) {
        return emitCallError(socket, ack, access.code, access.message);
      }

      const calleeExists = await User.exists({ _id: calleeId });
      if (!calleeExists) {
        return emitCallError(
          socket,
          ack,
          ERROR_CODES.USER_NOT_FOUND,
          'This person could not be found.'
        );
      }

      const { callerSummary, calleeSummary } = await loadParticipantSummaries(
        userId,
        calleeId
      );

      // Busy check (callee is already ringing or on a call) -> status: 'busy' immediately
      if (
        userActiveCall.has(calleeId) ||
        pendingCallSetupUsers.has(calleeId) ||
        callRegistry.isUserBusyInAnyCall(calleeId)
      ) {
        const now = new Date();
        const busyCall = await Call.create({
          caller: userId,
          callee: calleeId,
          type,
          status: 'busy',
          endReason: 'busy',
          startedAt: now,
          endedAt: now,
          duration: 0,
        });

        const serializedBusy = serializeCallDoc(
          busyCall,
          callerSummary,
          calleeSummary
        );

        await createCallSystemMessageAndEmit(io, {
          callId: serializedBusy.callId,
          callerId: userId,
          calleeId,
          type,
          status: 'busy',
          duration: 0,
          startedAt: now,
          endedAt: now,
        });

        io.to(userId).emit('call:history:new', { call: serializedBusy });
        io.to(calleeId).emit('call:history:new', { call: serializedBusy });

        const busyPayload = {
          callId: serializedBusy.callId,
          calleeId,
          type,
          status: 'busy',
          message: 'This person is on another call.',
          call: serializedBusy,
        };

        socket.emit('call:busy', busyPayload);
        return ack({
          success: false,
          status: 'busy',
          message: busyPayload.message,
          call: serializedBusy,
        });
      }

      // Whether callee currently has an open socket or not, keep call in 'ringing' for the full 20 seconds
      const reachable = await isCalleeReachable(io, calleeId, isUserOnline);
      const startedAt = new Date();
      const expiresAt = startedAt.getTime() + RING_TIMEOUT_MS;

      const callDoc = await Call.create({
        caller: userId,
        callee: calleeId,
        type,
        status: 'ringing',
        startedAt,
      });

      const callId = callDoc._id.toString();
      const session = {
        callId,
        callerId: userId,
        calleeId,
        callerSocketId: socket.id,
        calleeSocketId: null,
        calleeOnline: reachable,
        type,
        status: 'ringing',
        startedAt,
        expiresAt,
        answeredAt: null,
        finalized: false,
        callerSummary,
        calleeSummary,
        ringTimer: null,
        callerDisconnectTimer: null,
        calleeDisconnectTimer: null,
      };

      activeCalls.set(callId, session);
      userActiveCall.set(userId, callId);
      userActiveCall.set(calleeId, callId);
      callRegistry.setOneToOneBusy(userId, callId);
      callRegistry.setOneToOneBusy(calleeId, callId);

      // Server owns the single 20-second ring timeout
      session.ringTimer = setTimeout(async () => {
        const liveSession = activeCalls.get(callId);
        if (!liveSession || liveSession.status !== 'ringing') return;

        await finalizeCallSession(io, liveSession, {
          status: 'missed',
          endReason: liveSession.calleeOnline ? 'timeout' : 'unavailable',
          eventName: 'call:missed',
        });

        sendIncomingCallPushNotification({
          calleeId,
          callerId: userId,
          callerName: callerSummary?.name,
          callType: type,
          callId,
          missed: true,
        }).catch(() => {});
      }, RING_TIMEOUT_MS);

      const serialized = serializeCallDoc(callDoc, callerSummary, calleeSummary);

      io.to(socket.id).emit('call:ringing', {
        callId,
        calleeId,
        type,
        calleeOnline: reachable,
        expiresAt,
        remainingMs: RING_TIMEOUT_MS,
        call: serialized,
      });

      if (reachable) {
        io.to(calleeId).emit('call:incoming', {
          callId,
          callerId: userId,
          type,
          caller: callerSummary,
          expiresAt,
          remainingMs: RING_TIMEOUT_MS,
          call: serialized,
        });
      } else {
        // Callee has no connected socket: send background Web Push if subscribed and wait 20s for connection
        sendIncomingCallPushNotification({
          calleeId,
          callerId: userId,
          callerName: callerSummary?.name || socket.user?.name,
          callType: type,
          callId,
          missed: false,
        }).catch(() => {});
      }

      return ack({
        success: true,
        callId,
        calleeOnline: reachable,
        expiresAt,
        remainingMs: RING_TIMEOUT_MS,
        call: serialized,
      });
    } catch (error) {
      console.error('Socket call:start error:', error.message);
      return emitCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not start the call right now.'
      );
    } finally {
      pendingCallSetupUsers.delete(userId);
      callRegistry.clearOneToOnePending(userId);
    }
  });

  // 2. Callee accepts an incoming ringing call
  socket.on('call:accept', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const callId = typeof payload?.callId === 'string' ? payload.callId : '';
      const session = activeCalls.get(callId);

      if (!session || session.calleeId !== userId || session.status !== 'ringing') {
        return emitCallError(
          socket,
          ack,
          ERROR_CODES.NOT_FOUND,
          'This call has already ended.'
        );
      }

      const access = await canUsersCall(session.callerId, session.calleeId);
      if (!access.allowed) {
        await finalizeCallSession(io, session, {
          status: 'missed',
          endReason: 'blocked',
          endedBy: userId,
          eventName: 'call:end',
        });
        return emitCallError(socket, ack, access.code, access.message);
      }

      if (session.ringTimer) {
        clearTimeout(session.ringTimer);
        session.ringTimer = null;
      }

      session.status = 'ongoing';
      session.calleeSocketId = socket.id;
      session.calleeOnline = true;
      session.answeredAt = new Date();

      await Call.updateOne(
        { _id: callId },
        {
          $set: {
            status: 'ongoing',
            answeredAt: session.answeredAt,
          },
        }
      );

      io.to(session.callerSocketId || session.callerId).emit('call:accepted', {
        callId,
        calleeId: userId,
        type: session.type,
        answeredAt: session.answeredAt,
      });

      io.to(userId).except(socket.id).emit('call:handled', {
        callId,
        status: 'ongoing',
      });

      return ack({ success: true, callId, answeredAt: session.answeredAt });
    } catch (error) {
      console.error('Socket call:accept error:', error.message);
      return emitCallError(
        socket,
        ack,
        ERROR_CODES.SERVER_ERROR,
        'Could not answer the call.'
      );
    }
  });

  // 3. Callee declines a ringing call
  socket.on('call:reject', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const callId = typeof payload?.callId === 'string' ? payload.callId : '';
      const session = activeCalls.get(callId);

      if (!session) {
        return ack({ success: true });
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        return emitCallError(
          socket,
          ack,
          ERROR_CODES.NOT_ALLOWED,
          'You cannot change this call.'
        );
      }

      await finalizeCallSession(io, session, {
        status: 'declined',
        endReason: 'rejected',
        endedBy: userId,
        eventName: 'call:rejected',
      });

      return ack({ success: true });
    } catch (error) {
      console.error('Socket call:reject error:', error.message);
      return ack({ success: false });
    }
  });

  // 4. WebRTC SDP Offer / Answer / ICE Candidate signaling relay
  const relaySignalingEvent = (eventName, payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const session = activeCalls.get(callId);

    if (!session) {
      return ack({ success: false, code: ERROR_CODES.NOT_FOUND });
    }

    const isCaller = session.callerId === userId;
    const isCallee = session.calleeId === userId;
    if (!isCaller && !isCallee) {
      return ack({ success: false, code: ERROR_CODES.NOT_ALLOWED });
    }

    if (isCaller) session.callerSocketId = socket.id;
    if (isCallee && session.status === 'ongoing' && !session.calleeSocketId) {
      session.calleeSocketId = socket.id;
    }

    const targetSocketId = isCaller ? session.calleeSocketId : session.callerSocketId;
    const targetRoom = targetSocketId || (isCaller ? session.calleeId : session.callerId);

    if (eventName === 'call:offer' || eventName === 'call:answer') {
      const sdp = payload?.sdp;
      if (
        !sdp ||
        typeof sdp !== 'object' ||
        typeof sdp.sdp !== 'string' ||
        sdp.sdp.length > MAX_SDP_BYTES
      ) {
        return ack({ success: false, code: ERROR_CODES.VALIDATION_ERROR });
      }

      io.to(targetRoom).emit(eventName, {
        callId,
        fromUserId: userId,
        sdp: {
          type: sdp.type,
          sdp: sdp.sdp,
        },
        iceRestart: Boolean(payload?.iceRestart),
      });
      return ack({ success: true });
    }

    if (eventName === 'call:ice-candidate') {
      const candidate = payload?.candidate;
      if (!candidate || typeof candidate !== 'object' || typeof candidate.candidate !== 'string') {
        return ack({ success: false, code: ERROR_CODES.VALIDATION_ERROR });
      }

      io.to(targetRoom).emit('call:ice-candidate', {
        callId,
        fromUserId: userId,
        candidate: {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        },
      });
      return ack({ success: true });
    }

    return ack({ success: false });
  };

  socket.on('call:offer', (payload, cb) => relaySignalingEvent('call:offer', payload, cb));
  socket.on('call:answer', (payload, cb) => relaySignalingEvent('call:answer', payload, cb));
  socket.on('call:ice-candidate', (payload, cb) =>
    relaySignalingEvent('call:ice-candidate', payload, cb)
  );

  // 5. Partner mute / camera toggle visual indicator
  socket.on('call:media-state', (payload) => {
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const session = activeCalls.get(callId);
    if (!session) return;
    if (session.callerId !== userId && session.calleeId !== userId) return;

    const targetRoom =
      userId === session.callerId
        ? session.calleeSocketId || session.calleeId
        : session.callerSocketId || session.callerId;

    io.to(targetRoom).emit('call:media-state', {
      callId,
      fromUserId: userId,
      audioMuted: Boolean(payload?.audioMuted),
      videoOff: Boolean(payload?.videoOff),
    });
  });

  // 6. Cancel while ringing OR hang up an active call
  const handleEndOrCancel = async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    try {
      const callId = typeof payload?.callId === 'string' ? payload.callId : '';
      const session = activeCalls.get(callId);
      if (!session) {
        return ack({ success: true });
      }

      if (session.callerId !== userId && session.calleeId !== userId) {
        return emitCallError(
          socket,
          ack,
          ERROR_CODES.NOT_ALLOWED,
          'You cannot end this call.'
        );
      }

      const wasOngoing = session.status === 'ongoing';
      const customReason = typeof payload?.reason === 'string' ? payload.reason : '';

      const status = wasOngoing
        ? 'answered'
        : userId === session.callerId
        ? 'cancelled'
        : 'declined';

      const endReason = wasOngoing
        ? customReason === 'failed'
          ? 'failed'
          : 'normal'
        : userId === session.callerId
        ? 'cancelled'
        : 'rejected';

      const eventName = wasOngoing
        ? 'call:end'
        : userId === session.callerId
        ? 'call:cancelled'
        : 'call:rejected';

      await finalizeCallSession(io, session, {
        status,
        endReason,
        endedBy: userId,
        eventName,
      });

      return ack({ success: true });
    } catch (error) {
      console.error('Socket call:end error:', error.message);
      return ack({ success: false });
    }
  };

  socket.on('call:end', handleEndOrCancel);
  socket.on('call:cancel', handleEndOrCancel);
};

/**
 * Waits a brief reconnect grace window before terminating ongoing calls on socket disconnect.
 * During 'ringing', a callee disconnecting/refreshing never cancels the 20s server ring timer.
 */
const handleSocketDisconnect = async (io, socket, { isUserOnline }) => {
  const userId = socket?.userId;
  if (!userId) return;

  const callId = userActiveCall.get(userId);
  if (!callId) return;

  const session = activeCalls.get(callId);
  if (!session || session.finalized) {
    userActiveCall.delete(userId);
    return;
  }

  // If callee refreshes/drops during ringing, keep the 20s ring timer running so they re-receive call:incoming on reconnect
  if (session.calleeId === userId && session.status === 'ringing') {
    return;
  }

  const isCaller = session.callerId === userId && socket.id === session.callerSocketId;
  const isCalleeOngoing =
    session.calleeId === userId &&
    session.status === 'ongoing' &&
    socket.id === session.calleeSocketId;

  if (!isCaller && !isCalleeOngoing) {
    return;
  }

  if (session.callerId === userId) {
    if (session.callerDisconnectTimer) clearTimeout(session.callerDisconnectTimer);
    session.callerDisconnectTimer = setTimeout(async () => {
      const liveSession = activeCalls.get(callId);
      if (!liveSession || liveSession.finalized) return;
      if (isUserOnline(userId)) return;

      const wasOngoing = liveSession.status === 'ongoing';
      await finalizeCallSession(io, liveSession, {
        status: wasOngoing ? 'answered' : 'cancelled',
        endReason: 'disconnect',
        endedBy: userId,
        eventName: wasOngoing ? 'call:end' : 'call:cancelled',
      });
    }, DISCONNECT_GRACE_MS);
    return;
  }

  if (session.calleeDisconnectTimer) clearTimeout(session.calleeDisconnectTimer);
  session.calleeDisconnectTimer = setTimeout(async () => {
    const liveSession = activeCalls.get(callId);
    if (!liveSession || liveSession.finalized) return;
    if (isUserOnline(userId)) return;

    await finalizeCallSession(io, liveSession, {
      status: 'answered',
      endReason: 'disconnect',
      endedBy: userId,
      eventName: 'call:end',
    });
  }, DISCONNECT_GRACE_MS);
};

/**
 * Immediately ends any active call between two users when one blocks the other.
 */
const endCallsBetweenUsers = async (io, userIdA, userIdB, reason = 'blocked') => {
  if (!io || !userIdA || !userIdB) return;
  const callIdA = userActiveCall.get(userIdA.toString());
  const callIdB = userActiveCall.get(userIdB.toString());
  const targetCallId = callIdA && callIdA === callIdB ? callIdA : null;
  if (!targetCallId) return;

  const session = activeCalls.get(targetCallId);
  if (!session) return;

  await finalizeCallSession(io, session, {
    status: session.status === 'ongoing' ? 'answered' : 'cancelled',
    endReason: reason,
    endedBy: userIdA.toString(),
    eventName: 'call:end',
  });
};

module.exports = {
  RING_TIMEOUT_MS,
  registerCallHandlers,
  handleSocketDisconnect,
  handleSocketReconnect,
  endCallsBetweenUsers,
};
