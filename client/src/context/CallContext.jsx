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
import { createRingtoneController } from '../utils/ringtoneEngine';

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

  const [groupPeers, setGroupPeers] = useState([]);
  const [activeGroupCalls, setActiveGroupCalls] = useState(() => new Map());

  const peerConnectionRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const activeCallRef = useRef(null);
  const incomingCallRef = useRef(null);
  const callStateRef = useRef('idle');

  const groupPeerMapRef = useRef(new Map()); // peerId -> peer connection record
  const groupPendingOffersRef = useRef(new Map()); // peerId -> queued initial offer
  const groupOutputElsRef = useRef(new Map()); // peerId -> HTMLMediaElement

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
  const incomingBrowserNotifRef = useRef(null);
  const toneRef = useRef(null);

  if (!toneRef.current) {
    toneRef.current = createRingtoneController();
  }

  const closeIncomingBrowserNotif = useCallback(() => {
    if (incomingBrowserNotifRef.current) {
      try {
        incomingBrowserNotifRef.current.close();
      } catch {
        // Ignore close errors
      }
      incomingBrowserNotifRef.current = null;
    }
  }, []);

  const showIncomingBrowserNotif = useCallback(
    ({ title, body, callId }) => {
      if (
        typeof document === 'undefined' ||
        !document.hidden ||
        typeof window === 'undefined' ||
        typeof Notification === 'undefined' ||
        Notification.permission !== 'granted'
      ) {
        return;
      }

      closeIncomingBrowserNotif();
      try {
        const notif = new Notification(title || 'Incoming call', {
          body: body || 'Tap to return to TeleChat and answer.',
          icon: '/icon-192.png',
          badge: '/favicon-32.png',
          tag: callId ? `telechat-call-${callId}` : 'telechat-call',
          requireInteraction: true,
        });
        notif.onclick = () => {
          try {
            window.focus();
          } catch {
            // Ignore focus restrictions
          }
          notif.close();
        };
        incomingBrowserNotifRef.current = notif;
      } catch {
        // Ignore browser notification creation errors
      }
    },
    [closeIncomingBrowserNotif]
  );

  // Unlock ringtone audio elements on user interaction so incoming calls ring reliably
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleUnlock = () => {
      toneRef.current?.unlock();
    };

    window.addEventListener('pointerdown', handleUnlock, { capture: true, passive: true });
    window.addEventListener('touchstart', handleUnlock, { capture: true, passive: true });
    window.addEventListener('keydown', handleUnlock, { capture: true, passive: true });

    return () => {
      window.removeEventListener('pointerdown', handleUnlock, { capture: true });
      window.removeEventListener('touchstart', handleUnlock, { capture: true });
      window.removeEventListener('keydown', handleUnlock, { capture: true });
      toneRef.current?.dispose();
    };
  }, []);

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

  const syncGroupPeersState = useCallback(() => {
    const next = Array.from(groupPeerMapRef.current.values()).map((entry) => ({
      userId: entry.userId,
      user: entry.user,
      stream: entry.remoteStream,
      audioMuted: Boolean(entry.audioMuted),
      videoOff: Boolean(entry.videoOff),
      connectionState: entry.connectionState || 'connecting',
    }));
    setGroupPeers(next);
  }, []);

  const closeGroupPeerEntry = useCallback(
    (peerId, { sync = true } = {}) => {
      const key = peerId ? String(peerId) : '';
      const entry = groupPeerMapRef.current.get(key);
      if (!entry) return;

      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      if (entry.failTimer) {
        clearTimeout(entry.failTimer);
        entry.failTimer = null;
      }
      if (entry.pc) {
        entry.pc.ontrack = null;
        entry.pc.onicecandidate = null;
        entry.pc.oniceconnectionstatechange = null;
        entry.pc.onconnectionstatechange = null;
        try {
          entry.pc.close();
        } catch {
          // Ignore close errors
        }
      }
      stopAllMediaTracks(entry.remoteStream);
      groupPeerMapRef.current.delete(key);
      groupPendingOffersRef.current.delete(key);
      groupOutputElsRef.current.delete(key);

      if (sync) {
        syncGroupPeersState();
      }
    },
    [syncGroupPeersState]
  );

  const cleanupCallResources = useCallback(
    ({ bumpHistory = false } = {}) => {
      sessionTokenRef.current += 1;
      toneRef.current?.stop();
      closeIncomingBrowserNotif();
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

      Array.from(groupPeerMapRef.current.keys()).forEach((peerId) => {
        closeGroupPeerEntry(peerId, { sync: false });
      });
      groupPeerMapRef.current.clear();
      groupPendingOffersRef.current.clear();
      groupOutputElsRef.current.clear();
      setGroupPeers([]);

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
    [clearReconnectTimers, closeGroupPeerEntry, closeIncomingBrowserNotif]
  );

  // Clear call state cleanly on logout
  useEffect(() => {
    if (!user?._id) {
      cleanupCallResources();
      setActiveGroupCalls(new Map());
    }
  }, [user?._id, cleanupCallResources]);

  // Stop local media tracks only when the browser tab actually unloads (never end calls on StrictMode / React re-render)
  useEffect(() => {
    const handleBeforeUnload = () => {
      toneRef.current?.stop();
      stopAllMediaTracks(localStreamRef.current);
      stopAllMediaTracks(remoteStreamRef.current);
      groupPeerMapRef.current.forEach((entry) => {
        stopAllMediaTracks(entry.remoteStream);
      });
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

  // --- Group Mesh WebRTC Helpers ---
  const flushGroupPendingCandidates = useCallback(async (entry) => {
    const pc = entry?.pc;
    if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) return;
    const queued = [...(entry.pendingCandidates || [])];
    entry.pendingCandidates = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates
      }
    }
  }, []);

  const createAndSendGroupOffer = useCallback(
    async (peerId, callId, { iceRestart = false } = {}) => {
      const entry = groupPeerMapRef.current.get(String(peerId));
      const pc = entry?.pc;
      if (!pc || !socket?.connected || pc.signalingState === 'closed') return;

      try {
        entry.makingOffer = true;
        if (iceRestart && typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        if (pc.signalingState === 'closed') return;
        await pc.setLocalDescription(offer);
        socket.emit('group:call:offer', {
          callId,
          toUserId: String(peerId),
          sdp: pc.localDescription,
          iceRestart: Boolean(iceRestart),
        });
      } catch {
        // Ignore transient offer races
      } finally {
        entry.makingOffer = false;
      }
    },
    [socket]
  );

  const setupGroupPeerConnection = useCallback(
    async (peerUser, callMeta, stream, preloadedIceServers = null, { resetExisting = false } = {}) => {
      const peerId = String(peerUser?._id || peerUser?.userId || '');
      const myId = user?._id ? String(user._id) : '';
      if (!peerId || !myId || peerId === myId || !stream) return null;

      if (resetExisting && groupPeerMapRef.current.has(peerId)) {
        closeGroupPeerEntry(peerId, { sync: false });
      }

      const existing = groupPeerMapRef.current.get(peerId);
      if (existing?.pc && existing.pc.connectionState !== 'closed') {
        existing.user = { ...existing.user, ...peerUser };
        if (typeof peerUser.audioMuted === 'boolean') existing.audioMuted = peerUser.audioMuted;
        if (typeof peerUser.videoOff === 'boolean') existing.videoOff = peerUser.videoOff;
        syncGroupPeersState();
        return existing;
      }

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

      const entry = {
        userId: peerId,
        user: peerUser,
        pc,
        remoteStream: new MediaStream(),
        pendingCandidates: [],
        makingOffer: false,
        ignoreOffer: false,
        iceRestartAttempted: false,
        reconnectTimer: null,
        failTimer: null,
        audioMuted: Boolean(peerUser.audioMuted),
        videoOff:
          peerUser.videoOff !== undefined
            ? Boolean(peerUser.videoOff)
            : callMeta?.type !== 'video',
        connectionState: 'connecting',
      };

      groupPeerMapRef.current.set(peerId, entry);
      syncGroupPeersState();

      pc.ontrack = (event) => {
        const currentEntry = groupPeerMapRef.current.get(peerId);
        if (!currentEntry || currentEntry.pc !== pc) return;

        const target = currentEntry.remoteStream || new MediaStream();
        if (event.streams && event.streams[0]) {
          event.streams[0].getTracks().forEach((t) => {
            if (!target.getTracks().some((e) => e.id === t.id)) {
              target.addTrack(t);
            }
          });
        } else if (event.track) {
          if (!target.getTracks().some((e) => e.id === event.track.id)) {
            target.addTrack(event.track);
          }
        }
        currentEntry.remoteStream = new MediaStream(target.getTracks());
        syncGroupPeersState();
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && socket?.connected && activeCallRef.current?.callId) {
          socket.emit('group:call:ice-candidate', {
            callId: activeCallRef.current.callId,
            toUserId: peerId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      const handlePeerStateChange = () => {
        const liveEntry = groupPeerMapRef.current.get(peerId);
        if (!liveEntry || liveEntry.pc !== pc) return;

        const state = pc.connectionState || pc.iceConnectionState;
        const iceState = pc.iceConnectionState;

        if (state === 'connected' || iceState === 'connected' || iceState === 'completed') {
          if (liveEntry.reconnectTimer) {
            clearTimeout(liveEntry.reconnectTimer);
            liveEntry.reconnectTimer = null;
          }
          if (liveEntry.failTimer) {
            clearTimeout(liveEntry.failTimer);
            liveEntry.failTimer = null;
          }
          liveEntry.iceRestartAttempted = false;
          liveEntry.connectionState = 'connected';
          syncGroupPeersState();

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
          liveEntry.connectionState = 'reconnecting';
          syncGroupPeersState();

          if (!liveEntry.reconnectTimer && myId > peerId) {
            liveEntry.reconnectTimer = setTimeout(() => {
              liveEntry.reconnectTimer = null;
              if (
                groupPeerMapRef.current.get(peerId)?.pc === pc &&
                (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected') &&
                !liveEntry.iceRestartAttempted &&
                activeCallRef.current?.callId
              ) {
                liveEntry.iceRestartAttempted = true;
                createAndSendGroupOffer(peerId, activeCallRef.current.callId, { iceRestart: true });
              }
            }, 2500);
          }
          return;
        }

        if (iceState === 'failed' || state === 'failed') {
          liveEntry.connectionState = 'reconnecting';
          syncGroupPeersState();

          if (!liveEntry.iceRestartAttempted && myId > peerId && activeCallRef.current?.callId) {
            liveEntry.iceRestartAttempted = true;
            createAndSendGroupOffer(peerId, activeCallRef.current.callId, { iceRestart: true });
          }
        }
      };

      pc.oniceconnectionstatechange = handlePeerStateChange;
      pc.onconnectionstatechange = handlePeerStateChange;

      return entry;
    },
    [
      user?._id,
      socket,
      fetchIceServers,
      closeGroupPeerEntry,
      syncGroupPeersState,
      createAndSendGroupOffer,
    ]
  );

  const processGroupIncomingOffer = useCallback(
    async ({ callId, fromUserId, sdp }, entry) => {
      const pc = entry?.pc;
      const myId = user?._id ? String(user._id) : '';
      if (!pc || !myId || !sdp) return;

      const polite = myId < String(fromUserId);
      const offerCollision = Boolean(entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !polite && offerCollision;
      if (entry.ignoreOffer) return;

      try {
        if (offerCollision && polite) {
          await Promise.all([
            pc.setLocalDescription({ type: 'rollback' }),
            pc.setRemoteDescription(new RTCSessionDescription(sdp)),
          ]);
        } else {
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        }
        await flushGroupPendingCandidates(entry);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (socket?.connected) {
          socket.emit('group:call:answer', {
            callId,
            toUserId: String(fromUserId),
            sdp: pc.localDescription,
          });
        }
      } catch {
        // Ignore transient SDP negotiation glitches
      }
    },
    [user?._id, socket, flushGroupPendingCandidates]
  );

  const connectToGroupParticipants = useCallback(
    async (participants = [], callMeta, stream, iceServers) => {
      const myId = user?._id ? String(user._id) : '';
      if (!myId || !stream || !callMeta?.callId) return;

      for (const participant of participants) {
        const pid = String(participant?._id || participant?.userId || '');
        if (!pid || pid === myId) continue;

        const entry = await setupGroupPeerConnection(participant, callMeta, stream, iceServers, {
          resetExisting: false,
        });
        if (!entry) continue;

        const queuedOffer = groupPendingOffersRef.current.get(pid);
        if (queuedOffer && queuedOffer.callId === callMeta.callId) {
          groupPendingOffersRef.current.delete(pid);
          await processGroupIncomingOffer(queuedOffer, entry);
        } else if (myId > pid) {
          await createAndSendGroupOffer(pid, callMeta.callId);
        }
      }
    },
    [user?._id, setupGroupPeerConnection, processGroupIncomingOffer, createAndSendGroupOffer]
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

      toneRef.current?.unlock();
      callStateRef.current = 'calling';
      setCallState('calling');
      toneRef.current?.start('calling');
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

  // Check whether a group currently has an active call
  const checkActiveGroupCall = useCallback(
    (groupId) => {
      if (!groupId || !socket || !isConnected) return;
      socket.emit('group:call:active', { groupId }, (ack) => {
        if (!ack?.success) return;
        setActiveGroupCalls((prev) => {
          const next = new Map(prev);
          if (ack.activeCall) {
            next.set(String(groupId), ack.activeCall);
          } else {
            next.delete(String(groupId));
          }
          return next;
        });
      });
    },
    [socket, isConnected]
  );

  // Start a new group call or join if one is already running in that group
  const startGroupCall = useCallback(
    async (group, type = 'audio') => {
      if (!group?._id) return;

      if (!socket || !isConnected) {
        showToast('Still connecting to TeleChat. Please wait a moment.', { type: 'error' });
        return;
      }

      if (callStateRef.current !== 'idle') {
        showToast('You are already on another call.', { type: 'info' });
        return;
      }

      if (Array.isArray(group.members) && group.members.length < 2) {
        showToast('Add at least one more member to start a group call.', { type: 'info' });
        return;
      }

      const token = sessionTokenRef.current + 1;
      sessionTokenRef.current = token;
      const callType = type === 'video' ? 'video' : 'audio';

      toneRef.current?.unlock();
      callStateRef.current = 'calling';
      setCallState('calling');
      toneRef.current?.start('calling');
      setIsMuted(false);
      setIsCameraOff(false);
      setFacingMode('user');
      setPartnerAudioMuted(false);
      setPartnerVideoOff(false);
      setGroupPeers([]);

      let stream;
      let iceServers;
      let downgradedToAudio = false;
      try {
        const [mediaResult, fetchedServers] = await Promise.all([
          acquireUserMedia(callType, 'user', { allowAudioFallback: true }),
          fetchIceServers(),
        ]);

        if (sessionTokenRef.current !== token) {
          stopAllMediaTracks(mediaResult.stream);
          return;
        }

        stream = mediaResult.stream;
        iceServers = fetchedServers;
        downgradedToAudio = Boolean(mediaResult.downgradedToAudio);
        localStreamRef.current = stream;
        iceServersCacheRef.current = iceServers;
        setLocalStream(stream);

        if (downgradedToAudio) {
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
        isGroup: true,
        groupId: group._id,
        group,
        type: callType,
        direction: 'outgoing',
        partner: group,
        isCaller: true,
        ringingMemberCount: 0,
        connectedAt: null,
      };
      activeCallRef.current = tempCall;
      setActiveCall(tempCall);

      socket.emit('group:call:start', { groupId: group._id, type: callType }, async (ack) => {
        if (sessionTokenRef.current !== token) {
          if (ack?.success && ack?.call?.callId && socket.connected) {
            socket.emit('group:call:leave', {
              callId: ack.call.callId,
              reason: 'cancelled',
            });
          }
          return;
        }

        if (!ack?.success || !ack?.call) {
          cleanupCallResources({ bumpHistory: true });
          showToast(ack?.message || 'Could not start the group call right now.', {
            type: ack?.status === 'busy' ? 'info' : 'error',
          });
          return;
        }

        const serverCall = ack.call;
        const confirmed = {
          ...tempCall,
          callId: serverCall.callId,
          type: serverCall.type || callType,
          group: serverCall.group || group,
          ringingMemberCount: Number(ack.ringingMemberCount || 0),
          expiresAt: serverCall.expiresAt || null,
          connectedAt: serverCall.connectedAt ? new Date(serverCall.connectedAt).getTime() : null,
        };
        activeCallRef.current = confirmed;
        setActiveCall(confirmed);

        if (ack.joinedExisting) {
          toneRef.current?.stop();
          setCallState('connecting');
          if (downgradedToAudio && socket.connected) {
            socket.emit('group:call:media-state', {
              callId: confirmed.callId,
              audioMuted: false,
              videoOff: true,
            });
          }
          await connectToGroupParticipants(
            serverCall.participants || [],
            confirmed,
            stream,
            iceServers
          );
          return;
        }

        if (callStateRef.current === 'calling') {
          if (confirmed.ringingMemberCount > 0) {
            setCallState('ringing');
            toneRef.current?.start('outgoing');
          } else {
            toneRef.current?.start('calling');
          }
        }
      });
    },
    [
      socket,
      isConnected,
      acquireUserMedia,
      fetchIceServers,
      cleanupCallResources,
      showToast,
      connectToGroupParticipants,
    ]
  );

  // Join an incoming or already-ongoing group call
  const joinGroupCall = useCallback(
    async (callInfo) => {
      if (!callInfo?.groupId && !callInfo?.callId) return;
      if (!socket || !isConnected) {
        showToast('Still connecting to TeleChat. Please wait a moment.', { type: 'error' });
        return;
      }

      const isFromIncomingRing =
        incomingCallRef.current?.isGroup &&
        incomingCallRef.current?.callId &&
        incomingCallRef.current.callId === callInfo.callId;

      if (callStateRef.current !== 'idle' && !isFromIncomingRing) {
        showToast('You are already on another call.', { type: 'info' });
        return;
      }

      const token = sessionTokenRef.current + 1;
      sessionTokenRef.current = token;
      toneRef.current?.unlock();
      toneRef.current?.stop();
      closeIncomingBrowserNotif();

      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate(0);
        } catch {
          // Ignore
        }
      }

      const callType = callInfo.type === 'video' ? 'video' : 'audio';
      const targetGroup = callInfo.group || { _id: callInfo.groupId, name: 'Group' };

      setCallState('connecting');
      setIsMuted(false);
      setIsCameraOff(false);
      setFacingMode('user');
      setGroupPeers([]);

      const callMeta = {
        callId: callInfo.callId || null,
        isGroup: true,
        groupId: callInfo.groupId || targetGroup._id,
        group: targetGroup,
        type: callType,
        direction: 'incoming',
        partner: targetGroup,
        isCaller: false,
        connectedAt: callInfo.connectedAt ? new Date(callInfo.connectedAt).getTime() : null,
      };
      activeCallRef.current = callMeta;
      incomingCallRef.current = null;
      setActiveCall(callMeta);
      setIncomingCall(null);

      try {
        const [mediaResult, iceServers] = await Promise.all([
          acquireUserMedia(callType, 'user', { allowAudioFallback: true }),
          iceServersCacheRef.current
            ? Promise.resolve(iceServersCacheRef.current)
            : fetchIceServers(),
        ]);

        if (sessionTokenRef.current !== token) {
          stopAllMediaTracks(mediaResult.stream);
          return;
        }

        localStreamRef.current = mediaResult.stream;
        iceServersCacheRef.current = iceServers;
        setLocalStream(mediaResult.stream);

        const downgraded = Boolean(mediaResult.downgradedToAudio);
        if (downgraded) {
          setIsCameraOff(true);
          showToast('Camera is busy — joined with microphone only.', { type: 'info' });
        }

        socket.emit(
          'group:call:join',
          { callId: callInfo.callId, groupId: callMeta.groupId },
          async (ack) => {
            if (sessionTokenRef.current !== token) {
              if (ack?.success && ack?.call?.callId && socket.connected) {
                socket.emit('group:call:leave', { callId: ack.call.callId, reason: 'left' });
              }
              return;
            }

            if (!ack?.success || !ack?.call) {
              cleanupCallResources({ bumpHistory: true });
              showToast(ack?.message || 'This group call has already ended.', { type: 'info' });
              return;
            }

            const serverCall = ack.call;
            const confirmed = {
              ...callMeta,
              callId: serverCall.callId,
              groupId: serverCall.groupId,
              group: serverCall.group || targetGroup,
              type: serverCall.type || callType,
              connectedAt: serverCall.connectedAt
                ? new Date(serverCall.connectedAt).getTime()
                : Date.now(),
            };
            activeCallRef.current = confirmed;
            setActiveCall(confirmed);

            if (downgraded && socket.connected) {
              socket.emit('group:call:media-state', {
                callId: confirmed.callId,
                audioMuted: false,
                videoOff: true,
              });
            }

            await connectToGroupParticipants(
              serverCall.participants || [],
              confirmed,
              mediaResult.stream,
              iceServers
            );
          }
        );
      } catch (err) {
        cleanupCallResources({ bumpHistory: true });
        showToast(getMediaErrorMessage(err, callType), { type: 'error' });
      }
    },
    [
      socket,
      isConnected,
      acquireUserMedia,
      fetchIceServers,
      cleanupCallResources,
      showToast,
      connectToGroupParticipants,
    ]
  );

  // Accept incoming call
  const acceptCall = useCallback(async () => {
    const incoming = incomingCallRef.current;
    if (!incoming?.callId || !socket?.connected) return;
    if (incoming.isGroup) {
      await joinGroupCall(incoming);
      return;
    }

    const token = sessionTokenRef.current + 1;
    sessionTokenRef.current = token;
    toneRef.current?.unlock();
    toneRef.current?.stop();
    closeIncomingBrowserNotif();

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
    joinGroupCall,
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
      socket.emit(incoming.isGroup ? 'group:call:decline' : 'call:reject', {
        callId: incoming.callId,
      });
    }
    cleanupCallResources({ bumpHistory: true });
  }, [socket, cleanupCallResources]);

  const endCall = useCallback(() => {
    const current = activeCallRef.current || incomingCallRef.current;
    if (current?.callId && socket?.connected) {
      const isRinging =
        callStateRef.current === 'calling' || callStateRef.current === 'ringing';
      if (current.isGroup) {
        socket.emit('group:call:leave', {
          callId: current.callId,
          reason: isRinging && current.isCaller ? 'cancelled' : 'left',
        });
      } else {
        socket.emit(isRinging && current.isCaller ? 'call:cancel' : 'call:end', {
          callId: current.callId,
          reason: isRinging ? 'cancelled' : 'normal',
        });
      }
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

    const current = activeCallRef.current;
    if (current?.callId && socket?.connected) {
      socket.emit(current.isGroup ? 'group:call:media-state' : 'call:media-state', {
        callId: current.callId,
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

    const current = activeCallRef.current;
    if (current?.callId && socket?.connected) {
      socket.emit(current.isGroup ? 'group:call:media-state' : 'call:media-state', {
        callId: current.callId,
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

      if (groupPeerMapRef.current.size > 0) {
        const senderUpdates = [];
        groupPeerMapRef.current.forEach((entry) => {
          const sender = entry?.pc
            ?.getSenders()
            .find((s) => s.track && s.track.kind === 'video');
          if (sender) {
            senderUpdates.push(sender.replaceTrack(newVideoTrack).catch(() => {}));
          }
        });
        await Promise.all(senderUpdates);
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

    const currentCall = activeCallRef.current;
    const outputTargets = [];
    if (currentCall?.isGroup) {
      groupOutputElsRef.current.forEach((el) => {
        if (el) outputTargets.push(el);
      });
    } else {
      const singleEl =
        currentCall?.type === 'video' ? videoOutputElRef.current : audioOutputElRef.current;
      if (singleEl) outputTargets.push(singleEl);
    }

    const supportedTargets = outputTargets.filter(
      (el) => typeof el.setSinkId === 'function'
    );

    if (supportedTargets.length === 0) {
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
        await Promise.all(
          supportedTargets.map((el) => el.setSinkId(target.deviceId).catch(() => {}))
        );
      }
    } catch {
      // Ignore output switch restrictions cleanly
    }
  }, [isSpeakerOn, showToast]);

  const registerOutputElements = useCallback(({ audioEl, videoEl }) => {
    if (audioEl !== undefined) audioOutputElRef.current = audioEl;
    if (videoEl !== undefined) videoOutputElRef.current = videoEl;
  }, []);

  const registerGroupOutputElement = useCallback((peerId, el) => {
    if (!peerId) return;
    const key = String(peerId);
    if (el) {
      groupOutputElsRef.current.set(key, el);
    } else {
      groupOutputElsRef.current.delete(key);
    }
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

      const kindLabel = type === 'video' ? 'video call' : 'voice call';
      showIncomingBrowserNotif({
        title: `Incoming ${kindLabel}`,
        body: `${caller.name || 'Someone'} is calling you on TeleChat`,
        callId,
      });

      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate([400, 180, 400, 180, 400]);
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

    // --- Group Call Socket Handlers ---
    const handleGroupCallState = ({ groupId, activeCall: callSummary }) => {
      if (!groupId) return;
      setActiveGroupCalls((prev) => {
        const next = new Map(prev);
        if (callSummary) {
          next.set(String(groupId), callSummary);
        } else {
          next.delete(String(groupId));
        }
        return next;
      });
    };

    const handleGroupCallRinging = ({ callId, ringingMemberCount, expiresAt }) => {
      const current = activeCallRef.current;
      if (!current || !current.isGroup || !current.isCaller) return;
      if (!current.callId || current.callId === callId) {
        const nextRingCount =
          ringingMemberCount !== undefined ? ringingMemberCount : current.ringingMemberCount;
        const updated = {
          ...current,
          callId: callId || current.callId,
          ringingMemberCount: nextRingCount,
          expiresAt: expiresAt || current.expiresAt || null,
        };
        activeCallRef.current = updated;
        setActiveCall(updated);

        if (nextRingCount > 0 && callStateRef.current === 'calling') {
          setCallState('ringing');
          toneRef.current?.start('outgoing');
        }
      }
    };

    const handleGroupCallIncoming = (payload) => {
      if (!payload?.callId || !payload?.caller) return;
      if (callStateRef.current !== 'idle') return;

      setIncomingCall({
        callId: payload.callId,
        isGroup: true,
        groupId: payload.groupId,
        group: payload.group,
        partner: payload.group,
        type: payload.type === 'video' ? 'video' : 'audio',
        caller: payload.caller,
        participantCount: payload.participantCount || 1,
        participants: payload.participants || [],
      });
      setCallState('ringing');
      toneRef.current?.start('incoming');

      const kindLabel = payload.type === 'video' ? 'video call' : 'voice call';
      const groupName = payload.group?.name || 'Group';
      showIncomingBrowserNotif({
        title: `Incoming group ${kindLabel}`,
        body: `${payload.caller.name || 'Someone'} started a call in ${groupName}`,
        callId: payload.callId,
      });

      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate([400, 180, 400, 180, 400]);
        } catch {
          // Ignore
        }
      }

      fetchIceServers().then((servers) => {
        if (incomingCallRef.current?.callId === payload.callId) {
          iceServersCacheRef.current = servers;
        }
      });
    };

    const handleGroupCallHandled = ({ callId }) => {
      if (incomingCallRef.current?.isGroup && incomingCallRef.current?.callId === callId) {
        cleanupCallResources({ bumpHistory: true });
      }
    };

    const handleGroupParticipantJoined = async ({
      callId,
      participant,
      connectedAt,
      rejoined,
    }) => {
      const current = activeCallRef.current;
      const stream = localStreamRef.current;
      if (!current?.isGroup || current.callId !== callId || !stream || !participant) return;

      toneRef.current?.stop();
      if (callStateRef.current === 'calling' || callStateRef.current === 'ringing') {
        setCallState('connecting');
      }

      if (connectedAt && !current.connectedAt) {
        const nextCall = { ...current, connectedAt: new Date(connectedAt).getTime() };
        activeCallRef.current = nextCall;
        setActiveCall(nextCall);
      }

      const peerId = String(participant._id || participant.userId || '');
      if (!peerId || peerId === String(user._id)) return;

      const entry = await setupGroupPeerConnection(
        participant,
        current,
        stream,
        iceServersCacheRef.current,
        { resetExisting: Boolean(rejoined) }
      );
      if (!entry) return;

      const queuedOffer = groupPendingOffersRef.current.get(peerId);
      if (queuedOffer && queuedOffer.callId === callId) {
        groupPendingOffersRef.current.delete(peerId);
        await processGroupIncomingOffer(queuedOffer, entry);
      } else if (String(user._id) > peerId) {
        await createAndSendGroupOffer(peerId, callId);
      }
    };

    const handleGroupParticipantLeft = ({ callId, userId: leftUserId }) => {
      const current = activeCallRef.current;
      if (!current?.isGroup || current.callId !== callId || !leftUserId) return;
      closeGroupPeerEntry(leftUserId);
    };

    const handleGroupOffer = async ({ callId, fromUserId, sdp, iceRestart }) => {
      const current = activeCallRef.current;
      if (!current?.isGroup || current.callId !== callId || !fromUserId || !sdp) return;

      const peerId = String(fromUserId);
      const entry = groupPeerMapRef.current.get(peerId);
      if (!entry?.pc) {
        groupPendingOffersRef.current.set(peerId, { callId, fromUserId, sdp, iceRestart });
        return;
      }

      await processGroupIncomingOffer({ callId, fromUserId, sdp }, entry);
    };

    const handleGroupAnswer = async ({ callId, fromUserId, sdp }) => {
      const current = activeCallRef.current;
      if (!current?.isGroup || current.callId !== callId || !fromUserId || !sdp) return;

      const entry = groupPeerMapRef.current.get(String(fromUserId));
      if (!entry?.pc) return;

      try {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await flushGroupPendingCandidates(entry);
      } catch {
        // Ignore transient SDP answer errors
      }
    };

    const handleGroupIceCandidate = async ({ callId, fromUserId, candidate }) => {
      const current = activeCallRef.current;
      if (!current?.isGroup || current.callId !== callId || !fromUserId || !candidate) return;

      const entry = groupPeerMapRef.current.get(String(fromUserId));
      if (!entry) return;

      if (entry.pc && entry.pc.remoteDescription && entry.pc.remoteDescription.type) {
        try {
          await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
          // Ignore stale candidate
        }
      } else {
        entry.pendingCandidates.push(candidate);
      }
    };

    const handleGroupMediaState = ({ callId, userId: peerId, audioMuted, videoOff }) => {
      const current = activeCallRef.current;
      if (!current?.isGroup || current.callId !== callId || !peerId) return;

      const entry = groupPeerMapRef.current.get(String(peerId));
      if (!entry) return;
      entry.audioMuted = Boolean(audioMuted);
      entry.videoOff = Boolean(videoOff);
      syncGroupPeersState();
    };

    const handleGroupCallMissed = ({ callId }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (!activeId || activeId !== callId) return;
      const wasOutgoing = Boolean(activeCallRef.current?.isCaller);
      cleanupCallResources({ bumpHistory: true });
      showToast(wasOutgoing ? 'No one answered the group call.' : 'Missed group call.', {
        type: 'info',
      });
    };

    const handleGroupCallCancelled = ({ callId }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (!activeId || activeId !== callId) return;
      const wasIncoming = Boolean(incomingCallRef.current?.callId === callId);
      cleanupCallResources({ bumpHistory: true });
      if (wasIncoming) {
        showToast('Group call cancelled.', { type: 'info' });
      }
    };

    const handleGroupCallEnded = ({ callId, reason }) => {
      const activeId = activeCallRef.current?.callId || incomingCallRef.current?.callId;
      if (!activeId || activeId !== callId) return;
      cleanupCallResources({ bumpHistory: true });
      if (reason === 'removed') {
        showToast('You were removed from the group.', { type: 'info' });
      } else if (reason === 'group_deleted') {
        showToast('This group was deleted.', { type: 'info' });
      } else if (reason === 'declined') {
        showToast('Group call declined.', { type: 'info' });
      } else {
        showToast('Group call ended.', { type: 'info' });
      }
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
    socket.on('group:call:state', handleGroupCallState);
    socket.on('group:call:ringing', handleGroupCallRinging);
    socket.on('group:call:incoming', handleGroupCallIncoming);
    socket.on('group:call:handled', handleGroupCallHandled);
    socket.on('group:call:participant-joined', handleGroupParticipantJoined);
    socket.on('group:call:participant-left', handleGroupParticipantLeft);
    socket.on('group:call:offer', handleGroupOffer);
    socket.on('group:call:answer', handleGroupAnswer);
    socket.on('group:call:ice-candidate', handleGroupIceCandidate);
    socket.on('group:call:media-state', handleGroupMediaState);
    socket.on('group:call:missed', handleGroupCallMissed);
    socket.on('group:call:cancelled', handleGroupCallCancelled);
    socket.on('group:call:ended', handleGroupCallEnded);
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
      socket.off('group:call:state', handleGroupCallState);
      socket.off('group:call:ringing', handleGroupCallRinging);
      socket.off('group:call:incoming', handleGroupCallIncoming);
      socket.off('group:call:handled', handleGroupCallHandled);
      socket.off('group:call:participant-joined', handleGroupParticipantJoined);
      socket.off('group:call:participant-left', handleGroupParticipantLeft);
      socket.off('group:call:offer', handleGroupOffer);
      socket.off('group:call:answer', handleGroupAnswer);
      socket.off('group:call:ice-candidate', handleGroupIceCandidate);
      socket.off('group:call:media-state', handleGroupMediaState);
      socket.off('group:call:missed', handleGroupCallMissed);
      socket.off('group:call:cancelled', handleGroupCallCancelled);
      socket.off('group:call:ended', handleGroupCallEnded);
      socket.off('disconnect', handleSocketDisconnect);
    };
  }, [
    socket,
    user?._id,
    fetchIceServers,
    setupPeerConnection,
    flushPendingCandidates,
    setupGroupPeerConnection,
    processGroupIncomingOffer,
    createAndSendGroupOffer,
    flushGroupPendingCandidates,
    closeGroupPeerEntry,
    syncGroupPeersState,
    cleanupCallResources,
    showIncomingBrowserNotif,
    showToast,
  ]);

  const value = useMemo(
    () => ({
      callState,
      activeCall,
      incomingCall,
      localStream,
      remoteStream,
      groupPeers,
      activeGroupCalls,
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
      startGroupCall,
      joinGroupCall,
      checkActiveGroupCall,
      acceptCall,
      rejectCall,
      endCall,
      toggleMute,
      toggleCamera,
      flipCamera,
      toggleSpeaker,
      registerOutputElements,
      registerGroupOutputElement,
    }),
    [
      callState,
      activeCall,
      incomingCall,
      localStream,
      remoteStream,
      groupPeers,
      activeGroupCalls,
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
      startGroupCall,
      joinGroupCall,
      checkActiveGroupCall,
      acceptCall,
      rejectCall,
      endCall,
      toggleMute,
      toggleCamera,
      flipCamera,
      toggleSpeaker,
      registerOutputElements,
      registerGroupOutputElement,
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
