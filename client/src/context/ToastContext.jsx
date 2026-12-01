import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ToastContainer from '../components/Toast';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';

export const DEFAULT_TOAST_DURATION = 5000; // 5 seconds
export const MAX_VISIBLE_TOASTS = 3;

const ToastContext = createContext(null);

/**
 * Fires a notification from non-React helpers (e.g. SocketContext event listeners).
 */
export const emitToastEvent = (messageOrError, options = {}) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('telechat:toast', {
      detail: { messageOrError, options },
    })
  );
};

export const ToastProvider = ({ children }) => {
  const [toasts, setToasts] = useState([]);
  const nextIdRef = useRef(1);
  const toastsMirrorRef = useRef([]);

  useEffect(() => {
    toastsMirrorRef.current = toasts;
  }, [toasts]);

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback((messageOrError, options = {}) => {
    const {
      type = 'error',
      duration = DEFAULT_TOAST_DURATION,
      fallback,
      action = null,
    } = options;

    const resolved =
      type === 'error'
        ? getFriendlyErrorMessage(
            messageOrError,
            fallback || FRIENDLY_MESSAGES.DEFAULT
          )
        : String(messageOrError || '').trim();

    if (!resolved) return null;

    const normalizedAction =
      action &&
      typeof action.label === 'string' &&
      action.label.trim() &&
      typeof action.onClick === 'function'
        ? { label: action.label.trim(), onClick: action.onClick }
        : null;

    // Predict target ID outside setState updater so StrictMode double-invocations stay pure
    const existingVisible = toastsMirrorRef.current.find(
      (t) => t.message === resolved && t.type === type
    );
    const candidateId = existingVisible ? existingVisible.id : nextIdRef.current++;

    setToasts((prev) => {
      const existingIndex = prev.findIndex(
        (t) => t.message === resolved && t.type === type
      );

      // Avoid duplicate stacked toasts: reset the timer & refresh any action instead
      if (existingIndex !== -1) {
        return prev.map((item, idx) =>
          idx === existingIndex
            ? {
                ...item,
                duration,
                action: normalizedAction ?? item.action,
                resetKey: item.resetKey + 1,
              }
            : item
        );
      }

      const nextToast = {
        id: candidateId,
        message: resolved,
        type,
        duration,
        action: normalizedAction,
        resetKey: 1,
      };

      // Show at most 3 notifications at once; drop the oldest when a 4th arrives
      return [...prev.slice(-(MAX_VISIBLE_TOASTS - 1)), nextToast];
    });

    return candidateId;
  }, []);

  useEffect(() => {
    const handleEvent = (event) => {
      const detail = event?.detail;
      if (!detail) return;
      showToast(detail.messageOrError, detail.options);
    };

    window.addEventListener('telechat:toast', handleEvent);
    return () => {
      window.removeEventListener('telechat:toast', handleEvent);
    };
  }, [showToast]);

  const toast = useMemo(
    () => ({
      error: (msgOrErr, opts = {}) =>
        showToast(msgOrErr, { ...opts, type: 'error' }),
      success: (msg, opts = {}) =>
        showToast(msg, { ...opts, type: 'success' }),
      info: (msg, opts = {}) =>
        showToast(msg, { ...opts, type: 'info' }),
      show: showToast,
      dismiss: dismissToast,
    }),
    [showToast, dismissToast]
  );

  const contextValue = useMemo(
    () => ({ toast, showToast, dismissToast }),
    [toast, showToast, dismissToast]
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </ToastContext.Provider>
  );
};

export const useToast = () => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used inside a ToastProvider');
  }
  return ctx;
};
