import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useCall } from '../context/CallContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getCallPushStatus, subscribeToCallPush } from '../utils/pushNotifications';
import Avatar from './Avatar';

const FILTER_OPTIONS = [
  { id: 'all', label: 'All' },
  { id: 'missed', label: 'Missed' },
  { id: 'incoming', label: 'Incoming' },
  { id: 'outgoing', label: 'Outgoing' },
];

const formatShortDuration = (seconds) => {
  const secs = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
};

const formatCallTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
};

const formatDateGroupLabel = (isoDate) => {
  if (!isoDate) return 'Earlier';
  const date = new Date(isoDate);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return 'Today';

  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';

  return date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

const getOutcomeLabel = (call) => {
  const isIncoming = call.direction === 'incoming';
  const callKind = call.type === 'video' ? 'Video' : 'Voice';
  const lowerKind = call.type === 'video' ? 'video' : 'voice';

  if (call.status === 'answered' || call.status === 'completed') {
    return `${callKind} call, ${formatShortDuration(call.duration)}`;
  }
  if (call.status === 'missed') {
    return `Missed ${lowerKind} call`;
  }
  if (call.status === 'declined' || call.status === 'rejected') {
    return isIncoming ? 'Declined' : 'Not answered';
  }
  if (call.status === 'cancelled') {
    return 'Cancelled';
  }
  if (call.status === 'busy') {
    return 'Busy';
  }
  return isIncoming ? 'Incoming' : 'Outgoing';
};

const CallsHistory = ({ onOpenChat }) => {
  const { startCall, callHistoryRevision } = useCall();
  const { showToast } = useToast();

  const [filter, setFilter] = useState('all');
  const [calls, setCalls] = useState([]);
  const [loading, setLoading] = useState(true);
  const [pushBanner, setPushBanner] = useState({
    show: false,
    subscribing: false,
  });

  const loadCalls = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch(`/api/calls?filter=${encodeURIComponent(filter)}&limit=60`);
      setCalls(data.calls || []);
    } catch (error) {
      showToast(error, {
        type: 'error',
        fallback: 'Could not load your calls. Please try again.',
      });
    } finally {
      setLoading(false);
    }
  }, [filter, showToast]);

  useEffect(() => {
    loadCalls();
  }, [loadCalls, callHistoryRevision]);

  // Offer optional background call alerts once when server VAPID keys are active
  useEffect(() => {
    let cancelled = false;
    getCallPushStatus().then((status) => {
      if (cancelled) return;
      const shouldShow =
        status.supported &&
        status.enabledOnServer &&
        status.permission !== 'denied' &&
        !status.subscribed;
      setPushBanner({ show: shouldShow, subscribing: false });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleEnablePush = async () => {
    setPushBanner((prev) => ({ ...prev, subscribing: true }));
    try {
      await subscribeToCallPush();
      setPushBanner({ show: false, subscribing: false });
      showToast('Incoming call alerts turned on.', { type: 'success' });
    } catch {
      setPushBanner((prev) => ({ ...prev, subscribing: false }));
      showToast('Could not turn on call alerts right now.', { type: 'info' });
    }
  };

  // Group call history entries by calendar date (Today / Yesterday / Date)
  const groupedCalls = useMemo(() => {
    const groups = [];
    let currentLabel = null;

    calls.forEach((call) => {
      const dateLabel = formatDateGroupLabel(call.startedAt);
      if (dateLabel !== currentLabel) {
        currentLabel = dateLabel;
        groups.push({ label: dateLabel, items: [call] });
      } else {
        groups[groups.length - 1].items.push(call);
      }
    });

    return groups;
  }, [calls]);

  return (
    <div className="calls-tab-wrap">
      {pushBanner.show && (
        <div className="calls-push-card">
          <div className="calls-push-copy">
            <strong>Background call alerts</strong>
            <span>Get notified when someone calls while TeleChat is closed.</span>
          </div>
          <button
            type="button"
            className="action-btn action-primary"
            disabled={pushBanner.subscribing}
            onClick={handleEnablePush}
          >
            {pushBanner.subscribing ? '...' : 'Enable'}
          </button>
        </div>
      )}

      <div className="calls-filter-bar" role="tablist" aria-label="Filter calls">
        {FILTER_OPTIONS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            role="tab"
            aria-selected={filter === opt.id}
            className={`calls-filter-chip ${filter === opt.id ? 'active' : ''}`}
            onClick={() => setFilter(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <div className="user-list">
        {loading && calls.length === 0 ? (
          <div className="sidebar-empty">Loading call history...</div>
        ) : calls.length === 0 ? (
          <div className="sidebar-empty">
            {filter === 'missed'
              ? 'No missed calls.'
              : 'No voice or video calls yet.'}
          </div>
        ) : (
          groupedCalls.map((group) => (
            <div key={group.label}>
              <div className="calls-date-group-header">{group.label}</div>

              {group.items.map((call) => {
                const partner = call.partner || { name: 'TeleChat User' };
                const isIncoming = call.direction === 'incoming';
                const isMissed =
                  call.status === 'missed' ||
                  (call.status === 'busy' && isIncoming);

                return (
                  <div key={call._id} className="call-history-row">
                    <button
                      type="button"
                      className="call-history-main"
                      onClick={() => call.canCallBack && onOpenChat?.(partner)}
                      disabled={!call.canCallBack}
                    >
                      <Avatar user={partner} size={44} />

                      <div className="call-history-body">
                        <div className={`call-history-name ${isMissed ? 'missed' : ''}`}>
                          {partner.name}
                        </div>
                        <div className="call-history-meta">
                          <span
                            className={`call-dir-icon ${
                              isMissed ? 'missed' : isIncoming ? 'incoming' : 'outgoing'
                            }`}
                            aria-hidden="true"
                          >
                            {isIncoming ? '↙' : '↗'}
                          </span>
                          <span className={isMissed ? 'call-status-missed' : ''}>
                            {getOutcomeLabel(call)}
                          </span>
                        </div>
                        <div className="call-history-time">
                          {formatCallTime(call.startedAt)}
                        </div>
                      </div>
                    </button>

                    <div className="call-history-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={!call.canCallBack}
                        onClick={() => startCall(partner, 'audio')}
                        aria-label={`Voice call ${partner.name}`}
                        title={
                          call.canCallBack
                            ? 'Voice call'
                            : 'Calls only work with accepted contacts'
                        }
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                        </svg>
                      </button>

                      <button
                        type="button"
                        className="icon-btn"
                        disabled={!call.canCallBack}
                        onClick={() => startCall(partner, 'video')}
                        aria-label={`Video call ${partner.name}`}
                        title={
                          call.canCallBack
                            ? 'Video call'
                            : 'Calls only work with accepted contacts'
                        }
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polygon points="23 7 16 12 23 17 23 7" />
                          <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
                        </svg>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
};

export default CallsHistory;
