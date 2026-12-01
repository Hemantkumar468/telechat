import React, { useState, useRef, useEffect } from 'react';
import { formatDuration } from '../utils/media';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

const PLAYBACK_SPEEDS = [1, 1.5, 2];

// Module-level pointer guarantees only one voice message plays at a time across the app
let activeAudioElement = null;

const AudioMessagePlayer = ({
  src,
  duration = 0,
  isMine = false,
  messageId = null,
  unavailable = false,
  onRefreshUrl = null,
}) => {
  const audioRef = useRef(null);
  const retriedRefreshRef = useRef(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(duration);
  const [speedIndex, setSpeedIndex] = useState(0);
  const [playbackError, setPlaybackError] = useState('');

  useEffect(() => {
    setMediaDuration(duration);
  }, [duration]);

  useEffect(() => {
    if (src) {
      setPlaybackError('');
      if (retriedRefreshRef.current && audioRef.current) {
        audioRef.current.load();
      }
    }
  }, [src]);

  // Pause and clean up global pointer if this message unmounts
  useEffect(() => {
    const audioEl = audioRef.current;
    return () => {
      if (audioEl) {
        audioEl.pause();
        if (activeAudioElement === audioEl) {
          activeAudioElement = null;
        }
      }
    };
  }, []);

  const effectiveDuration =
    Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : duration || 0;
  const progressPercent =
    effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;

  const togglePlay = async () => {
    const audioEl = audioRef.current;
    if (!audioEl) return;
    setPlaybackError('');

    if (!audioEl.paused) {
      audioEl.pause();
      return;
    }

    // Pause any other currently playing voice message first
    if (activeAudioElement && activeAudioElement !== audioEl) {
      activeAudioElement.pause();
    }
    activeAudioElement = audioEl;
    audioEl.playbackRate = PLAYBACK_SPEEDS[speedIndex];

    try {
      setIsBuffering(true);
      await audioEl.play();
    } catch (err) {
      setIsPlaying(false);
      if (
        !retriedRefreshRef.current &&
        messageId &&
        typeof onRefreshUrl === 'function' &&
        err?.name !== 'NotAllowedError'
      ) {
        retriedRefreshRef.current = true;
        const freshUrl = await onRefreshUrl(messageId);
        if (freshUrl) {
          audioEl.src = freshUrl;
          audioEl.load();
          try {
            await audioEl.play();
            return;
          } catch {
            // Fall through to friendly playback error
          }
        }
      }
      setPlaybackError(FRIENDLY_MESSAGES.AUDIO_PLAYBACK_FAILED);
    } finally {
      setIsBuffering(false);
    }
  };

  const handleSeek = (e) => {
    const nextTime = Number(e.target.value);
    const audioEl = audioRef.current;
    if (!audioEl || !Number.isFinite(nextTime)) return;
    audioEl.currentTime = nextTime;
    setCurrentTime(nextTime);
  };

  const handleCycleSpeed = () => {
    const nextIndex = (speedIndex + 1) % PLAYBACK_SPEEDS.length;
    setSpeedIndex(nextIndex);
    if (audioRef.current) {
      audioRef.current.playbackRate = PLAYBACK_SPEEDS[nextIndex];
    }
  };

  if (unavailable || !src) {
    return (
      <div className="msg-file-unavailable" role="status">
        <span className="msg-unavailable-icon" aria-hidden="true">
          !
        </span>
        <span className="msg-unavailable-text">{FRIENDLY_MESSAGES.FILE_UNAVAILABLE}</span>
      </div>
    );
  }

  return (
    <div className={`audio-player ${isMine ? 'mine' : 'theirs'}`}>
      <audio
        ref={audioRef}
        src={src}
        preload="none"
        onPlay={() => setIsPlaying(true)}
        onPause={() => {
          setIsPlaying(false);
          if (activeAudioElement === audioRef.current) {
            activeAudioElement = null;
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          setCurrentTime(0);
          if (activeAudioElement === audioRef.current) {
            activeAudioElement = null;
          }
        }}
        onTimeUpdate={() => {
          if (audioRef.current) {
            setCurrentTime(audioRef.current.currentTime);
          }
        }}
        onLoadedMetadata={() => {
          const d = audioRef.current?.duration;
          if (Number.isFinite(d) && d > 0) {
            setMediaDuration(d);
          }
        }}
        onWaiting={() => setIsBuffering(true)}
        onCanPlay={() => setIsBuffering(false)}
        onError={async () => {
          setIsPlaying(false);
          setIsBuffering(false);
          if (!retriedRefreshRef.current && messageId && typeof onRefreshUrl === 'function') {
            retriedRefreshRef.current = true;
            const freshUrl = await onRefreshUrl(messageId);
            if (freshUrl) return;
          }
          setPlaybackError(FRIENDLY_MESSAGES.AUDIO_PLAYBACK_FAILED);
        }}
      />

      <button
        type="button"
        className="audio-play-btn"
        onClick={togglePlay}
        aria-label={isPlaying ? 'Pause voice message' : 'Play voice message'}
      >
        {isBuffering ? (
          <span className="audio-mini-spinner" aria-hidden="true" />
        ) : isPlaying ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <rect x="6" y="4" width="4" height="16" rx="1" />
            <rect x="14" y="4" width="4" height="16" rx="1" />
          </svg>
        ) : (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <polygon points="6,4 20,12 6,20" />
          </svg>
        )}
      </button>

      <div className="audio-track-col">
        <input
          type="range"
          min={0}
          max={effectiveDuration || 1}
          step={0.1}
          value={Math.min(currentTime, effectiveDuration || 1)}
          onChange={handleSeek}
          className="audio-progress-slider"
          style={{ '--audio-progress': `${progressPercent}%` }}
          aria-label="Seek voice message"
        />
        <div className="audio-time-row">
          <span>
            {isPlaying || currentTime > 0
              ? formatDuration(currentTime)
              : formatDuration(effectiveDuration)}
          </span>
          {effectiveDuration > 0 && (isPlaying || currentTime > 0) && (
            <span>{formatDuration(effectiveDuration)}</span>
          )}
        </div>
        {playbackError && <div className="audio-error-text">{playbackError}</div>}
      </div>

      <button
        type="button"
        className="audio-speed-btn"
        onClick={handleCycleSpeed}
        aria-label={`Playback speed ${PLAYBACK_SPEEDS[speedIndex]}x`}
        title="Change playback speed"
      >
        {PLAYBACK_SPEEDS[speedIndex]}x
      </button>
    </div>
  );
};

export default AudioMessagePlayer;
