import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  channelAsAvatarUser,
  formatChannelPostPreview,
  formatChannelSidebarTime,
} from '../utils/channelUtils';
import Avatar from './Avatar';

const ChannelsTab = ({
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
}) => {
  const [subView, setSubView] = useState('following'); // 'following' | 'discover'
  const [discoverQuery, setDiscoverQuery] = useState('');
  const [discoverChannels, setDiscoverChannels] = useState([]);
  const [loadingDiscover, setLoadingDiscover] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [discoverPage, setDiscoverPage] = useState(1);
  const [hasMoreDiscover, setHasMoreDiscover] = useState(false);
  const [loadingMoreDiscover, setLoadingMoreDiscover] = useState(false);
  const [busyFollowId, setBusyFollowId] = useState('');

  const fetchDiscover = useCallback(async (search = '', pageNum = 1, append = false) => {
    if (append) {
      setLoadingMoreDiscover(true);
    } else {
      setLoadingDiscover(true);
      setDiscoverError('');
    }
    try {
      const encoded = encodeURIComponent(search.trim());
      const path = `/api/channels/discover?page=${pageNum}&limit=20${
        encoded ? `&search=${encoded}` : ''
      }`;
      const data = await apiFetch(path);
      const list = data.channels || [];
      setDiscoverChannels((prev) => {
        if (!append) return list;
        const seen = new Set(prev.map((c) => c._id));
        return [...prev, ...list.filter((c) => !seen.has(c._id))];
      });
      setDiscoverPage(pageNum);
      setHasMoreDiscover(Boolean(data.pagination?.hasMore));
    } catch (error) {
      setDiscoverError(
        getFriendlyErrorMessage(error, 'Could not load public channels right now.')
      );
    } finally {
      setLoadingDiscover(false);
      setLoadingMoreDiscover(false);
    }
  }, []);

  useEffect(() => {
    if (subView !== 'discover') return undefined;
    const timer = setTimeout(() => {
      fetchDiscover(discoverQuery, 1, false);
    }, 250);
    return () => clearTimeout(timer);
  }, [subView, discoverQuery, fetchDiscover]);

  // Keep follow state synced in Discover when myChannels updates live
  const followedSet = new Set(myChannels.map((c) => c._id));

  const handleQuickFollow = async (channel, event) => {
    event.stopPropagation();
    if (!channel?._id || busyFollowId) return;
    if (followedSet.has(channel._id) || channel.isFollowing) {
      onSelectChannel?.(channel);
      return;
    }

    setBusyFollowId(channel._id);
    try {
      const updated = await onFollowChannel?.(channel._id);
      if (updated) {
        setDiscoverChannels((prev) =>
          prev.map((item) =>
            item._id === updated._id ? { ...item, ...updated, isFollowing: true } : item
          )
        );
      }
    } finally {
      setBusyFollowId('');
    }
  };

  return (
    <div className="channels-tab-wrap">
      <div className="channels-tab-toolbar">
        <div className="channels-subtabs" role="tablist" aria-label="Channel views">
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'following'}
            className={`calls-filter-chip ${subView === 'following' ? 'active' : ''}`}
            onClick={() => setSubView('following')}
          >
            Following ({myChannels.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'discover'}
            className={`calls-filter-chip ${subView === 'discover' ? 'active' : ''}`}
            onClick={() => setSubView('discover')}
          >
            Discover
          </button>
        </div>

        <button
          ref={createChannelBtnRef}
          type="button"
          className="action-btn action-primary channels-create-btn"
          onClick={onOpenCreateChannel}
          aria-label="Create new channel"
        >
          + Create
        </button>
      </div>

      {subView === 'following' ? (
        <div className="user-list">
          {myChannelsError && (
            <div className="status-error-card" role="alert">
              <span>{myChannelsError}</span>
              <button
                type="button"
                className="retry-inline-btn"
                onClick={onRetryMyChannels}
              >
                Try again
              </button>
            </div>
          )}

          {loadingMyChannels && myChannels.length === 0 ? (
            <div className="sidebar-empty">Loading your channels...</div>
          ) : myChannels.length === 0 ? (
            <div className="channels-empty-box">
              <p>You are not following any channels yet.</p>
            </div>
          ) : (
            <>
              {myChannels.map((ch) => {
                const isSelected = selectedChannel?._id === ch._id;
                const activityTime = formatChannelSidebarTime(
                  ch.lastPost?.createdAt || ch.createdAt
                );
                return (
                  <button
                    key={ch._id}
                    type="button"
                    className={`user-row channel-list-row ${isSelected ? 'active' : ''}`}
                    onClick={() => onSelectChannel?.(ch)}
                    aria-label={`${ch.name}, ${ch.unreadCount || 0} unread posts`}
                  >
                    <Avatar user={channelAsAvatarUser(ch)} size={44} />

                    <div className="user-row-body">
                      <div className="user-row-top">
                        <span className="user-name channel-row-title">
                          {ch.name}
                          {ch.visibility === 'private' && (
                            <span
                              className="channel-lock-tag"
                              title="Private channel"
                              aria-label="Private channel"
                            >
                              🔒
                            </span>
                          )}
                        </span>

                        <span className="sidebar-row-meta">
                          {ch.isMuted && (
                            <span className="sidebar-muted-tag" aria-label="Muted">
                              🔇
                            </span>
                          )}
                          {activityTime && (
                            <span className="sidebar-time">{activityTime}</span>
                          )}
                        </span>
                      </div>

                      <div className="user-row-bottom">
                        <span className="user-status channel-last-post-preview">
                          {formatChannelPostPreview(ch.lastPost)}
                        </span>

                        <span className="sidebar-row-meta">
                          {ch.canPost && (
                            <span className="channel-role-pill">
                              {ch.isOwner ? 'Owner' : 'Admin'}
                            </span>
                          )}
                          {ch.unreadCount > 0 && (
                            <span className="unread-badge">{ch.unreadCount}</span>
                          )}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}

              {hasMoreMyChannels && (
                <div className="status-load-more-wrap">
                  <button
                    type="button"
                    className="btn-secondary status-load-more-btn"
                    disabled={loadingMoreMyChannels}
                    onClick={onLoadMoreMyChannels}
                  >
                    {loadingMoreMyChannels ? 'Loading more...' : 'Load more channels'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <div className="search-box">
            <input
              type="text"
              className="search-input"
              placeholder="Search public channels..."
              value={discoverQuery}
              onChange={(e) => setDiscoverQuery(e.target.value)}
              aria-label="Search public channels"
            />
            {discoverQuery && (
              <button
                type="button"
                className="search-clear"
                onClick={() => setDiscoverQuery('')}
                aria-label="Clear channel search"
              >
                &times;
              </button>
            )}
          </div>

          <div className="user-list">
            {discoverError && (
              <div className="status-error-card" role="alert">
                <span>{discoverError}</span>
                <button
                  type="button"
                  className="retry-inline-btn"
                  onClick={() => fetchDiscover(discoverQuery, 1, false)}
                >
                  Try again
                </button>
              </div>
            )}

            {loadingDiscover && discoverChannels.length === 0 ? (
              <div className="sidebar-empty">Finding public channels...</div>
            ) : discoverChannels.length === 0 ? (
              <div className="sidebar-empty">
                {discoverQuery.trim()
                  ? `No public channels found matching "${discoverQuery.trim()}".`
                  : 'No public channels available yet.'}
              </div>
            ) : (
              <>
                {discoverChannels.map((ch) => {
                  const isFollowing = followedSet.has(ch._id) || Boolean(ch.isFollowing);
                  const isBusy = busyFollowId === ch._id;
                  return (
                    <div
                      key={ch._id}
                      className="search-row channel-discover-row"
                      onClick={() => onSelectChannel?.(ch)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectChannel?.(ch);
                        }
                      }}
                    >
                      <div className="search-row-user">
                        <Avatar user={channelAsAvatarUser(ch)} size={44} />
                        <div className="user-row-body">
                          <div className="user-name">{ch.name}</div>
                          <div className="user-status">
                            @{ch.slug} &middot; {ch.followersCount || 0}{' '}
                            {(ch.followersCount || 0) === 1 ? 'follower' : 'followers'}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        className={`action-btn ${
                          isFollowing ? 'action-secondary' : 'action-primary'
                        }`}
                        disabled={isBusy}
                        onClick={(e) => handleQuickFollow(ch, e)}
                      >
                        {isBusy ? '...' : isFollowing ? 'Open' : 'Follow'}
                      </button>
                    </div>
                  );
                })}

                {hasMoreDiscover && (
                  <div className="status-load-more-wrap">
                    <button
                      type="button"
                      className="btn-secondary status-load-more-btn"
                      disabled={loadingMoreDiscover}
                      onClick={() => fetchDiscover(discoverQuery, discoverPage + 1, true)}
                    >
                      {loadingMoreDiscover ? 'Loading more...' : 'Load more channels'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default ChannelsTab;
