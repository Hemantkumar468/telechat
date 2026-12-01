import React, { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

const OfflineBanner = () => {
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const { user } = useAuth();
  const { socketStatus } = useSocket();

  useEffect(() => {
    const handleOffline = () => setIsOffline(true);
    const handleOnline = () => setIsOffline(false);

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  if (isOffline) {
    return (
      <div className="network-banner network-banner-offline" role="alert">
        <span className="network-dot offline" aria-hidden="true" />
        <span>{FRIENDLY_MESSAGES.OFFLINE}</span>
      </div>
    );
  }

  if (user && socketStatus === 'reconnecting') {
    return (
      <div className="network-banner network-banner-reconnecting" role="status">
        <span className="network-dot reconnecting" aria-hidden="true" />
        <span>{FRIENDLY_MESSAGES.SOCKET_RECONNECTING}</span>
      </div>
    );
  }

  return null;
};

export default OfflineBanner;
