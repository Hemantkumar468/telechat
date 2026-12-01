import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import ToastContainer from '../components/Toast';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';

const ToastContext = createContext(null);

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
  const timersRef = useRef({});
  const nextIdRef = useRef(1);

  const dismissToast = useCallback((id) => {
    if (timersRef.current[id]) {
      clearTimeout(timersRef.current[id]);
      delete timersRef.current[id];
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    (messageOrError, { type = 'error', duration = 4500, fallback } = {}) => {
      const resolved =
        type === 'error'
          ? getFriendlyErrorMessage(
              messageOrError,
              fallback || FRIENDLY_MESSAGES.DEFAULT
            )
          : String(messageOrError || '').trim();

      if (!resolved) return null;

      // Avoid stacking identical toasts back-to-back
      let createdId = null;
      setToasts((prev) => {
        const duplicate = prev.find((t) => t.message === resolved && t.type === type);
        if (duplicate) {
          createdId = duplicate.id;
          return prev;
        }
        const id = nextIdRef.current++;
        createdId = id;
        const next = [...prev.slice(-2), { id, message: resolved, type }];
        if (duration > 0) {
          timersRef.current[id] = setTimeout(() => {
            dismissToast(id);
          }, duration);
        }
        return next;
      });

      return createdId;
    },
    [dismissToast]
  );

  useEffect(() => {
    const handleEvent = (event) => {
      const detail = event?.detail;
      if (!detail) return;
      showToast(detail.messageOrError, detail.options);
    };

    window.addEventListener('telechat:toast', handleEvent);
    return () => {
      window.removeEventListener('telechat:toast', handleEvent);
      Object.values(timersRef.current).forEach(clearTimeout);
      timersRef.current = {};
    };
  }, [showToast]);

  return (
    <ToastContext.Provider value={{ showToast, dismissToast }}>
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
