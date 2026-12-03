import React from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import Avatar from './Avatar';
import Logo from './Logo';
import CallsHistory from './CallsHistory';
import StatusTab from './StatusTab';
import ChannelsTab from './ChannelsTab';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';
import { SETTINGS_COPY } from '../utils/settingsCopy';
import { getUserDisplayName } from '../utils/userDisplay';

const formatSidebarTime = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

const SidebarGroupRow = React.memo(({
  group,
  isSelected,
  unread,
  mentions,
  typingLabel,
  onSelectGroup,
}) => {
  const isMuted = Boolean(
    group.mute?.isMuted &&
      (!group.mute.mutedUntil ||
        new Date(group.mute.mutedUntil).getTime() > Date.now())
  );
  const activityTime = formatSidebarTime(
    group.lastMessage?.createdAt || group.createdAt
  );
  const lastText = group.lastMessage
    ? group.lastMessage.deletedForEveryone
      ? 'This message was deleted'
      : group.lastMessage.text ||
        (group.lastMessage.type === 'image'
          ? 'Photo'
          : group.lastMessage.type === 'video'
          ? 'Video'
          : group.lastMessage.type === 'audio'
          ? 'Voice message'
          : group.lastMessage.type === 'document'
          ? group.lastMessage.file?.name || 'File'
          : '')
    : '';
  const preview = lastText
    ? group.lastMessage?.type === 'system'
      ? lastText
      : `${group.lastMessage?.sender?.name ? `${group.lastMessage.sender.name}: ` : ''}${lastText}`
    : `${group.members?.length || 0} members`;

  return (
    <div
      className={`user-row ${isSelected ? 'active' : ''}`}
      onClick={() => onSelectGroup(group)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && onSelectGroup(group)}
    >
      <Avatar user={group} size={46} />

      <div className="user-row-body">
        <div className="user-row-top">
          <span className="user-name">{group.name}</span>
          <div className="sidebar-row-meta">
            {isMuted && (
              <span className="sidebar-muted-tag" title="Muted" aria-label="Muted">
                🔇
              </span>
            )}
            {activityTime && <span className="sidebar-time">{activityTime}</span>}
            {mentions > 0 && (
              <span
                className="mention-badge"
                aria-label={`${mentions} mentions`}
                title={`${mentions} unread mention${mentions === 1 ? '' : 's'}`}
              >
                {mentions > 1 ? `@${mentions}` : '@'}
              </span>
            )}
            {unread > 0 && <span className="unread-badge">{unread}</span>}
          </div>
        </div>
        <div className={`user-status ${typingLabel ? 'typing' : ''}`}>
          {typingLabel || preview}
        </div>
      </div>
    </div>
  );
});
SidebarGroupRow.displayName = 'SidebarGroupRow';

const SidebarContactRow = React.memo(({
  contact,
  isSelected,
  isOnline,
  isTyping,
  unread,
  onSelectUser,
}) => (
  <div
    className={`user-row ${isSelected ? 'active' : ''}`}
    onClick={() => onSelectUser(contact)}
    role="button"
    tabIndex={0}
    onKeyDown={(e) => e.key === 'Enter' && onSelectUser(contact)}
  >
    <Avatar user={contact} size={46} isOnline={isOnline} />

    <div className="user-row-body">
      <div className="user-row-top">
        <span className="user-name">{getUserDisplayName(contact)}</span>
        {unread > 0 && <span className="unread-badge">{unread}</span>}
      </div>
      <div
        className={`user-status ${
          isTyping ? 'typing' : isOnline ? 'online' : ''
        }`}
      >
        {isTyping ? 'typing...' : isOnline ? 'online' : 'offline'}
      </div>
    </div>
  </div>
));
SidebarContactRow.displayName = 'SidebarContactRow';

const Sidebar = ({
  activeTab,
  onTabChange,
  contacts,
  loadingContacts,
  groups = [],
  loadingGroups = false,
  selectedUser,
  selectedGroup,
  onSelectUser,
  onSelectGroup,
  onOpenNewGroup,
  newGroupButtonRef,
  searchQuery,
  onSearchChange,
  searchResults,
  loadingSearch,
  hasMoreSearch = false,
  loadingMoreSearch = false,
  onLoadMoreSearch,
  incomingRequests,
  outgoingRequests,
  loadingRequests,
  busyActionId,
  onSendRequest,
  onAcceptRequest,
  onRejectRequest,
  onCancelRequest,
  onMessageUser,
  typingUsers,
  groupTypingUsers = {},
  unreadCounts,
  mentionCounts = {},
  onOpenSettings,
  settingsButtonRef,
  myStatuses = [],
  statusFeed = [],
  loadingStatuses = false,
  statusLoadError = '',
  hasMoreStatusFeed = false,
  loadingMoreStatuses = false,
  onLoadMoreStatuses,
  onRetryStatuses,
  onOpenStatusCreate,
  onOpenMyStatus,
  onOpenContactStatus,
  onOpenStatusPrivacy,
  unseenStatusCount = 0,
  myChannels = [],
  loadingMyChannels = false,
  myChannelsError = '',
  hasMoreMyChannels = false,
  loadingMoreMyChannels = false,
  onLoadMoreMyChannels,
  onRetryMyChannels,
  selectedChannel = null,
  onSelectChannel,
  onFollowChannel,
  onOpenCreateChannel,
  createChannelBtnRef,
  channelUnreadTotal = 0,
  notificationUnreadCount = 0,
  notificationsOpen = false,
  onToggleNotifications,
  bellButtonRef,
}) => {
  const { user } = useAuth();
  const { isConnected, onlineUserIds } = useSocket();

  const renderSearchActionButton = (targetUser) => {
    const isBusy =
      busyActionId === targetUser._id ||
      (targetUser.requestId && busyActionId === targetUser.requestId);

    switch (targetUser.relationship) {
      case 'accepted':
        return (
          <button
            type="button"
            className="action-btn action-secondary"
            onClick={() => onMessageUser(targetUser)}
          >
            Message
          </button>
        );
      case 'outgoing_pending':
        return (
          <div className="search-pending-actions">
            <span className="action-pending-pill">Pending</span>
            {targetUser.requestId && (
              <button
                type="button"
                className="action-btn action-secondary"
                disabled={isBusy}
                onClick={() => onCancelRequest(targetUser.requestId, targetUser._id)}
              >
                {isBusy ? '...' : 'Cancel'}
              </button>
            )}
          </div>
        );
      case 'incoming_pending':
        return (
          <button
            type="button"
            className="action-btn action-accept"
            disabled={isBusy}
            onClick={() => onAcceptRequest(targetUser.requestId)}
          >
            {isBusy ? '...' : 'Accept'}
          </button>
        );
      default:
        if (targetUser.allowRequests === false) {
          return (
            <button type="button" className="action-btn action-muted" disabled>
              Unavailable
            </button>
          );
        }
        return (
          <button
            type="button"
            className="action-btn action-primary"
            disabled={isBusy}
            onClick={() => onSendRequest(targetUser._id)}
          >
            {isBusy ? '...' : 'Add'}
          </button>
        );
    }
  };

  return (
    <aside className="sidebar">
      {/* Desktop sidebar brand strip */}
      <div className="sidebar-brand-bar">
        <Logo size="sm" variant="full" />
      </div>

      {/* Logged-in user header */}
      <div className="sidebar-header">
        <div className="sidebar-me">
          <Avatar user={user} size={40} isOnline={isConnected} />
          <div className="sidebar-me-info">
            <div className="sidebar-me-name">{getUserDisplayName(user)}</div>
            <div className={`socket-pill ${isConnected ? '' : 'offline'}`}>
              {isConnected ? 'Connected' : FRIENDLY_MESSAGES.SOCKET_RECONNECTING}
            </div>
          </div>
        </div>

        <div className="sidebar-header-actions">
          <button
            ref={bellButtonRef}
            type="button"
            className="settings-icon-btn notification-bell-btn"
            onClick={onToggleNotifications}
            title="Notifications"
            aria-label="Notifications"
            aria-expanded={notificationsOpen}
            aria-haspopup="dialog"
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
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            {notificationUnreadCount > 0 && (
              <span className="notification-bell-badge" aria-hidden="true">
                {notificationUnreadCount > 99 ? '99+' : notificationUnreadCount}
              </span>
            )}
          </button>
          <span className="sr-only" aria-live="polite">
            {notificationUnreadCount > 0
              ? `${notificationUnreadCount} unread notifications`
              : ''}
          </span>

          <button
            ref={settingsButtonRef}
            type="button"
            className="settings-gear-btn"
            onClick={onOpenSettings}
            title={SETTINGS_COPY.gearLabel}
            aria-label={SETTINGS_COPY.gearLabel}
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
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </div>

      {/* Navigation Tabs: Chats | Status | Calls | Search | Requests */}
      <nav className="sidebar-tabs" aria-label="Sidebar sections">
        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'chats' ? 'active' : ''}`}
          onClick={() => onTabChange('chats')}
        >
          Chats
        </button>

        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'status' ? 'active' : ''}`}
          onClick={() => onTabChange('status')}
        >
          <span>Status</span>
          {unseenStatusCount > 0 && (
            <span
              className="status-tab-dot"
              aria-label={`${unseenStatusCount} unseen status updates`}
            />
          )}
        </button>

        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'channels' ? 'active' : ''}`}
          onClick={() => onTabChange('channels')}
        >
          <span>Channels</span>
          {channelUnreadTotal > 0 && (
            <span
              className="tab-badge"
              aria-label={`${channelUnreadTotal} unread channel posts`}
            >
              {channelUnreadTotal > 99 ? '99+' : channelUnreadTotal}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'calls' ? 'active' : ''}`}
          onClick={() => onTabChange('calls')}
        >
          Calls
        </button>

        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'search' ? 'active' : ''}`}
          onClick={() => onTabChange('search')}
        >
          Search
        </button>

        <button
          type="button"
          className={`sidebar-tab ${activeTab === 'requests' ? 'active' : ''}`}
          onClick={() => onTabChange('requests')}
        >
          <span>Requests</span>
          {incomingRequests.length > 0 && (
            <span className="tab-badge" aria-label={`${incomingRequests.length} pending requests`}>
              {incomingRequests.length}
            </span>
          )}
        </button>
      </nav>

      {/* Tab 1: Groups and Accepted Contacts */}
      {activeTab === 'chats' && (
        <div className="user-list">
          <div className="new-group-bar">
            <button
              ref={newGroupButtonRef}
              type="button"
              className="new-group-trigger-btn"
              onClick={onOpenNewGroup}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
              <span>New group</span>
            </button>
          </div>

          {groups.length > 0 && (
            <>
              <div className="sidebar-section-label">Groups ({groups.length})</div>
              {groups.map((group) => {
                const typingMap = groupTypingUsers[group._id] || {};
                const typingNames = Object.values(typingMap).filter(Boolean);
                const typingLabel =
                  typingNames.length === 1
                    ? `${typingNames[0]} is typing...`
                    : typingNames.length > 1
                    ? `${typingNames.slice(0, 2).join(', ')} typing...`
                    : '';

                return (
                  <SidebarGroupRow
                    key={group._id}
                    group={group}
                    isSelected={selectedGroup?._id === group._id}
                    unread={unreadCounts[group._id] || 0}
                    mentions={mentionCounts[group._id] || 0}
                    typingLabel={typingLabel}
                    onSelectGroup={onSelectGroup}
                  />
                );
              })}
            </>
          )}

          {loadingContacts && contacts.length === 0 && loadingGroups && groups.length === 0 ? (
            <div className="sidebar-empty">Loading chats...</div>
          ) : contacts.length === 0 && groups.length === 0 ? (
            <div className="sidebar-empty">
              <p style={{ marginBottom: '0.9rem' }}>No accepted contacts yet.</p>
              <button
                type="button"
                className="action-btn action-primary"
                onClick={() => onTabChange('search')}
              >
                Find people to connect
              </button>
            </div>
          ) : (
            <>
              {groups.length > 0 && contacts.length > 0 && (
                <div className="sidebar-section-label">Direct chats</div>
              )}
              {contacts.map((contact) => (
                <SidebarContactRow
                  key={contact._id}
                  contact={contact}
                  isSelected={selectedUser?._id === contact._id}
                  isOnline={onlineUserIds.has(contact._id)}
                  isTyping={Boolean(typingUsers[contact._id])}
                  unread={unreadCounts[contact._id] || 0}
                  onSelectUser={onSelectUser}
                />
              ))}
            </>
          )}
        </div>
      )}

      {/* Tab 2: Search Registered Users (Add / Pending / Accept / Message) */}
      {activeTab === 'search' && (
        <>
          <div className="search-box">
            <input
              type="text"
              className="search-input"
              placeholder="Search users by name..."
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="search-clear"
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
              >
                &times;
              </button>
            )}
          </div>

          <div className="user-list">
            {loadingSearch && searchResults.length === 0 ? (
              <div className="sidebar-empty">Searching users...</div>
            ) : searchResults.length === 0 ? (
              <div className="sidebar-empty">
                {searchQuery
                  ? `No users found matching "${searchQuery}"`
                  : 'No users available to connect.'}
              </div>
            ) : (
              <>
                {searchResults.map((resultUser) => {
                  const isOnline = onlineUserIds.has(resultUser._id);
                  return (
                    <div key={resultUser._id} className="search-row">
                      <div className="search-row-user">
                        <Avatar user={resultUser} size={44} isOnline={isOnline} />
                        <div className="user-row-body">
                          <div className="user-name">{getUserDisplayName(resultUser)}</div>
                          <div className={`user-status ${isOnline ? 'online' : ''}`}>
                            {isOnline ? 'online' : 'offline'}
                          </div>
                        </div>
                      </div>

                      {renderSearchActionButton(resultUser)}
                    </div>
                  );
                })}
                {hasMoreSearch && (
                  <div className="status-load-more-wrap">
                    <button
                      type="button"
                      className="btn-secondary status-load-more-btn"
                      disabled={loadingMoreSearch}
                      onClick={onLoadMoreSearch}
                    >
                      {loadingMoreSearch ? 'Loading...' : 'Load more users'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}

      {/* Tab 3: Incoming & Outgoing Requests */}
      {activeTab === 'requests' && (
        <div className="user-list">
          {loadingRequests ? (
            <div className="sidebar-empty">Loading requests...</div>
          ) : (
            <>
              <div className="requests-section-title">
                Incoming ({incomingRequests.length})
              </div>
              {incomingRequests.length === 0 ? (
                <div className="requests-empty">No incoming requests.</div>
              ) : (
                incomingRequests.map((reqDoc) => {
                  const sender = reqDoc.requester;
                  if (!sender) return null;
                  const isBusy = busyActionId === reqDoc._id;

                  return (
                    <div key={reqDoc._id} className="request-row">
                      <div className="request-user">
                        <Avatar user={sender} size={42} />
                        <div className="user-row-body">
                          <div className="user-name">{getUserDisplayName(sender)}</div>
                          <div className="user-status">
                            {sender.email ||
                              (sender.username
                                ? `@${sender.username}`
                                : 'Connection request')}
                          </div>
                        </div>
                      </div>
                      <div className="request-actions">
                        <button
                          type="button"
                          className="action-btn action-accept"
                          disabled={isBusy}
                          onClick={() => onAcceptRequest(reqDoc._id)}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          className="action-btn action-danger"
                          disabled={isBusy}
                          onClick={() => onRejectRequest(reqDoc._id)}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  );
                })
              )}

              <div className="requests-section-title">
                Outgoing ({outgoingRequests.length})
              </div>
              {outgoingRequests.length === 0 ? (
                <div className="requests-empty">No outgoing requests.</div>
              ) : (
                outgoingRequests.map((reqDoc) => {
                  const target = reqDoc.recipient;
                  if (!target) return null;
                  const isBusy = busyActionId === reqDoc._id;

                  return (
                    <div key={reqDoc._id} className="request-row">
                      <div className="request-user">
                        <Avatar user={target} size={42} />
                        <div className="user-row-body">
                          <div className="user-name">{getUserDisplayName(target)}</div>
                          <div className="user-status">
                            {target.email ||
                              (target.username
                                ? `@${target.username}`
                                : 'Pending request')}
                          </div>
                        </div>
                      </div>
                      <div className="request-actions">
                        <button
                          type="button"
                          className="action-btn action-secondary"
                          disabled={isBusy}
                          onClick={() => onCancelRequest(reqDoc._id, target._id)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 4: Call History (Incoming / Outgoing / Missed / Duration) */}
      {activeTab === 'calls' && (
        <CallsHistory onOpenChat={onMessageUser} onOpenGroup={onSelectGroup} />
      )}

      {/* Tab 5: Status (My Status & Contacts' Statuses) */}
      {activeTab === 'status' && (
        <StatusTab
          user={user}
          myStatuses={myStatuses}
          statusFeed={statusFeed}
          loading={loadingStatuses}
          loadError={statusLoadError}
          hasMoreFeed={hasMoreStatusFeed}
          loadingMore={loadingMoreStatuses}
          onLoadMoreFeed={onLoadMoreStatuses}
          onRetry={onRetryStatuses}
          onOpenCreate={onOpenStatusCreate}
          onOpenMyStatus={onOpenMyStatus}
          onOpenContactStatus={onOpenContactStatus}
          onOpenStatusPrivacy={onOpenStatusPrivacy}
        />
      )}

      {/* Tab 6: Channels (Following & Discover) */}
      {activeTab === 'channels' && (
        <ChannelsTab
          myChannels={myChannels}
          loadingMyChannels={loadingMyChannels}
          myChannelsError={myChannelsError}
          hasMoreMyChannels={hasMoreMyChannels}
          loadingMoreMyChannels={loadingMoreMyChannels}
          onLoadMoreMyChannels={onLoadMoreMyChannels}
          onRetryMyChannels={onRetryMyChannels}
          selectedChannel={selectedChannel}
          onSelectChannel={onSelectChannel}
          onFollowChannel={onFollowChannel}
          onOpenCreateChannel={onOpenCreateChannel}
          createChannelBtnRef={createChannelBtnRef}
        />
      )}
    </aside>
  );
};

export default Sidebar;
