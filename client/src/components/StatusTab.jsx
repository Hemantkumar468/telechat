import React from 'react';
import Avatar from './Avatar';
import { formatStatusRelativeTime } from '../utils/statusUtils';

/**
 * Renders segmented unseen (colored) / seen (grey) rings around a contact's avatar.
 */
const StatusRingAvatar = ({ user, statuses = [], size = 46, isOnline = false }) => {
  const total = statuses.length;
  const ringBoxSize = size + 10;
  const center = ringBoxSize / 2;
  const radius = center - 2.5;
  const circumference = 2 * Math.PI * radius;

  if (total === 0) {
    return <Avatar user={user} size={size} isOnline={isOnline} />;
  }

  const gapPx = total > 1 ? 4 : 0;
  const segmentLength = Math.max(4, (circumference - gapPx * total) / total);

  return (
    <div
      className="status-ring-avatar"
      style={{ width: ringBoxSize, height: ringBoxSize }}
    >
      <svg
        width={ringBoxSize}
        height={ringBoxSize}
        viewBox={`0 0 ${ringBoxSize} ${ringBoxSize}`}
        className="status-ring-svg"
        aria-hidden="true"
      >
        {statuses.map((st, idx) => {
          const offset = -(idx * (segmentLength + gapPx));
          const isUnseen = !st.viewedByMe;
          return (
            <circle
              key={st._id || idx}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeDasharray={`${segmentLength} ${circumference}`}
              strokeDashoffset={offset}
              className={isUnseen ? 'status-ring-seg unseen' : 'status-ring-seg seen'}
            />
          );
        })}
      </svg>
      <div className="status-ring-inner">
        <Avatar user={user} size={size} isOnline={isOnline} />
      </div>
    </div>
  );
};

const StatusTab = ({
  user,
  myStatuses = [],
  statusFeed = [],
  loading = false,
  loadError = '',
  hasMoreFeed = false,
  loadingMore = false,
  onLoadMoreFeed,
  onRetry,
  onOpenCreate,
  onOpenMyStatus,
  onOpenContactStatus,
  onOpenStatusPrivacy,
}) => {
  const hasMyStatuses = myStatuses.length > 0;
  const latestMine = hasMyStatuses ? myStatuses[0] : null;
  const totalViewsLatest = latestMine?.viewersCount || 0;
  const totalLikesLatest = latestMine?.likesCount || 0;

  return (
    <div className="status-tab-wrap">
      <div className="status-tab-toolbar">
        <span className="status-tab-heading">Status</span>
        <button
          type="button"
          className="status-privacy-shortcut-btn"
          onClick={onOpenStatusPrivacy}
          aria-label="Status privacy settings"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <span>Privacy</span>
        </button>
      </div>

      {/* My Status Card */}
      <div className="status-my-card">
        <button
          type="button"
          className="status-my-main-btn"
          onClick={hasMyStatuses ? onOpenMyStatus : onOpenCreate}
          aria-label={
            hasMyStatuses
              ? `View your ${myStatuses.length} status updates`
              : 'Add your first status update'
          }
        >
          <div className="status-my-avatar-wrap">
            {hasMyStatuses ? (
              <StatusRingAvatar
                user={user}
                statuses={myStatuses.map((s) => ({ ...s, viewedByMe: false }))}
                size={46}
              />
            ) : (
              <div className="status-my-empty-ring">
                <Avatar user={user} size={46} />
                <span className="status-my-mini-plus" aria-hidden="true">
                  +
                </span>
              </div>
            )}
          </div>

          <div className="status-row-copy">
            <div className="status-row-name">My status</div>
            <div className="status-row-sub">
              {hasMyStatuses ? (
                <>
                  <span>
                    {myStatuses.length}{' '}
                    {myStatuses.length === 1 ? 'update' : 'updates'} &middot;{' '}
                    {formatStatusRelativeTime(latestMine?.createdAt)}
                  </span>
                  <span className="status-my-views-pill">
                    {totalViewsLatest} {totalViewsLatest === 1 ? 'view' : 'views'}
                    {totalLikesLatest > 0 ? ` · ♥ ${totalLikesLatest}` : ''}
                  </span>
                </>
              ) : (
                <span>Tap to add a text, photo, or video status</span>
              )}
            </div>
          </div>
        </button>

        <button
          type="button"
          className="status-add-plus-btn"
          onClick={onOpenCreate}
          aria-label="Create new status"
          title="Add status"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>

      {/* Contacts' Status Feed */}
      <div className="user-list">
        {loadError && (
          <div className="status-error-card" role="alert">
            <span>{loadError}</span>
            <button type="button" className="retry-inline-btn" onClick={onRetry}>
              Try again
            </button>
          </div>
        )}

        <div className="sidebar-section-label">
          Recent updates ({statusFeed.length})
        </div>

        {loading && statusFeed.length === 0 ? (
          <div className="sidebar-empty">Loading status updates...</div>
        ) : statusFeed.length === 0 ? (
          <div className="sidebar-empty">
            No status updates from your contacts yet.
          </div>
        ) : (
          <>
            {statusFeed.map((group, groupIndex) => {
              const contact = group.owner;
              if (!contact?._id) return null;
              const unseenCount = group.unseenCount || 0;
              const totalCount = group.statuses?.length || 0;
              const labelStatus =
                unseenCount > 0
                  ? `${unseenCount} new ${unseenCount === 1 ? 'update' : 'updates'}`
                  : `Viewed · ${totalCount} ${totalCount === 1 ? 'update' : 'updates'}`;

              return (
                <button
                  key={contact._id}
                  type="button"
                  className="status-contact-row"
                  onClick={() => onOpenContactStatus(groupIndex)}
                  aria-label={`${contact.name}, ${labelStatus}, ${formatStatusRelativeTime(
                    group.latestAt
                  )}`}
                >
                  <StatusRingAvatar
                    user={contact}
                    statuses={group.statuses || []}
                    size={46}
                  />

                  <div className="status-row-copy">
                    <div className="status-row-top">
                      <span className="status-row-name">{contact.name}</span>
                      <span
                        className={`status-row-time ${
                          group.hasUnseen ? 'unseen' : ''
                        }`}
                      >
                        {formatStatusRelativeTime(group.latestAt)}
                      </span>
                    </div>
                    <div className="status-row-sub">
                      <span className={group.hasUnseen ? 'status-unseen-label' : ''}>
                        {labelStatus}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}

            {hasMoreFeed && (
              <div className="status-load-more-wrap">
                <button
                  type="button"
                  className="btn-secondary status-load-more-btn"
                  disabled={loadingMore}
                  onClick={onLoadMoreFeed}
                >
                  {loadingMore ? 'Loading more...' : 'Load more statuses'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export { StatusRingAvatar };
export default StatusTab;
