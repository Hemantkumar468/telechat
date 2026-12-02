import React from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import Avatar from './Avatar';
import Logo from './Logo';
import CallsHistory from './CallsHistory';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';
import { SETTINGS_COPY } from '../utils/settingsCopy';

const Sidebar = ({
  activeTab,
  onTabChange,
  contacts,
  loadingContacts,
  searchQuery,
  onSearchChange,
  searchResults,
  loadingSearch,
  incomingRequests,
  outgoingRequests,
  loadingRequests,
  busyActionId,
  selectedUser,
  onSelectUser,
  onSendRequest,
  onAcceptRequest,
  onRejectRequest,
  onCancelRequest,
  onMessageUser,
  typingUsers,
  unreadCounts,
  onOpenSettings,
  settingsButtonRef,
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
          <button type="button" className="action-btn action-muted" disabled>
            Pending
          </button>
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
            <div className="sidebar-me-name">{user?.name}</div>
            <div className={`socket-pill ${isConnected ? '' : 'offline'}`}>
              {isConnected ? 'Connected' : FRIENDLY_MESSAGES.SOCKET_RECONNECTING}
            </div>
          </div>
        </div>

        <div className="sidebar-header-actions">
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

      {/* Navigation Tabs: Chats | Calls | Search | Requests */}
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

      {/* Tab 1: Accepted Contacts Only */}
      {activeTab === 'chats' && (
        <div className="user-list">
          {loadingContacts && contacts.length === 0 ? (
            <div className="sidebar-empty">Loading contacts...</div>
          ) : contacts.length === 0 ? (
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
            contacts.map((contact) => {
              const isSelected = selectedUser?._id === contact._id;
              const isOnline = onlineUserIds.has(contact._id);
              const isTyping = Boolean(typingUsers[contact._id]);
              const unread = unreadCounts[contact._id] || 0;

              return (
                <div
                  key={contact._id}
                  className={`user-row ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectUser(contact)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && onSelectUser(contact)}
                >
                  <Avatar user={contact} size={46} isOnline={isOnline} />

                  <div className="user-row-body">
                    <div className="user-row-top">
                      <span className="user-name">{contact.name}</span>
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
              );
            })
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
              searchResults.map((resultUser) => {
                const isOnline = onlineUserIds.has(resultUser._id);
                return (
                  <div key={resultUser._id} className="search-row">
                    <div className="search-row-user">
                      <Avatar user={resultUser} size={44} isOnline={isOnline} />
                      <div className="user-row-body">
                        <div className="user-name">{resultUser.name}</div>
                        <div className={`user-status ${isOnline ? 'online' : ''}`}>
                          {isOnline ? 'online' : 'offline'}
                        </div>
                      </div>
                    </div>

                    {renderSearchActionButton(resultUser)}
                  </div>
                );
              })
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
                          <div className="user-name">{sender.name}</div>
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
                          <div className="user-name">{target.name}</div>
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
      {activeTab === 'calls' && <CallsHistory onOpenChat={onMessageUser} />}
    </aside>
  );
};

export default Sidebar;
