import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import Avatar from './Avatar';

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
  actionError,
  onClearActionError,
  selectedUser,
  onSelectUser,
  onSendRequest,
  onAcceptRequest,
  onRejectRequest,
  onCancelRequest,
  onMessageUser,
  typingUsers,
  unreadCounts,
}) => {
  const { user, logout } = useAuth();
  const { isConnected, onlineUserIds } = useSocket();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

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
      {/* Logged-in user header */}
      <div className="sidebar-header">
        <div
          className="sidebar-me"
          onClick={() => navigate('/profile')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === 'Enter' && navigate('/profile')}
          title="Open profile"
        >
          <Avatar user={user} size={40} isOnline={isConnected} />
          <div className="sidebar-me-info">
            <div className="sidebar-me-name">{user?.name}</div>
            <div className={`socket-pill ${isConnected ? '' : 'offline'}`}>
              {isConnected ? 'Connected' : 'Reconnecting...'}
            </div>
          </div>
        </div>

        <div className="sidebar-header-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => navigate('/blocked')}
            title="Blocked users"
            aria-label="Blocked users"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="9" />
              <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
            </svg>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => navigate('/profile')}
            title="Profile"
            aria-label="Profile"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
              <circle cx="12" cy="7" r="4" />
            </svg>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={handleLogout}
            title="Logout"
            aria-label="Logout"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
          </button>
        </div>
      </div>

      {/* Navigation Tabs: Chats | Search | Requests */}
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

      {actionError && (
        <div className="sidebar-error" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="sidebar-error-close"
            onClick={onClearActionError}
            aria-label="Dismiss error"
          >
            &times;
          </button>
        </div>
      )}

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
                          <div className="user-status">{sender.email}</div>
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
                          <div className="user-status">{target.email}</div>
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
    </aside>
  );
};

export default Sidebar;
