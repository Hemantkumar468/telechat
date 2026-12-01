import React, { createContext, useContext, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { API_URL } from '../utils/api';
import { useAuth } from './AuthContext';

const SocketContext = createContext(null);

/**
 * Manages the authenticated Socket.io connection and live online user tracking.
 * Only connects when a logged-in user exists; sends cookies with withCredentials: true.
 */
export const SocketProvider = ({ children }) => {
  const { user } = useAuth();
  const [socket, setSocket] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [onlineUserIds, setOnlineUserIds] = useState(() => new Set());

  useEffect(() => {
    if (!user) {
      setSocket(null);
      setIsConnected(false);
      setOnlineUserIds(new Set());
      return;
    }

    // withCredentials: true sends the httpOnly JWT cookie during the Socket.io handshake
    const newSocket = io(API_URL, {
      withCredentials: true,
    });

    newSocket.on('connect', () => {
      setIsConnected(true);
    });

    newSocket.on('disconnect', () => {
      setIsConnected(false);
    });

    newSocket.on('connect_error', (err) => {
      console.error('Socket connection error:', err.message);
      setIsConnected(false);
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
    };
  }, [user]);

  return (
    <SocketContext.Provider value={{ socket, isConnected, onlineUserIds }}>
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
