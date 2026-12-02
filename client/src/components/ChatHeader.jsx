import React from 'react';
import Avatar from './Avatar';
import { getUserDisplayName } from '../utils/userDisplay';
import { useCall } from '../context/CallContext';
import { useSocket } from '../context/SocketContext';

const ChatHeader = ({
  activeTarget,
  isGroup,
  memberCount = 0,
  isOnline,
  chatAllowed,
  isPartnerTyping,
  partnerTypingText = '',
  onBack,
  otherUnreadCount = 0,
  menuRef,
  menuOpen,
  onToggleMenu,
  onBlockClick,
  onOpenProfile,
  profileTriggerRef,
}) => {
  const { startCall, startGroupCall, callState } = useCall();
  const { isConnected } = useSocket();
  const callBusyOrOffline = !isConnected || callState !== 'idle';
  const targetDisplayName = getUserDisplayName(activeTarget, isGroup ? 'group' : 'Unknown user');

  const statusText = !chatAllowed
    ? 'unavailable'
    : isPartnerTyping
    ? partnerTypingText || 'typing...'
    : isGroup
    ? `${memberCount} ${memberCount === 1 ? 'member' : 'members'}`
    : isOnline
    ? 'online'
    : 'offline';

  const statusClass = !chatAllowed
    ? ''
    : isPartnerTyping
    ? 'typing'
    : isOnline
    ? 'online'
    : '';

  const unreadLabel = otherUnreadCount > 99 ? '99+' : otherUnreadCount;

  return (
    <header className="chat-header">
      <button
        type="button"
        className="mobile-back-btn"
        onClick={onBack}
        aria-label="Back to chats"
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="15 18 9 12 15 6" />
        </svg>

        {otherUnreadCount > 0 && (
          <span className="mobile-back-badge" aria-hidden="true">
            {unreadLabel}
          </span>
        )}
      </button>

      <button
        ref={profileTriggerRef}
        type="button"
        className="chat-header-profile-btn"
        onClick={onOpenProfile}
        aria-label={
          isGroup
            ? `View ${getUserDisplayName(activeTarget, 'group')} group members`
            : `View ${getUserDisplayName(activeTarget)}'s profile`
        }
      >
        <Avatar user={activeTarget} size={42} isOnline={isOnline} />

        <div className="chat-header-info">
          <div className="chat-header-name" title={getUserDisplayName(activeTarget)}>
            {getUserDisplayName(activeTarget)}
          </div>
          <div className={`chat-header-status ${statusClass}`}>{statusText}</div>
        </div>
      </button>

      {/* Call controls (1-to-1 and Group chats) + Block menu (1-to-1 only) */}
      {chatAllowed && (
        <div className="chat-header-actions">
          <button
            type="button"
            className="icon-btn"
            disabled={callBusyOrOffline}
            onClick={() =>
              isGroup ? startGroupCall(activeTarget, 'audio') : startCall(activeTarget, 'audio')
            }
            aria-label={`Voice call ${targetDisplayName}`}
            title={!isConnected ? 'Reconnecting...' : isGroup ? 'Group voice call' : 'Voice call'}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
            </svg>
          </button>

          <button
            type="button"
            className="icon-btn"
            disabled={callBusyOrOffline}
            onClick={() =>
              isGroup ? startGroupCall(activeTarget, 'video') : startCall(activeTarget, 'video')
            }
            aria-label={`Video call ${targetDisplayName}`}
            title={!isConnected ? 'Reconnecting...' : isGroup ? 'Group video call' : 'Video call'}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polygon points="23 7 16 12 23 17 23 7" />
              <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
            </svg>
          </button>

          {!isGroup && (
            <div className="chat-header-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className="icon-btn"
                onClick={onToggleMenu}
                aria-label="Chat options"
                aria-expanded={menuOpen}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="12" cy="5" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="12" cy="19" r="2" />
                </svg>
              </button>

              {menuOpen && (
                <div className="chat-menu-dropdown" role="menu">
                  <button
                    type="button"
                    className="chat-menu-item danger"
                    role="menuitem"
                    onClick={onBlockClick}
                  >
                    Block user
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </header>
  );
};

export default ChatHeader;
