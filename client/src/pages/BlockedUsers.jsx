import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import Avatar from '../components/Avatar';
import FormError from '../components/FormError';
import FullPageError from '../components/FullPageError';

const BlockedUsers = () => {
  const navigate = useNavigate();
  const { socket } = useSocket();
  const { showToast } = useToast();

  const [blocks, setBlocks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [unblockingId, setUnblockingId] = useState(null);

  const loadBlocks = useCallback(async () => {
    setLoadError('');
    setActionError('');
    try {
      const data = await apiFetch('/api/blocks');
      setBlocks(data.blocks || []);
    } catch (err) {
      setLoadError(
        getFriendlyErrorMessage(err, 'Could not load your blocked list. Please try again.')
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBlocks();
  }, [loadBlocks]);

  // Keep blocked list synced if changed in another browser tab
  useEffect(() => {
    if (!socket) return undefined;

    const handleRefresh = () => {
      loadBlocks();
    };

    socket.on('user:blocked', handleRefresh);
    socket.on('user:unblocked', handleRefresh);

    return () => {
      socket.off('user:blocked', handleRefresh);
      socket.off('user:unblocked', handleRefresh);
    };
  }, [socket, loadBlocks]);

  const handleUnblock = async (userId) => {
    if (unblockingId) return;
    setUnblockingId(userId);
    setActionError('');

    try {
      await apiFetch(`/api/blocks/${userId}`, { method: 'DELETE' });
      setBlocks((prev) => prev.filter((b) => b.blocked?._id !== userId));
      showToast('User unblocked.', { type: 'success' });
    } catch (err) {
      const msg = getFriendlyErrorMessage(
        err,
        'Could not unblock this person. Please try again.'
      );
      setActionError(msg);
      showToast(msg, { type: 'error' });
    } finally {
      setUnblockingId(null);
    }
  };

  if (loadError && !loading && blocks.length === 0) {
    return (
      <FullPageError
        title="Could not load blocked users"
        message={loadError}
        actionLabel="Try again"
        onAction={() => {
          setLoading(true);
          loadBlocks();
        }}
        secondaryLabel="Back to Chats"
        onSecondary={() => navigate('/chat')}
      />
    );
  }

  return (
    <div className="screen-center">
      <div className="auth-card blocked-card">
        <h1 className="auth-title">Blocked Users</h1>
        <p className="auth-subtitle" style={{ marginBottom: '1rem' }}>
          Blocked users cannot search for you, send connection requests, or message you.
        </p>

        <FormError message={actionError} />

        <div className="blocked-list">
          {loading ? (
            <div className="sidebar-empty">Loading blocked users...</div>
          ) : blocks.length === 0 ? (
            <div className="sidebar-empty">You have not blocked anyone.</div>
          ) : (
            blocks.map((entry) => {
              const target = entry.blocked;
              if (!target) return null;

              return (
                <div key={entry._id} className="blocked-row">
                  <div className="blocked-user-info">
                    <Avatar user={target} size={42} />
                    <div className="blocked-user-text">
                      <div className="user-name">{target.name}</div>
                      <div className="user-status">{target.email}</div>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="action-btn action-secondary"
                    onClick={() => handleUnblock(target._id)}
                    disabled={unblockingId === target._id}
                  >
                    {unblockingId === target._id ? 'Unblocking...' : 'Unblock'}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="profile-actions" style={{ marginTop: '1.25rem' }}>
          <button
            type="button"
            className="btn-primary"
            onClick={() => navigate('/chat')}
          >
            Back to Chats
          </button>
        </div>
      </div>
    </div>
  );
};

export default BlockedUsers;
