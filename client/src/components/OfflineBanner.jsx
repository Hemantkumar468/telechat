import { useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

/**
 * Monitors browser connectivity and socket reconnection state,
 * routing all network notifications through the single auto-dismissing toast system.
 */
const OfflineBanner = () => {
  const { user } = useAuth();
  const { socketStatus } = useSocket();
  const { toast } = useToast();

  const offlineToastIdRef = useRef(null);
  const reconnectingToastIdRef = useRef(null);
  const wasOfflineRef = useRef(
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const prevSocketStatusRef = useRef(socketStatus);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      offlineToastIdRef.current = toast.error(FRIENDLY_MESSAGES.OFFLINE);
    }

    const handleOffline = () => {
      wasOfflineRef.current = true;
      offlineToastIdRef.current = toast.error(FRIENDLY_MESSAGES.OFFLINE);
    };

    const handleOnline = () => {
      if (offlineToastIdRef.current) {
        toast.dismiss(offlineToastIdRef.current);
        offlineToastIdRef.current = null;
      }
      if (wasOfflineRef.current) {
        wasOfflineRef.current = false;
        toast.success('Back online.');
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [toast]);

  useEffect(() => {
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const prevStatus = prevSocketStatusRef.current;
    prevSocketStatusRef.current = socketStatus;

    if (
      user &&
      !isOffline &&
      socketStatus === 'reconnecting' &&
      prevStatus !== 'reconnecting'
    ) {
      reconnectingToastIdRef.current = toast.info(
        FRIENDLY_MESSAGES.SOCKET_RECONNECTING
      );
    } else if (socketStatus === 'connected' && reconnectingToastIdRef.current) {
      toast.dismiss(reconnectingToastIdRef.current);
      reconnectingToastIdRef.current = null;
    }
  }, [user, socketStatus, toast]);

  return null;
};

export default OfflineBanner;
