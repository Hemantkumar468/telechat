import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { trapTabKey } from '../utils/focusTrap';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import Avatar from './Avatar';

const MAX_FORWARD_TARGETS = 10;

const ForwardMessageModal = ({
  message,
  contacts = [],
  groups = [],
  isOpen,
  onClose,
  onForwarded,
  returnFocusRef,
}) => {
  const { user } = useAuth();
  const { showToast } = useToast();

  const [search, setSearch] = useState('');
  const [selectedTargets, setSelectedTargets] = useState([]); // Array of { type, id, name }
  const [forwarding, setForwarding] = useState(false);

  const modalRef = useRef(null);
  const searchInputRef = useRef(null);
  const myId = user?._id || '';

  useEffect(() => {
    if (!isOpen) {
      setSearch('');
      setSelectedTargets([]);
      return undefined;
    }
    requestAnimationFrame(() => searchInputRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      trapTabKey(e, modalRef.current);
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
    };
  }, [isOpen, onClose, returnFocusRef]);

  const targetOptions = useMemo(() => {
    const q = search.trim().toLowerCase();

    const groupOpts = (groups || []).map((g) => {
      const myEntry = (g.members || []).find((m) => (m.user?._id || m.user) === myId);
      const locked = Boolean(g.settings?.onlyAdminsCanMessage) && myEntry?.role !== 'admin';
      return {
        key: `group:${g._id}`,
        type: 'group',
        id: g._id,
        name: g.name,
        subtitle: locked ? 'Only admins can send messages' : `Group · ${g.members?.length || 0} members`,
        avatarObj: g,
        disabled: locked,
      };
    });

    const userOpts = (contacts || []).map((c) => ({
      key: `user:${c._id}`,
      type: 'user',
      id: c._id,
      name: c.name,
      subtitle: c.username ? `@${c.username}` : 'Direct chat',
      avatarObj: c,
      disabled: false,
    }));

    const combined = [...groupOpts, ...userOpts];
    if (!q) return combined;
    return combined.filter(
      (item) =>
        (item.name || '').toLowerCase().includes(q) ||
        (item.subtitle || '').toLowerCase().includes(q)
    );
  }, [groups, contacts, search, myId]);

  if (!isOpen || !message) return null;

  const selectedKeys = new Set(selectedTargets.map((t) => `${t.type}:${t.id}`));

  const toggleTarget = (item) => {
    if (item.disabled || forwarding) return;
    setSelectedTargets((prev) => {
      const exists = prev.some((t) => t.type === item.type && t.id === item.id);
      if (exists) {
        return prev.filter((t) => !(t.type === item.type && t.id === item.id));
      }
      if (prev.length >= MAX_FORWARD_TARGETS) {
        showToast(`You can forward to up to ${MAX_FORWARD_TARGETS} chats at once.`, {
          type: 'info',
        });
        return prev;
      }
      return [...prev, { type: item.type, id: item.id, name: item.name }];
    });
  };

  const handleConfirmForward = async () => {
    if (forwarding || selectedTargets.length === 0) return;
    setForwarding(true);
    try {
      const data = await apiFetch(`/api/messages/${message._id}/forward`, {
        method: 'POST',
        body: {
          targets: selectedTargets.map((t) => ({ type: t.type, id: t.id })),
        },
      });
      const count = data?.forwardedCount || selectedTargets.length;
      showToast(
        count === 1 ? `Forwarded to ${selectedTargets[0].name}.` : `Forwarded to ${count} chats.`,
        { type: 'success' }
      );
      onForwarded?.(data?.messages || []);
      onClose();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not forward this message.'), {
        type: 'error',
      });
    } finally {
      setForwarding(false);
    }
  };

  return (
    <div
      className="group-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !forwarding) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="group-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Forward message"
      >
        <div className="group-modal-header">
          <div className="group-modal-heading">
            <h2 className="group-modal-title">Forward to...</h2>
            <div className="group-modal-sub">
              {selectedTargets.length > 0
                ? `${selectedTargets.length} selected (max ${MAX_FORWARD_TARGETS})`
                : 'Choose contacts or groups'}
            </div>
          </div>

          <button
            type="button"
            className="settings-icon-btn"
            onClick={onClose}
            disabled={forwarding}
            aria-label="Close forward picker"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="group-modal-body">
          <div className="search-box">
            <input
              ref={searchInputRef}
              type="text"
              className="search-input"
              placeholder="Search chats and groups..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="group-pick-list">
            {targetOptions.length === 0 ? (
              <div className="sidebar-empty">No matching chats or groups.</div>
            ) : (
              targetOptions.map((item) => {
                const checked = selectedKeys.has(item.key);
                return (
                  <label
                    key={item.key}
                    className={`group-pick-row ${item.disabled ? 'disabled' : ''}`}
                  >
                    <input
                      type="checkbox"
                      className="group-pick-checkbox"
                      checked={checked}
                      disabled={item.disabled || forwarding}
                      onChange={() => toggleTarget(item)}
                    />
                    <Avatar user={item.avatarObj} size={40} />
                    <div className="group-pick-meta">
                      <div className="group-member-name">{item.name}</div>
                      <div className="group-member-username">{item.subtitle}</div>
                    </div>
                  </label>
                );
              })
            )}
          </div>

          <div className="forward-modal-footer">
            <button
              type="button"
              className="btn-primary"
              disabled={forwarding || selectedTargets.length === 0}
              onClick={handleConfirmForward}
            >
              {forwarding
                ? 'Forwarding...'
                : selectedTargets.length > 0
                ? `Forward (${selectedTargets.length})`
                : 'Select chats to forward'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ForwardMessageModal;
