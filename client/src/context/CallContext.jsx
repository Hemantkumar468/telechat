import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuth } from './AuthContext';
import { useSocket } from './SocketContext';
import { useToast } from './ToastContext';
import { apiFetch } from '../utils/api';
import { syncExistingPushSubscription } from '../utils/pushNotifications';

const CallContext = createContext(null);

const FALLBACK_STUN = [{ urls: ['stun:stun.l.google.com:19302'] }];
const SOCKET_DISCONNECT_GRACE_MS = 10000;

const getMediaErrorMessage = (err, callType) => {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return callType === 'video'
      ? 'Please allow camera and microphone access in your browser settings.'
      : 'Please allow microphone access in your browser settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return callType === 'video'
      ? 'No camera or microphone was found on this device.'
      : 'No microphone was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone or camera is being used by another app.';
  }
  return 'Could not start audio or video on this device.';
};

const createRingtoneController = () => {
  let ctx = null;
  let intervalId = null;

  const stop = () => {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
    if (ctx) {
      ctx.close().catch(() => {});
      ctx = null;
    }
  };

  const playToneBurst = (frequencies, durationMs) => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!ctx || ctx.state === 'closed') {
        ctx = new AudioCtx();
      }
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.06, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + durationMs / 1000);
      gain.connect(ctx.destination);

      frequencies.forEach((freq) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(gain);
        osc.start(now);
        osc.stop(now + durationMs / 1000 + 0.02);
      });
    } catch {
      // Browser autoplay policy may wait until user taps; fail silently
    }
  };

  const start = (mode) => {
    stop();
    if (mode === 'incoming') {
      playToneBurst([523.25, 659.25], 650);
      intervalId = setInterval(() => {
        playToneBurst([523.25, 659.25], 650);
      }, 2200);
    } else if (mode === 'outgoing') {
      playToneBurst([440, 480], 450);
      intervalId = setInterval(() => {
        playToneBurst([440, 480], 450);
      }, 2600);
    }
  };

  return { start, stop };
};

export const CallProvider = ({ children }) => {
  const { user } = useAuth();
  const { socket, isConnected } = useSocket();
  const { showToast } = useToast();

  // 'idle' | 'calling' | 'ringing' | 'connecting' | 'connected' | 'reconnecting'
  const [callState, setCallState] = useState('idle');
  const [activeCall, setActiveCall] = useState(null);
  const [incomingCall, setIncomingCall] = useState(null);

  const [localStream, setLocalStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);

  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  const [facingMode, setFacingMode] = useState('user');
  const [hasMultipleCameras, setHasMultipleCameras] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(true);
  const [speakerSupported, setSpeakerSupported] = useState(false);

  const [partnerAudioMuted, setPartnerAudioMuted] = useState(false);
  const [partnerVideoOff, setPartnerVideoOff] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [callHistoryRevision, setCallHistoryRevision] = useState(0);

  const peerConnectionRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const activeCallRef = useRef(null);
  const incomingCallRef = useRef(null);
  const callStateRef = useRef('idle');

  const iceServersCacheRef = useRef(null);
  const pendingCandidatesRef = useRef([]);
  const pendingOfferRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const failTimerRef = useRef(null);
  const socketDisconnectTimerRef = useRef(null);
  const iceRestartAttemptedRef = useRef(false);
  const sessionTokenRef = useRef(0);
  const cameraDeviceIndexRef = useRef(0);

  const audioOutputElRef = useRef(null);
  const videoOutputElRef = useRef(null);
  const toneRef = useRef(null);

  if (!toneRef.current) {
    toneRef.current = createRingtoneController();
  }

  useEffect(() => {
    activeCallRef.current = activeCall;
  }, [activeCall]);

  useEffect(() => {
    incomingCallRef.current = incomingCall;
  }, [incomingCall]);

  useEffect(() => {
    callStateRef.current = callState;
  }, [callState]);

  // Silently re-sync Web Push subscription once authenticated user opens TeleChat
  useEffect(() => {
    if (user?._id) {
      syncExistingPushSubscription();
    }
  }, [user?._id]);

  // Check speaker output switching support (`HTMLMediaElement.prototype.setSinkId`)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.HTMLMediaElement) return;
    setSpeakerSupported(typeof window.HTMLMediaElement.prototype.setSinkId === 'function');
  }, []);

  // Tick call duration timer while connected (continues cleanly through brief reconnect)
  useEffect(() => {
    if (
      (callState !== 'connected' && callState !== 'reconnecting') ||
      !activeCall?.connectedAt
    ) {
      return undefined;
    }

    const updateElapsed = () => {
      const diff = Math.floor((Date.now() - activeCall.connectedAt) / 1000);
      setElapsedSeconds(Math.max(0, diff));
    };

    updateElapsed();
    const timer = setInterval(updateElapsed, 1000);
    return () => clearInterval(timer);
  }, [callState, activeCall?.connectedAt]);

  const stopAllMediaTracks = (stream) => {
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped tracks
      }
    });
  };

  const clearReconnectTimers = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (failTimerRef.current) {
      clearTimeout(failTimerRef.current);
      failTimerRef.current = null;
    }
    if (socketDisconnectTimerRef.current) {
      clearTimeout(socketDisconnectTimerRef.current);
      socketDisconnectTimerRef.current = null;
    }
  }, []);

  const cleanupCallResources = useCallback(
    ({ bumpHistory = false } = {}) => {
      sessionTokenRef.current += 1;
      toneRef.current?.stop();
      clearReconnectTimers();

      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate(0);
        } catch {
          // Ignore vibrate stop errors
        }
      }

      const pc = peerConnectionRef.current;
      if (pc) {
        pc.ontrack = null;
        pc.onicecandidate = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        try {
          pc.getSenders().forEach((sender) => {
            if (sender.track) sender.track.stop();
          });
          pc.close();
        } catch {
          // Ignore close errors
        }
        peerConnectionRef.current = null;
      }

      stopAllMediaTracks(localStreamRef.current);
      stopAllMediaTracks(remoteStreamRef.current);
      localStreamRef.current = null;
      remoteStreamRef.current = null;

      if (videoOutputElRef.current) {
        videoOutputElRef.current.srcObject = null;
      }
      if (audioOutputElRef.current) {
        audioOutputElRef.current.srcObject = null;
      }

      pendingCandidatesRef.current = [];
      pendingOfferRef.current = null;
      iceServersCacheRef.current = null;
      iceRestartAttemptedRef.current = false;
      activeCallRef.current = null;
      incomingCallRef.current = null;

      setLocalStream(null);
      setRemoteStream(null);
      setActiveCall(null);
      setIncomingCall(null);
      setCallState('idle');
      setIsMuted(false);
      setIsCameraOff(false);
      setFacingMode('user');
      setPartnerAudioMuted(false);
      setPartnerVideoOff(false);
      setElapsedSeconds(0);

      if (bumpHistory) {
        setCallHistoryRevision((prev) => prev + 1);
      }
    },
    [clearReconnectTimers]
  );

  // Stop local media tracks only when the browser tab actually unloads (never end calls on StrictMode / React re-render)
  useEffect(() => {
    const handleBeforeUnload = () => {
      toneRef.current?.stop();
      stopAllMediaTracks(localStreamRef.current);
      stopAllMediaTracks(remoteStreamRef.current);
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  const fetchIceServers = useCallback(async () => {
    try {
      const data = await apiFetch('/api/call/ice-servers');
      if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
        return data.iceServers;
      }
    } catch {
      // Fall back quietly to public STUN if TURN lookup fails
    }
    return FALLBACK_STUN;
  }, []);

  const refreshCameraAvailability = useCallback(async () => {
    if (!navigator?.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras = devices.filter((d) => d.kind === 'videoinput');
      setHasMultipleCameras(cameras.length > 1);
    } catch {
      setHasMultipleCameras(false);
    }
  }, []);

  const acquireUserMedia = useCallback(
    async (callType, preferredFacing = 'user', { allowAudioFallback = false } = {}) => {
      if (!navigator?.mediaDevices?.getUserMedia) {
        throw new Error('Calls need a secure browser window to use your mic or camera.');
      }

      const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };

      const videoConstraints =
        callType === 'video'
          ? {
              facingMode: { ideal: preferredFacing },
              width: { ideal: 1280, max: 1920 },
              height: { ideal: 720, max: 1080 },
            }
          : false;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video: videoConstraints,
        });
        if (callType === 'video') {
          refreshCameraAvailability();
        }
        return { stream, downgradedToAudio: false };
      } catch (err) {
        if (
          callType === 'video' &&
          allowAudioFallback &&
          (err?.name === 'NotFoundError' ||
            err?.name === 'NotReadableError' ||
            err?.name === 'OverconstrainedError')
        ) {
          const audioOnlyStream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false,
          });
          return { stream: audioOnlyStream, downgradedToAudio: true };
        }
        throw err;
      }
    },
    [refreshCameraAvailability]
  );

  const flushPendingCandidates = useCallback(async (pc) => {
    if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) return;
    const queued = [...pendingCandidatesRef.current];
    pendingCandidatesRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates
      }
    }
  }, []);

  const triggerIceRestart = useCallback(
    async (pc, callMeta) => {
      if (!pc || !callMeta?.isCaller || !socket?.connected) return;
      if (pc.signalingState === 'closed') return;
      if (iceRestartAttemptedRef.current) return;

      iceRestartAttemptedRef.current = true;
      try {
        if (typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
        socket.emit('call:offer', {
          callId: callMeta.callId,
          toUserId: callMeta.partner._id,
          sdp: pc.localDescription,
          iceRestart: true,
        });
      } catch {
        // Ignore temporary offer errors while reconnecting
      }
    },
    [socket]
  );

  const setupPeerConnection = useCallback(
    async (callMeta, stream, preloadedIceServers = null) => {
      const expectedToken = sessionTokenRef.current;
      const iceServers = preloadedIceServers || (await fetchIceServers());
      if (sessionTokenRef.current !== expectedToken) return null;

      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 4,
      });

      stream.getTracks().forEach((track) => {
        pc.addTrack(track, stream);
      });

      const inboundStream = new MediaStream();
      remoteStreamRef.current = inboundStream;
      setRemoteStream(inboundStream);

      pc.ontrack = (event) => {
        const target = remoteStreamRef.current || new MediaStream();
        if (event.streams && event.streams[0]) {
          event.streams[0].getTracks().forEach((t) => {
            if (!target.getTracks().some((existing) => existing.id === t.id)) {
              target.addTrack(t);
            }
          });
        } else if (event.track) {
          if (!target.getTracks().some((existing) => existing.id === event.track.id)) {
            target.addTrack(event.track);
          }
        }
        const refreshed = new MediaStream(target.getTracks());
        remoteStreamRef.current = refreshed;
        setRemoteStream(refreshed);
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && socket?.connected) {
          socket.emit('call:ice-candidate', {
            callId: callMeta.callId,
            toUserId: callMeta.partner._id,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      const handleStateChange = () => {
        const state = pc.connectionState || pc.iceConnectionState;
        const iceState = pc.iceConnectionState;

        if (state === 'connected' || iceState === 'connected' || iceState === 'completed') {
          clearReconnectTimers();
          iceRestartAttemptedRef.current = false;
          setCallState('connected');
          setActiveCall((prev) => {
            if (!prev) return prev;
            const connectedAt = prev.connectedAt || Date.now();
            const updated = { ...prev, connectedAt };
            activeCallRef.current = updated;
            return updated;
          });
          return;
        }

        if (iceState === 'disconnected' || state === 'disconnected') {
          if (!reconnectTimerRef.current) {
            setCallState('reconnecting');
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              if (
                peerConnectionRef.current === pc &&
                (pc.iceConnectionState === 'disconnected' ||
                  pc.connectionState === 'disconnected')
              ) {
                triggerIceRestart(pc, activeCallRef.current || callMeta);
              }
            }, 2500);
          }
          if (!failTimerRef.current) {
            failTimerRef.current = setTimeout(() => {
              failTimerRef.current = null;
              const current = activeCallRef.current;
              if (
                peerConnectionRef.current === pc &&
                current &&
                (pc.iceConnectionState === 'disconnected' ||
                  pc.iceConnectionState === 'failed' ||
                  pc.connectionState === 'failed')
              ) {
                if (socket?.connected) {
                  socket.emit('call:end', { callId: current.callId, reason: 'failed' });
                }
                showToast('Call dropped. Please check your connection and try again.', {
                  type: 'error',
                });
                cleanupCallResources({ bumpHistory: true });
              }
            }, 15000);
          }
          return;
        }

        if (iceState === 'failed' || state === 'failed') {
          setCallState('reconnecting');
          if (!iceRestartAttemptedRef.current && callMeta.isCaller) {
            triggerIceRestart(pc, activeCallRef.current || callMeta);
          }
          if (!failTimerRef.current) {
            failTimerRef.current = setTimeout(() => {
              failTimerRef.current = null;
              const current = activeCallRef.current;
              if (
                peerConnectionRef.current === pc &&
                current &&
                (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed')
              ) {
                if (socket?.connected) {
                  socket.emit('call:end', { callId: current.callId, reason: 'failed' });
                }
                showToast('Could not keep the call going. Please try again.', {
                  type: 'error',
                });
                cleanupCallResources({ bumpHistory: true });
              }
            }, 6000);
          }
        }
      };

      pc.oniceconnectionstatechange = handleStateChange;
      pc.onconnectionstatechange = handleStateChange;

      peerConnectionRef.current = pc;
      return pc;
    },
    [
      socket,
      fetchIceServers,
      clearReconnectTimers,
      triggerIceRestart,
      cleanupCallResources,
      showToast,
    ]
  );

  // Start an outgoing voice or video call
  const startCall = useCallback(
    async (partner, type = 'audio') => {
      if (!partner?._id) return;

      if (!socket || !isConnected) {
        showToast('Still connecting to TeleChat. Please wait a moment.', {
          type: 'error',
        });
        return;
      }

      if (callStateRef.current !== 'idle') {
        showToast('You are already on another call.', { type: 'info' });
        return;
      }

      const token = sessionTokenRef.current + 1;
      sessionTokenRef.current = token;
      const callType = type === 'video' ? 'video' : 'audio';

      setCallState('calling');
      setIsMuted(false);
      setIsCameraOff(false);
      setFacingMode('user');
      setPartnerAudioMuted(false);
      setPartnerVideoOff(false);

      let stream;
      try {
        const [mediaResult, iceServers] = await Promise.all([
          acquireUserMedia(callType, 'user', { allowAudioFallback: true }),
          fetchIceServers(),
        ]);

        if (sessionTokenRef.current !== token) {
          stopAllMediaTracks(mediaResult.stream);
          return;
        }

        stream = mediaResult.stream;
        localStreamRef.current = stream;
        iceServersCacheRef.current = iceServers;
        setLocalStream(stream);

        if (mediaResult.downgradedToAudio) {
          setIsCameraOff(true);
          showToast('Camera could not open — calling with voice only.', { type: 'info' });
        }
      } catch (err) {
        cleanupCallResources();
        showToast(getMediaErrorMessage(err, callType), { type: 'error' });
        return;
      }

      const tempCall = {
        callId: null,
        type: callType,
        direction: 'outgoing',
        partner,
        isCaller: true,
        calleeOnline: null,
        connectedAt: null,
      };
      activeCallRef.current = tempCall;
      setActiveCall(tempCall);

      socket.emit('call:start', { calleeId: partner._id, type: callType }, (ack) => {
        // If caller pressed Cancel while call:start ack was in flight, cancel immediately on the server
        if (sessionTokenRef.current !== token) {
          if (ack?.success && ack?.callId && socket.connected) {
            socket.emit('call:cancel', { callId: ack.callId, reason: 'cancelled' });
          }
          return;
        }

        if (!ack?.success) {
          const reasonMsg =
            ack?.message ||
            (ack?.status === 'busy'
              ? `${partner.name} is on another call.`
              : ack?.status === 'unavailable'
              ? `${partner.name} is offline right now.`
              : 'Could not start the call right now.');
          cleanupCallResources({ bumpHistory: true });
          showToast(reasonMsg, {
            type: ack?.status === 'busy' || ack?.status === 'unavailable' ? 'info' : 'error',
          });
          return;
        }

        const calleeOnline = Boolean(ack.calleeOnline);
        const confirmed = {
          ...tempCall,
          callId: ack.callId,
          calleeOnline,
          expiresAt: ack.expiresAt || null,
        };
        activeCallRef.current = confirmed;
        setActiveCall(confirmed);

        // Switch from "Calling..." to "Ringing..." + ringback once callee device is reachable
        if (calleeOnline && callStateRef.current === 'calling') {
          setCallState('ringing');
          toneRef.current?.start('outgoing');
        }
      });
    },
    [socket, isConnected, acquireUserMedia, fetchIceServers, cleanupCallResources, showToast]
  );

  // Accept incoming call
  const acceptCall = useCallback(async () => {
    const incoming = incomingCallRef.current;
    if (!incoming?.callId || !socket?.connected) return;

    const token = sessionTokenRef.current + 1;
    sessionTokenRef.current = token;
    toneRef.current?.stop();

    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try {
        navigator.vibrate(0);
      } catch {
        // Ignore
      }
    }

    setCallState('connecting');

    const callMeta = {
      callId: incoming.callId,
      type: incoming.type,
      direction: 'incoming',
      partner: incoming.caller,
      isCaller: false,
      connectedAt: null,
    };
    activeCallRef.current = callMeta;
    incomingCallRef.current = null;
    setActiveCall(callMeta);
    setIncomingCall(null);

    try {
      const [mediaResult, iceServers] = await Promise.all([
        acquireUserMedia(incoming.type, 'user', { allowAudioFallback: true }),
        iceServersCacheRef.current
          ? Promise.resolve(iceServersCacheRef.current)
          : fetchIceServers(),
      ]);

      if (sessionTokenRef.current !== token) {
        stopAllMediaTracks(mediaResult.stream);
        return;
      }

      localStreamRef.current = mediaResult.stream;
      setLocalStream(mediaResult.stream);

      if (mediaResult.downgradedToAudio) {
        setIsCameraOff(true);
        showToast('Camera is busy — joined with microphone only.', { type: 'info' });
      }

      const pc = await setupPeerConnection(callMeta, mediaResult.stream, iceServers);
      if (!pc || sessionTokenRef.current !== token) return;

      socket.emit('call:accept', { callId: incoming.callId }, (ack) => {
        if (sessionTokenRef.current !== token) return;
        if (!ack?.success) {
          cleanupCallResources({ bumpHistory: true });
          showToast(ack?.message || 'This call has already ended.', {
            type: 'info',
          });
        }
      });

      if (pendingOfferRef.current && pendingOfferRef.current.callId === incoming.callId) {
        const queued = pendingOfferRef.current;
        pendingOfferRef.current = null;
        await pc.setRemoteDescription(new RTCSessionDescription(queued.sdp));
        await flushPendingCandidates(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('call:answer', {
          callId: incoming.callId,
          toUserId: incoming.caller._id,
          sdp: pc.localDescription,
        });
      }
    } catch (err) {
      cleanupCallResources({ bumpHistory: true });
      showToast(getMediaErrorMessage(err, incoming.type), { type: 'error' });
    }
  }, [
    socket,
    acquireUserMedia,
    fetchIceServers,
    setupPeerConnection,
    flushPendingCandidates,
    cleanupCallResources,
    showToast,
  ]);

  const rejectCall = useCallback(() => {
    const incoming = incomingCallRef.current;
    if (incoming?.callId && socket?.connected) {
      socket.emit('call:reject', { callId: incoming.callId });
    }
    cleanupCallResources({ bumpHistory: true });
  }, [socket, cleanupCallResources]);

  const endCall = useCallback(() => {
    const current = activeCallRef.current || incomingCallRef.current;
    if (current?.callId && socket?.connected) {
      const isRinging =
        callStateRef.current === 'calling' || callStateRef.current === 'ringing';
      socket.emit(isRinging && current.isCaller ? 'call:cancel' : 'call:end', {
        callId: current.callId,
        reason: isRinging ? 'cancelled' : 'normal',
      });
    }
    cleanupCallResources({ bumpHistory: true });
  }, [socket, cleanupCallResources]);

  const toggleMute = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const nextMuted = !isMuted;
    stream.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
    setIsMuted(nextMuted);

    const callId = activeCallRef.current?.callId;
    if (callId && socket?.connected) {
      socket.emit('call:media-state', {
        callId,
        audioMuted: nextMuted,
        videoOff: isCameraOff,
      });
    }
  }, [isMuted, isCameraOff, socket]);

  const toggleCamera = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const videoTracks = stream.getVideoTracks();
    if (videoTracks.length === 0) {
      showToast('No camera track is active on this call.', { type: 'info' });
      return;
    }

    const nextOff = !isCameraOff;
    videoTracks.forEach((track) => {
      track.enabled = !nextOff;
    });
    setIsCameraOff(nextOff);

    const callId = activeCallRef.current?.callId;
    if (callId && socket?.connected) {
      socket.emit('call:media-state', {
        callId,
        audioMuted: isMuted,
        videoOff: nextOff,
      });
    }
  }, [isCameraOff, isMuted, socket, showToast]);

  const flipCamera = useCallback(async () => {
    const stream = localStreamRef.current;
    const pc = peerConnectionRef.current;
    if (!stream || activeCallRef.current?.type !== 'video') return;

    const nextFacing = facingMode === 'user' ? 'environment' : 'user';

    try {
      const videoConstraint = { facingMode: { exact: nextFacing } };

      if (navigator?.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameras = devices.filter((d) => d.kind === 'videoinput');
        setHasMultipleCameras(cameras.length > 1);
        if (cameras.length > 1) {
          cameraDeviceIndexRef.current = (cameraDeviceIndexRef.current + 1) % cameras.length;
        }
      }

      let newStream;
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint,
          audio: false,
        });
      } catch {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameras = devices.filter((d) => d.kind === 'videoinput');
        const targetCam = cameras[cameraDeviceIndexRef.current];
        newStream = await navigator.mediaDevices.getUserMedia({
          video: targetCam
            ? { deviceId: { exact: targetCam.deviceId } }
            : { facingMode: { ideal: nextFacing } },
          audio: false,
        });
      }

      const newVideoTrack = newStream.getVideoTracks()[0];
      if (!newVideoTrack) return;

      newVideoTrack.enabled = !isCameraOff;

      if (pc) {
        const videoSender = pc
          .getSenders()
          .find((sender) => sender.track && sender.track.kind === 'video');
        if (videoSender) {
          await videoSender.replaceTrack(newVideoTrack);
        }
      }

      stream.getVideoTracks().forEach((oldTrack) => {
        stream.removeTrack(oldTrack);
        oldTrack.stop();
      });

      const updatedLocal = new MediaStream([...stream.getAudioTracks(), newVideoTrack]);
      localStreamRef.current = updatedLocal;
      setLocalStream(updatedLocal);
      setFacingMode(nextFacing);
    } catch {
      showToast('Could not switch camera on this device.', { type: 'info' });
    }
  }, [facingMode, isCameraOff, showToast]);

  const toggleSpeaker = useCallback(async () => {
    const nextSpeaker = !isSpeakerOn;
    setIsSpeakerOn(nextSpeaker);

    const mediaEl =
      activeCallRef.current?.type === 'video'
        ? videoOutputElRef.current
        : audioOutputElRef.current;

    if (!mediaEl || typeof mediaEl.setSinkId !== 'function') {
      showToast('Use your device volume buttons to change speaker sound here.', {
        type: 'info',
      });
      return;
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((d) => d.kind === 'audiooutput');
      const target = nextSpeaker
        ? outputs.find((d) => d.deviceId === 'default') || outputs[0]
        : outputs.find((d) => d.deviceId === 'communications') ||
          outputs.find((d) => /earpiece|headset|bluetooth/i.test(d.label)) ||
          outputs[0];

      if (target?.deviceId) {
        await mediaEl.setSinkId(target.deviceId);
      }
    } catch {
      // Ignore output switch restrictions cleanly
    }
  }, [isSpeakerOn, showToast]);

  const registerOutputElements = useCallback(({ audioEl, videoEl }) => {
    if (audioEl !== undefined) audioOutputElRef.current = audioEl;
    if (videoEl !== undefined) videoOutputElRef.current = videoEl;
  }, []);

  // Socket.io Call Signaling Listeners + Reconnect Grace Window
  useEffect(() => {
    if (!socket || !user?._id) return undefined;

    const handleSocketConnect = () => {
      if (socketDisconnectTimerRef.current) {
        clearTimeout(socketDisconnectTimerRef.current);
        socketDisconnectTimerRef.current = null;
      }

      // Restore previous visual state seamlessly when socket recovers within grace window
      if (callStateRef.current === 'reconnecting') {
        if (activeCallRef.current?.connectedAt) {
          setCallState('connected');
        } else if (activeCallRef.current?.callId) {
          setCallState('ringing');
        } else if (incomingCallRef.current?.callId) {
          setCallState('ringing');
        }
      }
    };

    const handleCallRinging = ({ callId, calleeOnline, expiresAt }) => {
      const current = activeCallRef.current;
      if (!current || !current.isCaller) return;
      if (!current.callId || current.callId === callId) {
        const isOnline = calleeOnline !== undefined ? Boolean(calleeOnline) : current.calleeOnline;
        const updated = {
          ...current,
          callId: callId || current.callId,
          calleeOnline: isOnline,
          expiresAt: expiresAt || current.expiresAt || null,
        };
        activeCallRef.current = updated;
        setActiveCall(updated);

        if (isOnline && callStateRef.current === 'calling') {
          setCallState('ringing');
          toneRef.current?.start('outgoing');
        }
      }
    };

    const handleCallIncoming = ({ callId, caller, type, call }) => {
      if (!callId || !caller) return;
      // Do not emit call:reject automatically if busy in another view; let server enforce busy
      if (callStateRef.current !== 'idle') {
        return;
      }

      setIncomingCall({
        callId,
        type: type === 'video' ? 'video' : 'audio',
        caller,
        call,
      });
      setCallState('ringing');
      toneRef.current?.start('incoming');

      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate([300, 150, 300, 150, 300]);
        } catch {
          // Ignore
        }
      }

      fetchIceServers().then((servers) => {
        if (incomingCallRef.current?.callId === callId) {
          iceServersCacheRef.current = servers;
        }
      });
    };

    const handleCallAccepted = async ({ callId }) => {
      const current = activeCallRef.current;
      const stream = localStreamRef.current;
      if (!current || current.callId !== callId || !stream) return;

      toneRef.current?.stop();
      setCallState('connecting');

      try {
        const pc = await setupPeerConnection(
          current,
          stream,
          iceServersCacheRef.current
        );
        if (!pc) return;
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        socket.emit('call:offer', {
          callId,
          toUserId: current.partner._id,
          sdp: pc.localDescription,
        });
      } catch {
        socket.emit('call:end', { callId, reason: 'failed' });
        cleanupCallResources({ bumpHistory: true });
        showToast('Could not connect your call. Please try again.', {
          type: 'error',
        });
      }
    };

    const handleCallOffer = async ({ callId, fromUserId, sdp }) => {
      const current = activeCallRef.current;
      const pc = peerConnectionRef.current;

      if (!current || current.callId !== callId) return;
      if (!pc) {
        pendingOfferRef.current = { callId, fromUserId, sdp };
        return;
      }

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await flushPendingCandidates(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('call:answer', {
          callId,
          toUserId: fromUserId,
          sdp: pc.localDescription,
        });
      } catch {
        // Ignore transient offer error
      }
    };

    const handleCallAnswer = async ({ callId, sdp }) => {
      const current = activeCallRef.current;
      const pc = peerConnectionRef.current;
      if (!current || current.callId !== callId || !pc) return;

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await flushPendingCandidates(pc);
      } catch {
        // Ignore transient answer error
      }
    };

    const handleIceCandidate = async ({ callId, candidate }) => {
      const current = activeCallRef.current;
      const pc = peerConnectionRef.current;
      if (!current || current.callId !== callId || !candidate) return;

      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
          // Ignore stale candidate
        }
      } else {
        pendingCandidatesRef.current.push(candidate);
      }
    };

    const handleCallRejected = ({ callId }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (!activeId || activeId !== callId) return;

      const wasOutgoing = Boolean(activeCallRef.current?.isCaller);
      cleanupCallResources({ bumpHistory: true });
      if (wasOutgoing) {
        showToast('Call declined.', { type: 'info' });
      }
    };

    const handleCallCancelled = ({ callId }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (!activeId || activeId !== callId) return;

      const wasIncoming = Boolean(incomingCallRef.current?.callId === callId);
      cleanupCallResources({ bumpHistory: true });
      if (wasIncoming) {
        showToast('Caller hung up.', { type: 'info' });
      }
    };

    const handleCallMissed = ({ callId }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (activeId && activeId === callId) {
        const wasOutgoing = Boolean(activeCallRef.current?.isCaller);
        cleanupCallResources({ bumpHistory: true });
        showToast(wasOutgoing ? 'No answer.' : 'Missed call.', { type: 'info' });
      } else {
        setCallHistoryRevision((prev) => prev + 1);
      }
    };

    const handleCallHandled = ({ callId }) => {
      if (incomingCallRef.current?.callId === callId) {
        cleanupCallResources({ bumpHistory: true });
        showToast('Answered on another device.', { type: 'info' });
      }
    };

    const handleCallEnded = ({ callId, reason, endedBy }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (activeId && activeId === callId) {
        const isMine = endedBy && endedBy === user._id;
        cleanupCallResources({ bumpHistory: true });
        if (!isMine && reason === 'disconnect') {
          showToast('Call ended.', { type: 'info' });
        } else if (!isMine && reason === 'blocked') {
          showToast('Call ended.', { type: 'info' });
        }
      } else {
        setCallHistoryRevision((prev) => prev + 1);
      }
    };

    const handleCallHistoryNew = () => {
      setCallHistoryRevision((prev) => prev + 1);
    };

    const handleMediaState = ({ callId, audioMuted, videoOff }) => {
      if (activeCallRef.current?.callId !== callId) return;
      setPartnerAudioMuted(Boolean(audioMuted));
      setPartnerVideoOff(Boolean(videoOff));
    };

    // Wait gracefully for transient socket reconnects instead of killing calls immediately
    const handleSocketDisconnect = () => {
      if (callStateRef.current === 'idle') return;

      const isWaitingToRingOrAnswer =
        callStateRef.current === 'calling' || callStateRef.current === 'ringing';

      if (!isWaitingToRingOrAnswer) {
        setCallState('reconnecting');
      }

      if (socketDisconnectTimerRef.current) {
        clearTimeout(socketDisconnectTimerRef.current);
      }
      const graceDuration = isWaitingToRingOrAnswer ? 22000 : SOCKET_DISCONNECT_GRACE_MS;
      socketDisconnectTimerRef.current = setTimeout(() => {
        socketDisconnectTimerRef.current = null;
        if (callStateRef.current !== 'idle' && !socket.connected) {
          cleanupCallResources({ bumpHistory: true });
          showToast('Call ended because your connection was lost.', { type: 'error' });
        }
      }, graceDuration);
    };

    socket.on('connect', handleSocketConnect);
    socket.on('call:ringing', handleCallRinging);
    socket.on('call:incoming', handleCallIncoming);
    socket.on('call:accepted', handleCallAccepted);
    socket.on('call:offer', handleCallOffer);
    socket.on('call:answer', handleCallAnswer);
    socket.on('call:ice-candidate', handleIceCandidate);
    socket.on('call:rejected', handleCallRejected);
    socket.on('call:cancelled', handleCallCancelled);
    socket.on('call:missed', handleCallMissed);
    socket.on('call:handled', handleCallHandled);
    socket.on('call:end', handleCallEnded);
    socket.on('call:history:new', handleCallHistoryNew);
    socket.on('call:media-state', handleMediaState);
    socket.on('disconnect', handleSocketDisconnect);

    return () => {
      socket.off('connect', handleSocketConnect);
      socket.off('call:ringing', handleCallRinging);
      socket.off('call:incoming', handleCallIncoming);
      socket.off('call:accepted', handleCallAccepted);
      socket.off('call:offer', handleCallOffer);
      socket.off('call:answer', handleCallAnswer);
      socket.off('call:ice-candidate', handleIceCandidate);
      socket.off('call:rejected', handleCallRejected);
      socket.off('call:cancelled', handleCallCancelled);
      socket.off('call:missed', handleCallMissed);
      socket.off('call:handled', handleCallHandled);
      socket.off('call:end', handleCallEnded);
      socket.off('call:history:new', handleCallHistoryNew);
      socket.off('call:media-state', handleMediaState);
      socket.off('disconnect', handleSocketDisconnect);
    };
  }, [
    socket,
    user?._id,
    fetchIceServers,
    setupPeerConnection,
    flushPendingCandidates,
    cleanupCallResources,
    showToast,
  ]);

  const value = useMemo(
    () => ({
      callState,
      activeCall,
      incomingCall,
      localStream,
      remoteStream,
      isMuted,
      isCameraOff,
      facingMode,
      hasMultipleCameras,
      isSpeakerOn,
      speakerSupported,
      partnerAudioMuted,
      partnerVideoOff,
      elapsedSeconds,
      callHistoryRevision,
      startCall,
      acceptCall,
      rejectCall,
      endCall,
      toggleMute,
      toggleCamera,
      flipCamera,
      toggleSpeaker,
      registerOutputElements,
    }),
    [
      callState,
      activeCall,
      incomingCall,
      localStream,
      remoteStream,
      isMuted,
      isCameraOff,
      facingMode,
      hasMultipleCameras,
      isSpeakerOn,
      speakerSupported,
      partnerAudioMuted,
      partnerVideoOff,
      elapsedSeconds,
      callHistoryRevision,
      startCall,
      acceptCall,
      rejectCall,
      endCall,
      toggleMute,
      toggleCamera,
      flipCamera,
      toggleSpeaker,
      registerOutputElements,
    ]
  );

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
};

export const useCall = () => {
  const ctx = useContext(CallContext);
  if (!ctx) {
    throw new Error('useCall must be used inside a CallProvider');
  }
  return ctx;
};
