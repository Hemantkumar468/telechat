import React, { useEffect, useRef } from 'react';
import { trapTabKey } from '../utils/focusTrap';

export const MessageActionSheet = ({
  message,
  isOpen,
  isGroup = false,
  isMine = false,
  canPin = false,
  isPinned = false,
  canViewInfo = false,
  onClose,
  onReply,
  onCopy,
  onShare,
  onForward,
  onTogglePin,
  onInfo,
  onSelectMultiple,
  onDelete,
}) => {
  const sheetRef = useRef(null);
  const firstBtnRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    requestAnimationFrame(() => firstBtnRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      trapTabKey(e, sheetRef.current);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  if (!isOpen || !message) return null;

  const isDeletedForEveryone = Boolean(message.deletedForEveryone);
  const hasCopyableText = Boolean(message.text && !isDeletedForEveryone);

  return (
    <div
      className="group-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        className="msg-action-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
      >
        <div className="msg-action-list">
          {!isDeletedForEveryone && (
            <button
              ref={firstBtnRef}
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onReply(message);
              }}
            >
              Reply
            </button>
          )}

          {hasCopyableText && (
            <button
              ref={!isDeletedForEveryone ? undefined : firstBtnRef}
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onCopy(message.text);
              }}
            >
              Copy text
            </button>
          )}

          {!isDeletedForEveryone && (
            <button
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onForward(message);
              }}
            >
              Forward
            </button>
          )}

          {hasCopyableText && typeof onShare === 'function' && (
            <button
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onShare(message);
              }}
            >
              Share message
            </button>
          )}

          {isGroup && canPin && !isDeletedForEveryone && (
            <button
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onTogglePin(message, isPinned);
              }}
            >
              {isPinned ? 'Unpin message' : 'Pin message'}
            </button>
          )}

          {canViewInfo && !isDeletedForEveryone && (
            <button
              type="button"
              className="msg-action-item"
              onClick={() => {
                onClose();
                onInfo(message);
              }}
            >
              Message info
            </button>
          )}

          <button
            ref={isDeletedForEveryone ? firstBtnRef : undefined}
            type="button"
            className="msg-action-item"
            onClick={() => {
              onClose();
              onSelectMultiple(message._id);
            }}
          >
            Select multiple
          </button>

          <button
            type="button"
            className="msg-action-item danger"
            onClick={() => {
              onClose();
              onDelete(message);
            }}
          >
            Delete
          </button>

          <button
            type="button"
            className="msg-action-item cancel"
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};

export const DeleteConfirmModal = ({
  isOpen,
  count = 1,
  canDeleteForEveryone = false,
  deleting = false,
  onCancel,
  onDeleteForMe,
  onDeleteForEveryone,
}) => {
  const modalRef = useRef(null);
  const cancelRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    requestAnimationFrame(() => cancelRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape' && !deleting) {
        e.stopPropagation();
        onCancel();
        return;
      }
      trapTabKey(e, modalRef.current);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen, deleting, onCancel]);

  if (!isOpen) return null;

  return (
    <div
      className="group-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !deleting) onCancel();
      }}
    >
      <div
        ref={modalRef}
        className="msg-confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Delete messages"
      >
        <h3 className="msg-confirm-title">
          {count > 1 ? `Delete ${count} messages?` : 'Delete message?'}
        </h3>
        <p className="msg-confirm-copy">
          {canDeleteForEveryone
            ? 'You can delete only for yourself, or remove this for everyone in the chat.'
            : 'This will remove the selected message from your chat history.'}
        </p>

        <div className="msg-confirm-buttons">
          {canDeleteForEveryone && (
            <button
              type="button"
              className="action-btn action-danger"
              disabled={deleting}
              onClick={onDeleteForEveryone}
            >
              {deleting ? 'Deleting...' : 'Delete for everyone'}
            </button>
          )}
          <button
            type="button"
            className="action-btn action-danger"
            disabled={deleting}
            onClick={onDeleteForMe}
          >
            {deleting ? 'Deleting...' : 'Delete for me'}
          </button>
          <button
            ref={cancelRef}
            type="button"
            className="action-btn action-muted"
            disabled={deleting}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};
