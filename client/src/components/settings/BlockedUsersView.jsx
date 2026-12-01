import React, { useState, useEffect, useCallback } from 'react';
import { useSocket } from '../../context/SocketContext';
import { apiFetch } from '../../utils/api';
import { getFriendlyErrorMessage } from '../../utils/errorMessages';
import { SETTINGS_COPY } from '../../utils/settingsCopy';
import Avatar from '../Avatar';

const BlockedUsersView = ({ onToast }) => {
  const { socket } = useSocket();
  const [blocks, setBlocks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyId, setBusyId] = useState(null);

  const loadBlocks = useCallback(async () => {
    setLoadError('');
    try {
      const data = await apiFetch('/api/blocks');
      setBlocks(data.blocks || []);
    } catch (error) {
      const msg = getFriendlyErrorMessage(
        error,
        SETTINGS_COPY.blockedUsers.loadFailed
      );
      setLoadError(msg);
      onToast(msg, {
        type: 'error',
        action: {
          label: SETTINGS_COPY.blockedUsers.retryBtn,
          onClick: () => {
            setLoading(true);
            loadBlocks();
          },
        },
      });
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    loadBlocks();
  }, [loadBlocks]);

  // Keep list live if blocks change in another open tab
  useEffect(() => {
    if (!socket) return undefined;

    const refresh = () => loadBlocks();
    socket.on('user:blocked', refresh);
    socket.on('user:unblocked', refresh);

    return () => {
      socket.off('user:blocked', refresh);
      socket.off('user:unblocked', refresh);
    };
  }, [socket, loadBlocks]);

  // Optimistic unblock with safe rollback on error
  const handleUnblock = async (targetUserId) => {
    if (busyId) return;

    const previousBlocks = blocks;
    setBusyId(targetUserId);
    setBlocks((prev) => prev.filter((entry) => entry.blocked?._id !== targetUserId));

    try {
      await apiFetch(`/api/blocks/${targetUserId}`, { method: 'DELETE' });
      onToast(SETTINGS_COPY.blockedUsers.unblockedToast, { type: 'success' });
    } catch (error) {
      setBlocks(previousBlocks);
      onToast(
        getFriendlyErrorMessage(error, SETTINGS_COPY.blockedUsers.unblockFailed),
        { type: 'error' }
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="settings-blocked-wrap">
      <p className="settings-section-subtitle">
        {SETTINGS_COPY.blockedUsers.subtitle}
      </p>

      {loadError && (
        <div className="settings-blocked-error">
          <div className="settings-empty-note">{loadError}</div>
          <button
            type="button"
            className="retry-inline-btn"
            onClick={() => {
              setLoading(true);
              loadBlocks();
            }}
          >
            {SETTINGS_COPY.blockedUsers.retryBtn}
          </button>
        </div>
      )}

      {loading ? (
        <div className="settings-empty-note">{SETTINGS_COPY.blockedUsers.loading}</div>
      ) : !loadError && blocks.length === 0 ? (
        <div className="settings-empty-note" role="status">
          {SETTINGS_COPY.blockedUsers.empty}
        </div>
      ) : (
        <div className="settings-blocked-list">
          {blocks.map((entry) => {
            const person = entry.blocked;
            if (!person) return null;

            return (
              <div key={entry._id} className="settings-blocked-row">
                <div className="settings-blocked-user">
                  <Avatar user={person} size={42} />
                  <div className="settings-blocked-text">
                    <div className="user-name">{person.name}</div>
                    {person.username && (
                      <div className="user-status">@{person.username}</div>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  className="action-btn action-secondary settings-unblock-btn"
                  onClick={() => handleUnblock(person._id)}
                  disabled={busyId === person._id}
                >
                  {SETTINGS_COPY.blockedUsers.unblockBtn}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default BlockedUsersView;
