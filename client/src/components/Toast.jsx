import React, { useCallback, useEffect, useRef, useState } from 'react';

const EXIT_ANIMATION_MS = 180;

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const ToastIcon = ({ type }) => {
  if (type === 'error') {
    return (
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
    );
  }
  if (type === 'success') {
    return (
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2">
        <polyline points="20 6 9 17 4 12" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2">
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
};

/**
 * Single auto-dismissing notification with hover/touch/focus pause,
 * keyboard Esc dismissal, optional action button, and shrinking progress bar.
 */
export const ToastItem = ({ toast, onDismiss }) => {
  const [isPaused, setIsPaused] = useState(false);
  const [isClosing, setIsClosing] = useState(false);

  const remainingMsRef = useRef(toast.duration);
  const startedAtRef = useRef(null);
  const timerRef = useRef(null);
  const closeTimerRef = useRef(null);
  const isClosingRef = useRef(false);
  const lastResetKeyRef = useRef(toast.resetKey);

  const startDismiss = useCallback(
    (immediate = false) => {
      if (isClosingRef.current) return;
      isClosingRef.current = true;

      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      if (immediate || prefersReducedMotion()) {
        onDismiss(toast.id);
        return;
      }

      setIsClosing(true);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        onDismiss(toast.id);
      }, EXIT_ANIMATION_MS);
    },
    [onDismiss, toast.id]
  );

  // Reset countdown when a duplicate message refreshes an already-visible toast
  useEffect(() => {
    if (lastResetKeyRef.current !== toast.resetKey) {
      lastResetKeyRef.current = toast.resetKey;
      remainingMsRef.current = toast.duration;
      startedAtRef.current = null;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      isClosingRef.current = false;
      setIsClosing(false);
    }
  }, [toast.resetKey, toast.duration]);

  // Manage remaining-time countdown; safe under React 18 StrictMode double mount/cleanup
  useEffect(() => {
    if (toast.duration <= 0 || isPaused || isClosing) {
      return undefined;
    }

    startedAtRef.current = Date.now();
    const waitMs = Math.max(0, remainingMsRef.current);

    timerRef.current = setTimeout(() => {
      startDismiss(false);
    }, waitMs);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (startedAtRef.current !== null) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed);
        startedAtRef.current = null;
      }
    };
  }, [toast.duration, toast.resetKey, isPaused, isClosing, startDismiss]);

  // Clear any pending exit animation timer if component unmounts
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const handleActionClick = () => {
    if (isClosingRef.current) return;
    const callback = toast.action?.onClick;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    onDismiss(toast.id);
    if (typeof callback === 'function') {
      callback();
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      startDismiss(true);
    }
  };

  const isError = toast.type === 'error';
  const isSuccess = toast.type === 'success';
  const toneClass = isError
    ? 'toast-error'
    : isSuccess
    ? 'toast-success'
    : 'toast-info';

  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      aria-atomic="true"
      className={`toast-item ${toneClass}${isClosing ? ' is-closing' : ''}`}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') setIsPaused(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setIsPaused(false);
      }}
      onPointerDown={(e) => {
        if (e.pointerType !== 'mouse') setIsPaused(true);
      }}
      onPointerUp={(e) => {
        if (e.pointerType !== 'mouse') setIsPaused(false);
      }}
      onPointerCancel={(e) => {
        if (e.pointerType !== 'mouse') setIsPaused(false);
      }}
      onFocusCapture={() => setIsPaused(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setIsPaused(false);
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="toast-content-row">
        <span className="toast-icon" aria-hidden="true">
          <ToastIcon type={toast.type} />
        </span>

        <span className="toast-message">{toast.message}</span>

        {toast.action && (
          <button
            type="button"
            className="toast-action-btn"
            onClick={handleActionClick}
          >
            {toast.action.label}
          </button>
        )}

        <button
          type="button"
          className="toast-close-btn"
          onClick={() => startDismiss(true)}
          aria-label="Close notification"
        >
          <svg
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      {toast.duration > 0 && (
        <div className="toast-progress-track" aria-hidden="true">
          <div
            key={`${toast.id}-${toast.resetKey}`}
            className="toast-progress-fill"
            style={{
              animationDuration: `${toast.duration}ms`,
              animationPlayState: isPaused || isClosing ? 'paused' : 'running',
            }}
          />
        </div>
      )}
    </div>
  );
};

export const ToastContainer = ({ toasts, onDismiss }) => {
  if (!toasts || toasts.length === 0) return null;

  return (
    <div className="toast-stack">
      {toasts.map((item) => (
        <ToastItem key={item.id} toast={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
};

export default ToastContainer;
