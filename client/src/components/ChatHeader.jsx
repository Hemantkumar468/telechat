import React from 'react';
import Avatar from './Avatar';

const ChatHeader = ({
  activeTarget,
  isGroup,
  memberCount = 0,
  isOnline,
  chatAllowed,
  isPartnerTyping,
  onBack,
  otherUnreadCount = 0,
  menuRef,
  menuOpen,
  onToggleMenu,
  onBlockClick,
  onOpenProfile,
  profileTriggerRef,
}) => {
  const statusText = !chatAllowed
    ? 'unavailable'
    : isGroup
    ? `${memberCount} members`
    : isPartnerTyping
    ? 'typing...'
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
            ? `View ${activeTarget.name} group members`
            : `View ${activeTarget.name}'s profile`
        }
      >
        <Avatar user={activeTarget} size={42} isOnline={isOnline} />

        <div className="chat-header-info">
          <div className="chat-header-name" title={activeTarget.name}>
            {activeTarget.name}
          </div>
          <div className={`chat-header-status ${statusClass}`}>{statusText}</div>
        </div>
      </button>

      {/* Header overflow menu with "Block user" for 1-to-1 chats */}
      {!isGroup && chatAllowed && (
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
    </header>
  );
};

export default ChatHeader;
