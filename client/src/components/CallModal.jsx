import React, { useEffect, useRef, useState } from 'react';
import { useCall } from '../context/CallContext';
import Avatar from './Avatar';
import { getUserDisplayName } from '../utils/userDisplay';

const formatCallDuration = (totalSeconds) => {
  const secs = Math.max(0, Number(totalSeconds) || 0);
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rem = secs % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(rem)}` : `${pad(mins)}:${pad(rem)}`;
};

const GroupPeerTile = ({ peer, isVideoCall, registerGroupOutputElement }) => {
  const mediaRef = useRef(null);
  const peerUser = peer?.user || { _id: peer?.userId, name: 'Member' };
  const displayName = getUserDisplayName(peerUser);

  const hasLiveVideoTrack = Boolean(
    isVideoCall &&
      !peer.videoOff &&
      peer.stream &&
      peer.stream.getVideoTracks().some((t) => t.readyState === 'live')
  );

  useEffect(() => {
    const el = mediaRef.current;
    registerGroupOutputElement?.(peer.userId, el);
    return () => registerGroupOutputElement?.(peer.userId, null);
  }, [peer.userId, registerGroupOutputElement, isVideoCall]);

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.srcObject = peer.stream || null;
    if (peer.stream) {
      el.play?.().catch(() => {});
    }
  }, [peer.stream, isVideoCall]);

  return (
    <div className={`call-group-tile ${hasLiveVideoTrack ? 'has-video' : 'audio-only'}`}>
      {isVideoCall ? (
        <video
          ref={mediaRef}
          autoPlay
          playsInline
          className={`call-group-tile-video ${hasLiveVideoTrack ? 'visible' : 'hidden'}`}
        />
      ) : (
        <audio ref={mediaRef} autoPlay playsInline />
      )}

      {!hasLiveVideoTrack && (
        <div className="call-group-tile-avatar">
          <Avatar user={peerUser} size={74} />
        </div>
      )}

      {peer.connectionState && peer.connectionState !== 'connected' && (
        <div className="call-group-tile-connecting">
          {peer.connectionState === 'reconnecting' ? 'Reconnecting...' : 'Connecting...'}
        </div>
      )}

      <div className="call-group-tile-footer">
        <span className="call-group-tile-name" title={displayName}>
          {displayName}
        </span>
        {peer.audioMuted && (
          <span className="call-group-tile-muted" aria-label={`${displayName} is muted`}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="1" y1="1" x2="23" y2="23" />
              <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
              <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
            </svg>
          </span>
        )}
      </div>
    </div>
  );
};

const CallModal = () => {
  const {
    callState,
    activeCall,
    incomingCall,
    localStream,
    remoteStream,
    groupPeers,
    isMuted,
    isCameraOff,
    facingMode,
    isSpeakerOn,
    partnerAudioMuted,
    partnerVideoOff,
    elapsedSeconds,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    toggleCamera,
    flipCamera,
    toggleSpeaker,
    registerOutputElements,
    registerGroupOutputElement,
  } = useCall();

  const remoteVideoRef = useRef(null);
  const remoteAudioRef = useRef(null);
  const localVideoRef = useRef(null);
  const pipRef = useRef(null);
  const dragStateRef = useRef(null);

  // Draggable PiP offset relative to viewport top-left when dragged, else null (docked bottom-right)
  const [pipPos, setPipPos] = useState(null);

  const isVisible = callState !== 'idle';
  const isGroupCall = Boolean(incomingCall?.isGroup || activeCall?.isGroup);
  const partner = isGroupCall
    ? incomingCall?.group || activeCall?.group
    : incomingCall?.caller || activeCall?.partner;
  const callType = incomingCall?.type || activeCall?.type || 'audio';
  const isVideoCall = callType === 'video';
  const isIncoming = callState === 'ringing' && Boolean(incomingCall);

  // Reset PiP position whenever a new call session starts or ends
  useEffect(() => {
    if (!isVisible) {
      setPipPos(null);
    }
  }, [isVisible]);

  // Register video/audio output elements with CallContext so speaker sink switching works
  useEffect(() => {
    registerOutputElements({
      audioEl: remoteAudioRef.current,
      videoEl: remoteVideoRef.current,
    });
  }, [registerOutputElements, isVisible, isVideoCall]);

  // Attach remote stream tracks cleanly
  useEffect(() => {
    if (!isVisible) return;

    if (isVideoCall && remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream || null;
      if (remoteStream) {
        remoteVideoRef.current.play?.().catch(() => {});
      }
    }

    if (!isVideoCall && remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream || null;
      if (remoteStream) {
        remoteAudioRef.current.play?.().catch(() => {});
      }
    }
  }, [remoteStream, isVisible, isVideoCall, callState]);

  // Attach local camera stream cleanly
  useEffect(() => {
    if (!isVisible || !isVideoCall || !localVideoRef.current) return;
    localVideoRef.current.srcObject = localStream || null;
    if (localStream) {
      localVideoRef.current.play?.().catch(() => {});
    }
  }, [localStream, isVisible, isVideoCall, callState]);

  // Smooth touch + mouse Pointer Events dragging for self-view PiP
  const handlePipPointerDown = (event) => {
    const pipEl = pipRef.current;
    if (!pipEl) return;
    event.preventDefault();

    const rect = pipEl.getBoundingClientRect();
    dragStateRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    };

    try {
      pipEl.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }
  };

  const handlePipPointerMove = (event) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const margin = 12;
    const bottomSafeMargin = 112;
    const maxX = Math.max(margin, window.innerWidth - drag.width - margin);
    const maxY = Math.max(margin, window.innerHeight - drag.height - bottomSafeMargin);

    const nextX = Math.min(Math.max(margin, event.clientX - drag.offsetX), maxX);
    const nextY = Math.min(Math.max(margin + 52, event.clientY - drag.offsetY), maxY);

    setPipPos({ x: nextX, y: nextY });
  };

  const handlePipPointerUp = (event) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    try {
      pipRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore
    }
  };

  if (!isVisible || !partner) return null;

  const hasRemoteVideoTrack = Boolean(
    remoteStream &&
      remoteStream.getVideoTracks().some((t) => t.readyState === 'live') &&
      !partnerVideoOff
  );

  const totalParticipants = isGroupCall
    ? isIncoming
      ? incomingCall?.participantCount || 1
      : 1 + groupPeers.length
    : 2;

  const statusText = (() => {
    if (isIncoming) {
      if (isGroupCall) {
        const callerName = incomingCall?.caller
          ? getUserDisplayName(incomingCall.caller)
          : 'Someone';
        return `${callerName} started a group ${isVideoCall ? 'video' : 'voice'} call`;
      }
      return isVideoCall ? 'Incoming video call...' : 'Incoming voice call...';
    }
    if (callState === 'calling') return isGroupCall ? 'Calling group...' : 'Calling...';
    if (callState === 'ringing') return isGroupCall ? 'Ringing group...' : 'Ringing...';
    if (callState === 'connecting') return 'Connecting...';
    if (callState === 'reconnecting') return 'Reconnecting...';
    if (callState === 'connected') {
      const durationStr = formatCallDuration(elapsedSeconds);
      return isGroupCall ? `${durationStr} · ${totalParticipants} in call` : durationStr;
    }
    return '';
  })();

  const isCallerWaiting = !isIncoming && (callState === 'calling' || callState === 'ringing');
  const showUnavailableHint =
    !isGroupCall &&
    !isIncoming &&
    callState === 'calling' &&
    activeCall?.callId &&
    activeCall?.calleeOnline === false;
  const groupWaitingMessage =
    isGroupCall && !isIncoming && groupPeers.length === 0
      ? activeCall?.ringingMemberCount === 0
        ? 'Waiting for group members to join...'
        : 'Ringing group members...'
      : '';

  const pipStyle = pipPos
    ? { left: `${pipPos.x}px`, top: `${pipPos.y}px`, right: 'auto', bottom: 'auto' }
    : undefined;

  return (
    <div
      className={`call-overlay ${isGroupCall ? 'is-group-call' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`${isGroupCall ? 'Group ' : ''}${isVideoCall ? 'Video' : 'Voice'} call with ${
        partner.name || 'Group'
      }`}
    >
      {/* Hidden audio output element used for 1-to-1 voice calls */}
      {!isGroupCall && !isVideoCall && <audio ref={remoteAudioRef} autoPlay playsInline />}

      {/* Full-screen remote video stage (1-to-1 video calls) */}
      {!isGroupCall && isVideoCall && (
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          className={`call-remote-video ${hasRemoteVideoTrack ? 'visible' : 'hidden'}`}
        />
      )}

      {/* Subtle dark gradient scrim so top header & controls remain legible over bright video */}
      <div className="call-stage-scrim" aria-hidden="true" />

      {/* Top partner / group banner + Reconnecting / timer badge */}
      <div className="call-top-bar">
        <div className="call-partner-heading">{partner.name || 'Group'}</div>
        {callState === 'reconnecting' ? (
          <div className="call-reconnecting-pill" role="status" aria-live="polite">
            <span className="call-reconnecting-dot" aria-hidden="true" />
            Reconnecting...
          </div>
        ) : (
          <div className="call-status-text">{statusText}</div>
        )}
      </div>

      {/* Group multi-participant grid (active once 1+ remote peers join) */}
      {isGroupCall && !isIncoming && groupPeers.length > 0 && (
        <div
          className={`call-group-grid count-${Math.min(groupPeers.length, 8)}`}
          role="region"
          aria-label="Call participants"
        >
          {groupPeers.map((peer) => (
            <GroupPeerTile
              key={peer.userId}
              peer={peer}
              isVideoCall={isVideoCall}
              registerGroupOutputElement={registerGroupOutputElement}
            />
          ))}
        </div>
      )}

      {/* Centered avatar & pulse when incoming, waiting for group joiners, or 1-to-1 voice/no-video */}
      {((isGroupCall && (isIncoming || groupPeers.length === 0)) ||
        (!isGroupCall && (!isVideoCall || !hasRemoteVideoTrack))) && (
        <div className="call-center-stage">
          <div
            className={`call-avatar-halo ${
              callState === 'ringing' || callState === 'calling' ? 'pulsing' : ''
            }`}
          >
            <Avatar user={partner} size={112} />
          </div>
          {isGroupCall && isIncoming && incomingCall?.caller && (
            <div className="call-remote-badge">
              Invited by {getUserDisplayName(incomingCall.caller)}
            </div>
          )}
          {groupWaitingMessage && (
            <div className="call-remote-badge">{groupWaitingMessage}</div>
          )}
          {showUnavailableHint && (
            <div className="call-remote-badge">Unavailable right now · Calling...</div>
          )}
          {!isGroupCall && partnerAudioMuted && callState === 'connected' && (
            <div className="call-remote-badge">Microphone muted</div>
          )}
          {!isGroupCall && isVideoCall && partnerVideoOff && callState === 'connected' && (
            <div className="call-remote-badge">Camera is off</div>
          )}
        </div>
      )}

      {/* Small draggable local self-view PiP for video calls */}
      {isVideoCall && !isIncoming && (
        <div
          ref={pipRef}
          className={`call-self-pip ${pipPos ? 'is-dragged' : ''}`}
          style={pipStyle}
          onPointerDown={handlePipPointerDown}
          onPointerMove={handlePipPointerMove}
          onPointerUp={handlePipPointerUp}
          onPointerCancel={handlePipPointerUp}
          aria-label="Your camera preview (drag to move)"
        >
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            className={`call-local-video ${facingMode === 'user' ? 'mirrored' : ''} ${
              isCameraOff ? 'camera-off' : ''
            }`}
          />
          {isCameraOff && (
            <div className="call-pip-off-overlay">
              <span>Camera off</span>
            </div>
          )}
        </div>
      )}

      {/* Incoming Call Action Buttons OR In-Call Control Bar */}
      {isIncoming ? (
        <div className="call-incoming-actions">
          <div className="call-control-item">
            <button
              type="button"
              className="call-circle-btn call-btn-danger call-btn-lg"
              onClick={rejectCall}
              aria-label="Decline call"
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.956.956 0 0 1-.29-.7c0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85a.996.996 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
              </svg>
            </button>
            <span className="call-control-label">Decline</span>
          </div>

          <div className="call-control-item">
            <button
              type="button"
              className="call-circle-btn call-btn-accept call-btn-lg"
              onClick={acceptCall}
              aria-label="Accept call"
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
              </svg>
            </button>
            <span className="call-control-label">Accept</span>
          </div>
        </div>
      ) : (
        <div className="call-controls-dock">
          <div className="call-control-item">
            <button
              type="button"
              className={`call-circle-btn ${isSpeakerOn ? 'active' : ''}`}
              onClick={toggleSpeaker}
              aria-label={isSpeakerOn ? 'Turn off speaker' : 'Turn on speaker'}
              aria-pressed={isSpeakerOn}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                {isSpeakerOn ? (
                  <>
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                  </>
                ) : (
                  <line x1="23" y1="9" x2="17" y2="15" />
                )}
              </svg>
            </button>
            <span className="call-control-label">Speaker</span>
          </div>

          {isVideoCall && (
            <div className="call-control-item">
              <button
                type="button"
                className={`call-circle-btn ${isCameraOff ? 'active' : ''}`}
                onClick={toggleCamera}
                aria-label={isCameraOff ? 'Turn camera on' : 'Turn camera off'}
                aria-pressed={isCameraOff}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {isCameraOff ? (
                    <>
                      <path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </>
                  ) : (
                    <>
                      <polygon points="23 7 16 12 23 17 23 7" />
                      <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
                    </>
                  )}
                </svg>
              </button>
              <span className="call-control-label">{isCameraOff ? 'Cam off' : 'Camera'}</span>
            </div>
          )}

          {isVideoCall && (
            <div className="call-control-item">
              <button
                type="button"
                className="call-circle-btn"
                onClick={flipCamera}
                aria-label="Flip camera"
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <path d="M9 13a3 3 0 0 1 5.12-2.12L15 12" />
                  <path d="M15 13a3 3 0 0 1-5.12 2.12L9 14" />
                </svg>
              </button>
              <span className="call-control-label">Flip</span>
            </div>
          )}

          <div className="call-control-item">
            <button
              type="button"
              className={`call-circle-btn ${isMuted ? 'active' : ''}`}
              onClick={toggleMute}
              aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
              aria-pressed={isMuted}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {isMuted ? (
                  <>
                    <line x1="1" y1="1" x2="23" y2="23" />
                    <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                    <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
                    <line x1="12" y1="19" x2="12" y2="23" />
                    <line x1="8" y1="23" x2="16" y2="23" />
                  </>
                ) : (
                  <>
                    <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" y1="19" x2="12" y2="23" />
                    <line x1="8" y1="23" x2="16" y2="23" />
                  </>
                )}
              </svg>
            </button>
            <span className="call-control-label">{isMuted ? 'Unmute' : 'Mute'}</span>
          </div>

          <div className="call-control-item">
            <button
              type="button"
              className="call-circle-btn call-btn-danger"
              onClick={endCall}
              aria-label={isCallerWaiting ? 'Cancel call' : 'End call'}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.956.956 0 0 1-.29-.7c0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85a.996.996 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
              </svg>
            </button>
            <span className="call-control-label">{isCallerWaiting ? 'Cancel' : 'End'}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default CallModal;
