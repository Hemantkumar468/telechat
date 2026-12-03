import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  formatStatusClockTime,
  formatStatusRelativeTime,
  STATUS_AUTO_ADVANCE_MS,
} from '../utils/statusUtils';
import { trapTabKey } from '../utils/focusTrap';
import Avatar from './Avatar';

const StatusViewerModal = ({
  isOpen,
  groups = [],
  initialGroupIndex = 0,
  initialStatusIndex = 0,
  onClose,
  onStatusViewed,
  onStatusLiked,
  onStatusDeleted,
  onOpenReplyChat,
  onAddMoreStatus,
  onToast,
}) => {
  const [groupIdx, setGroupIdx] = useState(initialGroupIndex);
  const [statusIdx, setStatusIdx] = useState(initialStatusIndex);
  const [progress, setProgress] = useState(0); // 0 -> 1 for current bar
  const [mediaReady, setMediaReady] = useState(true);
  const [isHolding, setIsHolding] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [isVideoMuted, setIsVideoMuted] = useState(false);

  // Reply & Like state (contact statuses only)
  const [replyText, setReplyText] = useState('');
  const [isReplyingFocused, setIsReplyingFocused] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);
  const [likingStatus, setLikingStatus] = useState(false);

  // Owner-only drawers & delete confirm
  const [viewersOpen, setViewersOpen] = useState(false);
  const [viewersList, setViewersList] = useState([]);
  const [viewersTotal, setViewersTotal] = useState(0);
  const [likesTotal, setLikesTotal] = useState(0);
  const [loadingViewers, setLoadingViewers] = useState(false);
  const [viewersError, setViewersError] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const modalRef = useRef(null);
  const videoRef = useRef(null);
  const rafRef = useRef(null);
  const lastTickRef = useRef(0);
  const elapsedMsRef = useRef(0);
  const markedViewedSetRef = useRef(new Set());
  const gestureRef = useRef(null);
  const holdTimerRef = useRef(null);
  const wasOpenRef = useRef(false);
  const goNextRef = useRef(() => { });
  const onStatusViewedRef = useRef(onStatusViewed);
  const onToastRef = useRef(onToast);

  useEffect(() => {
    onStatusViewedRef.current = onStatusViewed;
  }, [onStatusViewed]);

  useEffect(() => {
    onToastRef.current = onToast;
  }, [onToast]);

  // Sync starting group/status indices whenever viewer freshly opens
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setGroupIdx(initialGroupIndex);
      setStatusIdx(initialStatusIndex);
      setProgress(0);
      elapsedMsRef.current = 0;
      setDragY(0);
      setIsHolding(false);
      setReplyText('');
      setIsReplyingFocused(false);
      setViewersOpen(false);
      setConfirmDeleteOpen(false);
      setDeleting(false);
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      setIsHolding(false);
      setDragY(0);
      setViewersOpen(false);
      setConfirmDeleteOpen(false);
    }
  }, [isOpen, initialGroupIndex, initialStatusIndex]);

  // Clamp indices safely if a status or group is removed while viewer is open (e.g., deleted or expired)
  useEffect(() => {
    if (!isOpen) return;
    if (!groups || groups.length === 0) {
      onClose();
      return;
    }
    const safeG = Math.min(groupIdx, groups.length - 1);
    if (safeG !== groupIdx) {
      setGroupIdx(safeG);
      setStatusIdx(0);
      return;
    }
    const list = groups[safeG]?.statuses || [];
    if (list.length === 0) {
      onClose();
      return;
    }
    const safeS = Math.min(statusIdx, list.length - 1);
    if (safeS !== statusIdx) {
      setStatusIdx(safeS);
    }
  }, [isOpen, groups, groupIdx, statusIdx, onClose]);

  const currentGroup = isOpen ? groups[groupIdx] || null : null;
  const currentStatuses = currentGroup?.statuses || [];
  const currentStatus = currentStatuses[statusIdx] || null;
  const isOwner = Boolean(currentGroup?.isMine || currentStatus?.isMine);
  const ownerUser = currentGroup?.owner || currentStatus?.owner || null;

  const isPaused =
    isHolding ||
    isReplyingFocused ||
    sendingReply ||
    viewersOpen ||
    confirmDeleteOpen ||
    deleting ||
    !mediaReady;

  const goNext = useCallback(() => {
    if (!currentGroup) {
      onClose();
      return;
    }
    if (statusIdx + 1 < currentStatuses.length) {
      setStatusIdx(statusIdx + 1);
      return;
    }
    if (groupIdx + 1 < groups.length) {
      const nextGroup = groups[groupIdx + 1];
      const firstUnseenIdx = (nextGroup.statuses || []).findIndex((s) => !s.viewedByMe);
      setGroupIdx(groupIdx + 1);
      setStatusIdx(firstUnseenIdx >= 0 ? firstUnseenIdx : 0);
      return;
    }
    onClose();
  }, [currentGroup, currentStatuses.length, statusIdx, groupIdx, groups, onClose]);

  useEffect(() => {
    goNextRef.current = goNext;
  }, [goNext]);

  const goPrev = useCallback(() => {
    if (statusIdx > 0) {
      setStatusIdx(statusIdx - 1);
      return;
    }
    if (groupIdx > 0) {
      const prevGroup = groups[groupIdx - 1];
      const prevCount = prevGroup?.statuses?.length || 1;
      setGroupIdx(groupIdx - 1);
      setStatusIdx(Math.max(0, prevCount - 1));
      return;
    }
    // Restart current first story
    elapsedMsRef.current = 0;
    setProgress(0);
    if (videoRef.current) {
      videoRef.current.currentTime = 0;
      videoRef.current.play().catch(() => { });
    }
  }, [statusIdx, groupIdx, groups]);

  // Reset timers and mark viewed ONLY when opening or switching to a different status item
  useEffect(() => {
    if (!isOpen || !currentStatus) return;

    elapsedMsRef.current = 0;
    lastTickRef.current = 0;
    setProgress(0);
    setViewersOpen(false);
    setConfirmDeleteOpen(false);

    // Handle status expiry while open
    if (
      currentStatus.expiresAt &&
      new Date(currentStatus.expiresAt).getTime() <= Date.now()
    ) {
      onToastRef.current?.('This status expired.', { type: 'info' });
      goNextRef.current();
      return;
    }

    const needsWaitLoad =
      (currentStatus.type === 'image' || currentStatus.type === 'video') &&
      Boolean(currentStatus.mediaUrl) &&
      !currentStatus.unavailable;
    setMediaReady(!needsWaitLoad);

    if (
      !isOwner &&
      !currentStatus.viewedByMe &&
      !markedViewedSetRef.current.has(currentStatus._id)
    ) {
      markedViewedSetRef.current.add(currentStatus._id);
      const targetOwnerId = ownerUser?._id;
      apiFetch(`/api/status/${currentStatus._id}/view`, { method: 'POST' })
        .then(() => {
          onStatusViewedRef.current?.(targetOwnerId, currentStatus._id);
        })
        .catch(() => {
          // If expired mid-view or unavailable, fail quietly without disrupting viewer
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, currentStatus?._id]);

  // Progress bar animation & auto-advance (5s for text/image; video duration for video)
  useEffect(() => {
    if (!isOpen || !currentStatus) return undefined;

    if (currentStatus.type === 'video' && !currentStatus.unavailable) {
      const videoEl = videoRef.current;
      if (videoEl) {
        if (isPaused) {
          videoEl.pause();
        } else {
          videoEl.play().catch(() => {
            // Fallback for browsers blocking initial unmuted autoplay
            videoEl.muted = true;
            setIsVideoMuted(true);
            videoEl.play().catch(() => { });
          });
        }
      }

      if (isPaused) {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        return undefined;
      }

      const tickVideo = () => {
        const vid = videoRef.current;
        if (vid && Number.isFinite(vid.duration) && vid.duration > 0) {
          setProgress(Math.min(1, vid.currentTime / vid.duration));
        }
        rafRef.current = requestAnimationFrame(tickVideo);
      };
      rafRef.current = requestAnimationFrame(tickVideo);

      return () => {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
      };
    }

    // Text or Image: 5 seconds auto-advance
    if (isPaused) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      lastTickRef.current = 0;
      return undefined;
    }

    const durationMs = STATUS_AUTO_ADVANCE_MS;
    lastTickRef.current = performance.now();

    const step = (now) => {
      const dt = now - (lastTickRef.current || now);
      lastTickRef.current = now;
      elapsedMsRef.current += dt;
      const ratio = Math.min(1, elapsedMsRef.current / durationMs);
      setProgress(ratio);
      if (ratio >= 1) {
        goNextRef.current();
        return;
      }
      rafRef.current = requestAnimationFrame(step);
    };

    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [isOpen, currentStatus?._id, currentStatus?.type, currentStatus?.unavailable, isPaused]);

  // Keyboard navigation + Escape + focus trapping
  useEffect(() => {
    if (!isOpen) return undefined;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (confirmDeleteOpen) {
          if (!deleting) setConfirmDeleteOpen(false);
        } else if (viewersOpen) {
          setViewersOpen(false);
        } else {
          onClose();
        }
        return;
      }

      if (!isReplyingFocused && !viewersOpen && !confirmDeleteOpen) {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          goNext();
          return;
        }
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          goPrev();
          return;
        }
        if (event.key === ' ') {
          event.preventDefault();
          setIsHolding((prev) => !prev);
          return;
        }
      }

      trapTabKey(event, modalRef.current);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [
    isOpen,
    confirmDeleteOpen,
    deleting,
    viewersOpen,
    isReplyingFocused,
    onClose,
    goNext,
    goPrev,
  ]);

  const loadViewersList = useCallback(async () => {
    if (!currentStatus?._id || !isOwner) return;
    setLoadingViewers(true);
    setViewersError('');
    try {
      const data = await apiFetch(
        `/api/status/${currentStatus._id}/viewers?limit=50`
      );
      setViewersList(data.viewers || []);
      setViewersTotal(
        typeof data.viewersCount === 'number'
          ? data.viewersCount
          : (data.viewers || []).length
      );
      setLikesTotal(
        typeof data.likesCount === 'number' ? data.likesCount : 0
      );
    } catch (error) {
      setViewersError(
        getFriendlyErrorMessage(error, 'Could not load viewer list.')
      );
    } finally {
      setLoadingViewers(false);
    }
  }, [currentStatus?._id, isOwner]);

  useEffect(() => {
    if (isOpen && viewersOpen && isOwner && currentStatus?._id) {
      loadViewersList();
    }
  }, [
    isOpen,
    viewersOpen,
    isOwner,
    currentStatus?._id,
    currentStatus?.viewersCount,
    currentStatus?.likesCount,
    loadViewersList,
  ]);

  const handleOpenViewers = () => {
    setViewersOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (!currentStatus?._id || deleting) return;
    setDeleting(true);
    try {
      const deletedId = currentStatus._id;
      await apiFetch(`/api/status/${deletedId}`, { method: 'DELETE' });
      onToast('Status deleted.', { type: 'success' });
      setConfirmDeleteOpen(false);
      onStatusDeleted?.(deletedId, ownerUser?._id);
    } catch (error) {
      onToast(
        getFriendlyErrorMessage(error, 'Could not delete status. Please try again.'),
        { type: 'error' }
      );
    } finally {
      setDeleting(false);
    }
  };

  const handleSendReply = async (event) => {
    event.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || !currentStatus?._id || sendingReply || isOwner) return;

    setSendingReply(true);
    try {
      await apiFetch(`/api/status/${currentStatus._id}/reply`, {
        method: 'POST',
        body: { text: trimmed },
      });
      setReplyText('');
      setIsReplyingFocused(false);
      onToast('Reply sent.', {
        type: 'success',
        action: ownerUser?._id
          ? {
            label: 'Open chat',
            onClick: () => {
              onClose();
              onOpenReplyChat?.(ownerUser);
            },
          }
          : null,
      });
    } catch (error) {
      onToast(
        getFriendlyErrorMessage(error, 'Could not send reply. Please try again.'),
        { type: 'error' }
      );
    } finally {
      setSendingReply(false);
    }
  };

  const handleToggleLike = async () => {
    if (!currentStatus?._id || isOwner || likingStatus) return;
    const statusId = currentStatus._id;
    const targetOwnerId = ownerUser?._id;
    const prevLiked = Boolean(currentStatus.likedByMe);
    const optimisticLiked = !prevLiked;

    setLikingStatus(true);
    onStatusLiked?.(targetOwnerId, statusId, optimisticLiked);
    try {
      const res = await apiFetch(`/api/status/${statusId}/like`, {
        method: 'POST',
      });
      if (typeof res?.liked === 'boolean' && res.liked !== optimisticLiked) {
        onStatusLiked?.(targetOwnerId, statusId, res.liked);
      }
    } catch (error) {
      onStatusLiked?.(targetOwnerId, statusId, prevLiked);
      onToast(
        getFriendlyErrorMessage(error, 'Could not update status like.'),
        { type: 'error' }
      );
    } finally {
      setLikingStatus(false);
    }
  };

  // Touch & mouse gestures: hold to pause, swipe down to close, tap left/right for prev/next
  const handleStagePointerDown = (e) => {
    if (e.target.closest('.status-viewer-interactive')) return;
    if (viewersOpen || confirmDeleteOpen) return;

    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    gestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTime: Date.now(),
      moved: false,
      swipingDown: false,
      held: false,
    };

    holdTimerRef.current = setTimeout(() => {
      if (gestureRef.current && !gestureRef.current.swipingDown) {
        gestureRef.current.held = true;
        setIsHolding(true);
      }
    }, 160);
  };

  const handleStagePointerMove = (e) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      g.moved = true;
    }

    if (dy > 14 && Math.abs(dy) > Math.abs(dx)) {
      g.swipingDown = true;
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      setIsHolding(true);
      setDragY(Math.min(260, dy));
    }
  };

  const handleStagePointerEnd = (e) => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }

    const g = gestureRef.current;
    gestureRef.current = null;
    if (!g || g.pointerId !== e.pointerId) {
      setIsHolding(false);
      setDragY(0);
      return;
    }

    const dy = e.clientY - g.startY;
    const elapsed = Date.now() - g.startTime;
    setIsHolding(false);

    if (g.swipingDown && (dy > 100 || (dy > 60 && elapsed < 280))) {
      setDragY(0);
      onClose();
      return;
    }
    setDragY(0);

    // Treat quick non-swiping, non-held press as left/right tap navigation
    if (!g.moved && !g.held && elapsed < 250 && e.button !== 2) {
      const rect = e.currentTarget.getBoundingClientRect();
      const relX = e.clientX - rect.left;
      if (relX < rect.width * 0.3) {
        goPrev();
      } else {
        goNext();
      }
    }
  };

  if (!isOpen || !currentStatus) return null;

  const ownerViewsCount = currentStatus.viewersCount || 0;
  const ownerLikesCount = currentStatus.likesCount || 0;
  const likedByMe = Boolean(currentStatus.likedByMe);
  const swipeOpacity = Math.max(0.45, 1 - dragY / 420);

  return (
    <div
      ref={modalRef}
      className="status-viewer-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${ownerUser?.name || 'Status'} status update`}
    >
      <div
        className={`status-viewer-stage ${dragY > 0 ? 'dragging' : ''}`}
        style={{
          transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
          opacity: swipeOpacity,
        }}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
      >
        {/* Top Progress Bars + Author Header */}
        <div
          className={`status-viewer-top-chrome ${isHolding && dragY === 0 ? 'dimmed' : ''
            }`}
        >
          <div className="status-progress-bars" role="presentation">
            {currentStatuses.map((st, idx) => {
              const pct =
                idx < statusIdx
                  ? 100
                  : idx === statusIdx
                    ? Math.round(progress * 100)
                    : 0;
              return (
                <div key={st._id || idx} className="status-progress-track">
                  <div
                    className="status-progress-fill"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              );
            })}
          </div>

          <div className="status-viewer-header status-viewer-interactive">
            <div className="status-viewer-author">
              <button
                type="button"
                className="status-viewer-icon-btn"
                onClick={onClose}
                aria-label="Close status viewer"
              >
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="19" y1="12" x2="5" y2="12" />
                  <polyline points="12 19 5 12 12 5" />
                </svg>
              </button>

              <Avatar user={ownerUser} size={38} />
              <div className="status-viewer-author-meta">
                <div className="status-viewer-author-name">
                  {isOwner ? 'My status' : ownerUser?.name}
                </div>
                <div className="status-viewer-author-time">
                  {formatStatusRelativeTime(currentStatus.createdAt)}
                  {isHolding && dragY === 0 ? ' · Paused' : ''}
                </div>
              </div>
            </div>

            <div className="status-viewer-header-actions">
              {currentStatus.type === 'video' && !currentStatus.unavailable && (
                <button
                  type="button"
                  className="status-viewer-icon-btn"
                  onClick={() => {
                    const nextMuted = !isVideoMuted;
                    setIsVideoMuted(nextMuted);
                    if (videoRef.current) videoRef.current.muted = nextMuted;
                  }}
                  aria-label={isVideoMuted ? 'Unmute video' : 'Mute video'}
                >
                  {isVideoMuted ? (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <line x1="23" y1="9" x2="17" y2="15" />
                      <line x1="17" y1="9" x2="23" y2="15" />
                    </svg>
                  ) : (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    </svg>
                  )}
                </button>
              )}

              {isOwner && (
                <>
                  {typeof onAddMoreStatus === 'function' && (
                    <button
                      type="button"
                      className="status-viewer-icon-btn"
                      onClick={() => {
                        onClose();
                        onAddMoreStatus();
                      }}
                      aria-label="Add another status"
                      title="Add status"
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <line x1="12" y1="5" x2="12" y2="19" />
                        <line x1="5" y1="12" x2="19" y2="12" />
                      </svg>
                    </button>
                  )}

                  <button
                    type="button"
                    className="status-viewer-icon-btn danger"
                    onClick={() => setConfirmDeleteOpen(true)}
                    aria-label="Delete status"
                    title="Delete status"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                  </button>
                </>
              )}

              <button
                type="button"
                className="status-viewer-icon-btn"
                onClick={onClose}
                aria-label="Close"
              >
                &times;
              </button>
            </div>
          </div>
        </div>

        {/* Status Story Content */}
        <div
          className="status-viewer-content"
          style={
            currentStatus.type === 'text'
              ? { backgroundColor: currentStatus.backgroundColor || '#0f766e' }
              : undefined
          }
        >
          {currentStatus.type === 'text' ? (
            <div className="status-viewer-text-card">{currentStatus.text}</div>
          ) : currentStatus.unavailable || !currentStatus.mediaUrl ? (
            <div className="status-viewer-unavailable">
              This status media is unavailable.
            </div>
          ) : currentStatus.type === 'image' ? (
            <>
              {!mediaReady && <div className="spinner" aria-label="Loading image" />}
              <img
                src={currentStatus.mediaUrl}
                alt={currentStatus.caption || 'Status photo'}
                className={`status-viewer-media ${mediaReady ? 'ready' : ''}`}
                decoding="async"
                onLoad={() => setMediaReady(true)}
                onError={() => setMediaReady(true)}
                draggable={false}
              />
            </>
          ) : (
            <>
              {!mediaReady && <div className="spinner" aria-label="Loading video" />}
              <video
                key={currentStatus._id}
                ref={videoRef}
                src={currentStatus.mediaUrl}
                muted={isVideoMuted}
                playsInline
                autoPlay
                className={`status-viewer-media ${mediaReady ? 'ready' : ''}`}
                onLoadedData={() => setMediaReady(true)}
                onCanPlay={() => setMediaReady(true)}
                onEnded={goNext}
                onError={() => setMediaReady(true)}
              />
            </>
          )}

          {currentStatus.caption && currentStatus.type !== 'text' && (
            <div className="status-viewer-caption">{currentStatus.caption}</div>
          )}

          {/* Desktop / Screen-Reader Prev & Next Buttons */}
          <button
            type="button"
            className="status-viewer-nav-arrow prev status-viewer-interactive"
            onClick={goPrev}
            aria-label="Previous status"
          >
            &lsaquo;
          </button>
          <button
            type="button"
            className="status-viewer-nav-arrow next status-viewer-interactive"
            onClick={goNext}
            aria-label="Next status"
          >
            &rsaquo;
          </button>
        </div>

        {/* Bottom Chrome: Owner Viewed by N OR Contact Reply Input + Heart Like */}
        <div className="status-viewer-bottom status-viewer-interactive">
          {isOwner ? (
            <button
              type="button"
              className="status-viewed-by-btn"
              onClick={handleOpenViewers}
              aria-label={`Viewed by ${ownerViewsCount} ${ownerViewsCount === 1 ? 'person' : 'people'
                }${ownerLikesCount > 0 ? `, liked by ${ownerLikesCount}` : ''}`}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              <span>Viewed by {ownerViewsCount}</span>
              {ownerLikesCount > 0 && (
                <span className="status-viewed-likes-pill" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                  </svg>
                  {ownerLikesCount}
                </span>
              )}
            </button>
          ) : (
            <form className="status-reply-bar" onSubmit={handleSendReply}>
              <input
                type="text"
                className="status-reply-input"
                value={replyText}
                maxLength={1000}
                onFocus={() => setIsReplyingFocused(true)}
                onBlur={() => setIsReplyingFocused(false)}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder={`Reply to ${ownerUser?.name || 'status'}...`}
                aria-label={`Reply to ${ownerUser?.name || 'status'}`}
                disabled={sendingReply}
              />
              <button
                type="button"
                className={`status-like-btn ${likedByMe ? 'liked' : ''}`}
                onClick={handleToggleLike}
                disabled={likingStatus}
                aria-pressed={likedByMe}
                aria-label={likedByMe ? 'Unlike status' : 'Like status'}
                title={likedByMe ? 'Unlike' : 'Like'}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill={likedByMe ? 'currentColor' : 'none'}
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
                </svg>
              </button>
              <button
                type="submit"
                className="status-reply-send-btn"
                disabled={!replyText.trim() || sendingReply}
                aria-label="Send status reply"
              >
                {sendingReply ? (
                  '...'
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <line x1="22" y1="2" x2="11" y2="13" />
                    <polygon points="22 2 15 22 11 13 2 9 22 2" />
                  </svg>
                )}
              </button>
            </form>
          )}
        </div>
      </div>

      {/* Owner Viewers Bottom Sheet */}
      {viewersOpen && isOwner && (
        <div
          className="status-sheet-backdrop status-viewer-interactive"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setViewersOpen(false);
          }}
        >
          <div
            className="status-viewers-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Status viewers"
          >
            <div className="status-viewers-header">
              <h4>
                Viewed by {viewersTotal || ownerViewsCount}
                {(likesTotal || ownerLikesCount) > 0 && (
                  <span className="status-viewed-likes-pill inline">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                    </svg>
                    {likesTotal || ownerLikesCount}
                  </span>
                )}
              </h4>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setViewersOpen(false)}
                aria-label="Close viewers list"
              >
                &times;
              </button>
            </div>

            <div className="status-viewers-body">
              {loadingViewers ? (
                <div className="status-picker-empty">Loading viewers...</div>
              ) : viewersError ? (
                <div className="status-error-card">
                  <span>{viewersError}</span>
                  <button
                    type="button"
                    className="retry-inline-btn"
                    onClick={loadViewersList}
                  >
                    Try again
                  </button>
                </div>
              ) : viewersList.length === 0 ? (
                <div className="status-picker-empty">
                  No one has viewed this status yet.
                </div>
              ) : (
                viewersList.map((entry) => (
                  <div
                    key={entry.user?._id || entry.viewedAt}
                    className="status-viewer-list-row"
                  >
                    <Avatar user={entry.user} size={38} />
                    <div className="status-viewer-list-copy">
                      <span className="status-picker-name">
                        {entry.user?.name || 'Contact'}
                      </span>
                      <div className="status-viewer-list-right">
                        {entry.liked && (
                          <span
                            className="status-viewer-liked-badge"
                            aria-label="Liked your status"
                            title="Liked"
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                            </svg>
                          </span>
                        )}
                        <span className="status-viewer-list-time">
                          {formatStatusClockTime(entry.viewedAt)}
                        </span>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Owner Delete Confirmation */}
      {confirmDeleteOpen && isOwner && (
        <div
          className="status-sheet-backdrop status-viewer-interactive"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) setConfirmDeleteOpen(false);
          }}
        >
          <div
            className="msg-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Delete status"
          >
            <h4>Delete this status?</h4>
            <p>It will be permanently removed for everyone.</p>
            <div className="msg-confirm-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={deleting}
                onClick={() => setConfirmDeleteOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={deleting}
                onClick={handleConfirmDelete}
              >
                {deleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StatusViewerModal;
