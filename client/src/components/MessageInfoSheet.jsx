import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { trapTabKey } from '../utils/focusTrap';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import Avatar from './Avatar';

const formatInfoTimestamp = (dateVal) => {
  if (!dateVal) return '';
  const d = new Date(dateVal);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const MessageInfoSheet = ({ message, isOpen, onClose, returnFocusRef }) => {
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const sheetRef = useRef(null);
  const closeBtnRef = useRef(null);

  const loadInfo = useCallback(async () => {
    if (!message?._id) return;
    setLoading(true);
    setErrorMsg('');
    try {
      const data = await apiFetch(`/api/messages/${message._id}/info`);
      setInfo(data?.info || null);
    } catch (err) {
      setInfo(null);
      setErrorMsg(getFriendlyErrorMessage(err, 'Could not load message info right now.'));
    } finally {
      setLoading(false);
    }
  }, [message?._id]);

  useEffect(() => {
    if (!isOpen) {
      setInfo(null);
      setErrorMsg('');
      return undefined;
    }
    loadInfo();
    requestAnimationFrame(() => closeBtnRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      trapTabKey(e, sheetRef.current);
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
    };
  }, [isOpen, loadInfo, onClose, returnFocusRef]);

  if (!isOpen || !message) return null;

  const seenBy = info?.seenBy || [];
  const deliveredTo = info?.deliveredTo || [];
  const previewText =
    message.text ||
    (message.type === 'image'
      ? 'Photo'
      : message.type === 'video'
      ? 'Video'
      : message.type === 'audio'
      ? 'Voice message'
      : message.file?.name || 'Attachment');

  return (
    <>
      <div className="profile-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        ref={sheetRef}
        className="profile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Message info"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />
        <div className="profile-sheet-header">
          <button
            type="button"
            className="settings-icon-btn profile-sheet-back-btn"
            onClick={onClose}
            aria-label="Back to chat"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <h2 className="profile-sheet-title">Message info</h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="settings-icon-btn"
            onClick={onClose}
            aria-label="Close message info"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="profile-sheet-body">
          <div className="msg-info-preview-card">
            <div className="msg-info-preview-text">{previewText}</div>
            <div className="msg-info-sent-at">Sent {formatInfoTimestamp(message.createdAt)}</div>
          </div>

          {loading ? (
            <div className="profile-sheet-loading">
              <div className="spinner" />
              <span>Loading receipts...</span>
            </div>
          ) : errorMsg ? (
            <div className="msg-info-error">
              <p>{errorMsg}</p>
              <button type="button" className="action-btn action-secondary" onClick={loadInfo}>
                Try again
              </button>
            </div>
          ) : (
            <>
              <div className="group-settings-card">
                <h4 className="profile-media-heading msg-info-heading">
                  <span className="ticks seen" aria-hidden="true">✓✓</span> Seen by ({seenBy.length})
                </h4>
                {seenBy.length === 0 ? (
                  <div className="group-invite-hint">No one has seen this yet.</div>
                ) : (
                  <div className="msg-info-list">
                    {seenBy.map((entry) => (
                      <div key={entry.user?._id || entry.at} className="msg-info-row">
                        <Avatar user={entry.user} size={36} />
                        <div className="msg-info-user-meta">
                          <div className="group-member-name">{entry.user?.name || 'Member'}</div>
                          <div className="msg-info-time">{formatInfoTimestamp(entry.at)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="group-settings-card">
                <h4 className="profile-media-heading msg-info-heading">
                  <span className="ticks" aria-hidden="true">✓✓</span> Delivered to ({deliveredTo.length})
                </h4>
                {deliveredTo.length === 0 ? (
                  <div className="group-invite-hint">
                    {seenBy.length > 0 ? 'Everyone who received it has seen it.' : 'Waiting for recipients to come online.'}
                  </div>
                ) : (
                  <div className="msg-info-list">
                    {deliveredTo.map((entry) => (
                      <div key={entry.user?._id || entry.at} className="msg-info-row">
                        <Avatar user={entry.user} size={36} />
                        <div className="msg-info-user-meta">
                          <div className="group-member-name">{entry.user?.name || 'Member'}</div>
                          <div className="msg-info-time">{formatInfoTimestamp(entry.at)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </aside>
    </>
  );
};

export default MessageInfoSheet;
