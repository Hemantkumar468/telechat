import React, { createContext, useContext, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { API_URL, handleSessionEnded } from '../utils/api';
import { useAuth } from './AuthContext';
import { emitToastEvent } from './ToastContext';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

const SocketContext = createContext(null);

/**
 * Manages the authenticated Socket.io connection and live online user tracking.
 * Only connects when a logged-in user exists; sends cookies with withCredentials: true.
 */
export const SocketProvider = ({ children }) => {
  const { user } = useAuth();
  const [socket, setSocket] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [socketStatus, setSocketStatus] = useState('disconnected');
  const [onlineUserIds, setOnlineUserIds] = useState(() => new Set());

  const activeUserId = user?._id || null;

  useEffect(() => {
    if (!activeUserId) {
      setSocket(null);
      setIsConnected(false);
      setSocketStatus('disconnected');
      setOnlineUserIds(new Set());
      return;
    }

    setSocketStatus('reconnecting');

    // withCredentials: true sends the httpOnly JWT cookie during the Socket.io handshake
    const newSocket = io(API_URL, {
      withCredentials: true,
    });

    newSocket.on('connect', () => {
      setIsConnected(true);
      setSocketStatus('connected');
    });

    newSocket.on('disconnect', (reason) => {
      setIsConnected(false);
      if (reason !== 'io client disconnect') {
        setSocketStatus('reconnecting');
      } else {
        setSocketStatus('disconnected');
      }
    });

    newSocket.io.on('reconnect_attempt', () => {
      setSocketStatus('reconnecting');
    });

    newSocket.io.on('reconnect_failed', () => {
      setSocketStatus('disconnected');
      emitToastEvent(FRIENDLY_MESSAGES.SOCKET_DISCONNECTED, { type: 'error' });
    });

    newSocket.on('connect_error', (err) => {
      console.error('Socket connection error:', err?.message || 'Handshake failed');
      setIsConnected(false);

      const errCode = err?.data?.code;
      const isAuthFailure =
        errCode === 'AUTH_REQUIRED' ||
        /session has ended|authentication|token/i.test(err?.message || '');

      if (isAuthFailure) {
        setSocketStatus('disconnected');
        newSocket.close();
        handleSessionEnded();
        return;
      }

      setSocketStatus('reconnecting');
    });

    // Global backend socket error notifications
    newSocket.on('error:message', (payload) => {
      if (!payload) return;
      if (payload.code === 'AUTH_REQUIRED') {
        handleSessionEnded();
        return;
      }
      emitToastEvent(payload, { type: 'error' });
    });

    // Full initial snapshot of online user IDs when we connect
    newSocket.on('users:online_list', (userIds) => {
      setOnlineUserIds(new Set(userIds));
    });

    // Incremental online/offline broadcasts
    newSocket.on('user:online', ({ userId }) => {
      setOnlineUserIds((prev) => {
        const next = new Set(prev);
        next.add(userId);
        return next;
      });
    });

    newSocket.on('user:offline', ({ userId }) => {
      setOnlineUserIds((prev) => {
        const next = new Set(prev);
        next.delete(userId);
        return next;
      });
    });

    setSocket(newSocket);

    return () => {
      newSocket.disconnect();
      setSocket(null);
      setIsConnected(false);
      setSocketStatus('disconnected');
    };
  }, [activeUserId]);

  return (
    <SocketContext.Provider
      value={{ socket, isConnected, socketStatus, onlineUserIds }}
    >
      {children}
    </SocketContext.Provider>
  );
};

export const useSocket = () => {
  const context = useContext(SocketContext);
  if (!context) {
    throw new Error('useSocket must be used inside a SocketProvider');
  }
  return context;
};
