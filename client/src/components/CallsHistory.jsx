import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useCall } from '../context/CallContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getCallPushStatus, subscribeToCallPush } from '../utils/pushNotifications';
import {
  formatCallDateGroupLabel,
  resolveCallLogViewModel,
} from '../utils/callLogFormat';
import { CallDirectionArrow, CallTypeIcon } from './CallLogBubble';
import Avatar from './Avatar';

const FILTER_OPTIONS = [
  { id: 'all', label: 'All' },
  { id: 'missed', label: 'Missed' },
  { id: 'incoming', label: 'Incoming' },
  { id: 'outgoing', label: 'Outgoing' },
];

const CallsHistory = ({ onOpenChat, onOpenGroup }) => {
  const { user } = useAuth();
  const { startCall, startGroupCall, callState, callHistoryRevision } = useCall();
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
      const seen = new Set();
      const uniqueCalls = (data.calls || []).filter((entry) => {
        const key = String(entry.callId || entry._id || '');
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      setCalls(uniqueCalls);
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

  // Offer optional background call alerts when server VAPID keys are active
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
      const dateLabel = formatCallDateGroupLabel(call.startedAt);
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
                const isGroupCall = Boolean(call.isGroup || call.group?._id);
                const targetObj = isGroupCall ? call.group : call.partner;
                const partner = targetObj || { name: isGroupCall ? 'Group' : 'TeleChat User' };
                const view = resolveCallLogViewModel(
                  {
                    callId: call.callId || call._id,
                    type: call.type,
                    callerId: call.callerId,
                    direction: call.direction,
                    status: call.status,
                    startedAt: call.startedAt,
                    duration: call.duration,
                    partnerName: partner.name,
                  },
                  user?._id
                );

                return (
                  <div
                    key={call._id}
                    className="call-history-row"
                    aria-label={view.ariaLabel}
                  >
                    <button
                      type="button"
                      className="call-history-main"
                      onClick={() => {
                        if (!call.canCallBack) return;
                        if (isGroupCall) {
                          onOpenGroup?.(partner);
                        } else {
                          onOpenChat?.(partner);
                        }
                      }}
                      disabled={!call.canCallBack}
                    >
                      <Avatar user={partner} size={44} />

                      <div className="call-history-body">
                        <div className={`call-history-name tone-${view.tone}`}>
                          {partner.name}
                        </div>
                        <div className={`call-history-meta tone-${view.tone}`}>
                          <CallDirectionArrow direction={view.direction} size={13} />
                          <CallTypeIcon type={view.type} size={13} />
                          <span>{isGroupCall ? `Group · ${view.text}` : view.text}</span>
                        </div>
                      </div>
                    </button>

                    <div className="call-history-right">
                      {view.timeLabel && (
                        <span className="call-history-time">{view.timeLabel}</span>
                      )}

                      <button
                        type="button"
                        className="call-log-callback-btn"
                        disabled={!call.canCallBack || callState !== 'idle'}
                        onClick={() =>
                          isGroupCall
                            ? startGroupCall(partner, view.type)
                            : startCall(partner, view.type)
                        }
                        aria-label="Call back"
                        title={
                          call.canCallBack
                            ? view.type === 'video'
                              ? `Video call ${partner.name}`
                              : `Voice call ${partner.name}`
                            : isGroupCall
                            ? 'Group calls require active membership'
                            : 'Calls only work with accepted contacts'
                        }
                      >
                        <CallTypeIcon type={view.type} size={18} />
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
