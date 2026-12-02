import React, { useEffect, useRef } from 'react';
import { trapTabKey } from '../utils/focusTrap';
import { getUserDisplayName } from '../utils/userDisplay';
import Avatar from './Avatar';

const formatRelativeNotificationTime = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';

  const diffMs = Math.max(0, Date.now() - date.getTime());
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 45) return 'just now';

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;

  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;

  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays}d ago`;

  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

const NotificationBellPanel = ({
  isOpen,
  onClose,
  returnFocusRef,
  notifications = [],
  unreadCount = 0,
  loading = false,
  error = '',
  hasMore = false,
  loadingMore = false,
  busyId = null,
  onRetry,
  onLoadMore,
  onMarkAllRead,
  onMarkOneRead,
  onDeleteNotification,
  onAcceptRequestNotification,
  onRejectRequestNotification,
  onCallBackNotification,
  onOpenNotification,
}) => {
  const panelRef = useRef(null);
  const closeBtnRef = useRef(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return undefined;

    const timer = setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 30);

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      trapTabKey(panelRef.current, event);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      returnFocusRef?.current?.focus?.();
    }
  }, [isOpen, returnFocusRef]);

  if (!isOpen) return null;

  return (
    <div
      className="notif-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={panelRef}
        className="notif-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Notifications"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />

        <div className="notif-panel-header">
          <div className="notif-panel-title-wrap">
            <h2 className="notif-panel-title">Notifications</h2>
            {unreadCount > 0 && (
              <span className="notif-header-count">
                {unreadCount > 99 ? '99+' : unreadCount} unread
              </span>
            )}
          </div>

          <div className="notif-panel-header-actions">
            {notifications.length > 0 && unreadCount > 0 && (
              <button
                type="button"
                className="retry-inline-btn"
                onClick={onMarkAllRead}
                disabled={busyId === 'read-all'}
              >
                {busyId === 'read-all' ? 'Marking...' : 'Mark all as read'}
              </button>
            )}
            <button
              ref={closeBtnRef}
              type="button"
              className="settings-icon-btn"
              onClick={onClose}
              aria-label="Close notifications"
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>

        <div className="notif-panel-list">
          {loading && notifications.length === 0 ? (
            <div className="notif-empty">Loading notifications...</div>
          ) : error && notifications.length === 0 ? (
            <div className="notif-empty">
              <p>{error}</p>
              <button
                type="button"
                className="action-btn action-primary"
                onClick={onRetry}
              >
                Try again
              </button>
            </div>
          ) : notifications.length === 0 ? (
            <div className="notif-empty">
              <svg
                width="38"
                height="38"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <strong>No notifications yet</strong>
              <span>
                You&apos;re all caught up. Connection requests and missed calls appear here.
              </span>
            </div>
          ) : (
            <>
              {notifications.map((item) => {
                const actor = item.actor || { name: 'Deleted user', deleted: true };
                const actorName = getUserDisplayName(
                  actor,
                  actor.deleted ? 'Deleted user' : 'Unknown user'
                );
                const isBusy =
                  busyId === item._id || (item.refId && busyId === item.refId);
                const isRequest = item.type === 'request';
                const isCall =
                  item.type === 'missed_call' || item.type === 'incoming_call';
                const isPendingRequest =
                  isRequest && !item.actionStatus && item.refId && !actor.deleted;

                return (
                  <div
                    key={item._id}
                    className={`notif-row ${!item.read ? 'unread' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenNotification?.(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenNotification?.(item);
                      }
                    }}
                  >
                    <div className="notif-row-avatar">
                      <Avatar user={{ ...actor, name: actorName }} size={42} />
                      {!item.read && (
                        <span className="notif-unread-dot" aria-label="Unread" />
                      )}
                    </div>

                    <div className="notif-row-body">
                      <div className="notif-row-top">
                        <span className="notif-row-text">{item.text}</span>
                        <button
                          type="button"
                          className="notif-delete-btn"
                          aria-label="Remove notification"
                          title="Remove notification"
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteNotification?.(item._id);
                          }}
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            aria-hidden="true"
                          >
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </div>

                      <div className="notif-row-meta">
                        <span className="notif-row-time">
                          {formatRelativeNotificationTime(item.createdAt)}
                        </span>
                        {!item.read && (
                          <button
                            type="button"
                            className="notif-mark-read-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              onMarkOneRead?.(item);
                            }}
                          >
                            Mark read
                          </button>
                        )}
                      </div>

                      {isRequest && (
                        <div
                          className="notif-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {item.actionStatus === 'accepted' ? (
                            <span className="notif-status-pill accepted">
                              Request accepted
                            </span>
                          ) : item.actionStatus === 'rejected' ? (
                            <span className="notif-status-pill muted">
                              Request declined
                            </span>
                          ) : item.actionStatus === 'cancelled' || actor.deleted ? (
                            <span className="notif-status-pill muted">
                              Request no longer active
                            </span>
                          ) : isPendingRequest ? (
                            <>
                              <button
                                type="button"
                                className="action-btn action-accept"
                                disabled={isBusy}
                                onClick={() => onAcceptRequestNotification?.(item)}
                              >
                                {isBusy ? '...' : 'Accept'}
                              </button>
                              <button
                                type="button"
                                className="action-btn action-danger"
                                disabled={isBusy}
                                onClick={() => onRejectRequestNotification?.(item)}
                              >
                                Reject
                              </button>
                            </>
                          ) : null}
                        </div>
                      )}

                      {isCall && (
                        <div
                          className="notif-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {item.canCallBack && !actor.deleted ? (
                            <button
                              type="button"
                              className="action-btn action-primary"
                              disabled={isBusy}
                              onClick={() => onCallBackNotification?.(item)}
                            >
                              Call back
                            </button>
                          ) : (
                            <span className="notif-status-pill muted">
                              {actor.deleted ? 'Account unavailable' : 'Not in contacts'}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {hasMore && (
                <div className="load-more-row">
                  <button
                    type="button"
                    className="load-more-btn"
                    disabled={loadingMore}
                    onClick={onLoadMore}
                  >
                    {loadingMore ? 'Loading more...' : 'Load older notifications'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
};

export default NotificationBellPanel;
