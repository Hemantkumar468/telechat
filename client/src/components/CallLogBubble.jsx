import React from 'react';
import { resolveCallLogViewModel } from '../utils/callLogFormat';

export const CallTypeIcon = ({ type = 'audio', size = 18 }) =>
  type === 'video' ? (
    <svg
      width={size}
      height={size}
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
  ) : (
    <svg
      width={size}
      height={size}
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
  );

export const CallDirectionArrow = ({ direction = 'incoming', size = 14 }) =>
  direction === 'outgoing' ? (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="call-dir-svg"
      aria-hidden="true"
    >
      <line x1="7" y1="17" x2="17" y2="7" />
      <polyline points="7 7 17 7 17 17" />
    </svg>
  ) : (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="call-dir-svg"
      aria-hidden="true"
    >
      <line x1="17" y1="7" x2="7" y2="17" />
      <polyline points="17 17 7 17 7 7" />
    </svg>
  );

const CallLogBubble = ({
  message,
  viewerId,
  canCallBack = true,
  callBackDisabled = false,
  onCallBack,
}) => {
  const meta = message?.callMeta || {};
  const fallbackSenderId =
    typeof message?.sender === 'object' ? message.sender?._id : message?.sender;

  const view = resolveCallLogViewModel(
    {
      callId: meta.callId,
      type: meta.type || meta.callType,
      callerId: meta.callerId || fallbackSenderId,
      status: meta.status,
      startedAt: meta.startedAt || message?.createdAt,
      duration: meta.duration,
    },
    viewerId
  );

  return (
    <div
      className={`call-log-bubble tone-${view.tone}`}
      role="group"
      aria-label={view.ariaLabel}
    >
      <div className="call-log-left">
        <span className={`call-log-type-badge tone-${view.tone}`}>
          <CallTypeIcon type={view.type} size={17} />
        </span>

        <div className="call-log-copy">
          <div className={`call-log-status-line tone-${view.tone}`}>
            <CallDirectionArrow direction={view.direction} size={14} />
            <span>{view.text}</span>
          </div>
          <div className="call-log-subline">
            <span>{view.direction === 'outgoing' ? 'Outgoing' : 'Incoming'}</span>
          </div>
        </div>
      </div>

      <div className="call-log-right">
        {view.timeLabel && <span className="call-log-time">{view.timeLabel}</span>}

        {canCallBack && (
          <button
            type="button"
            className="call-log-callback-btn"
            aria-label="Call back"
            title={view.type === 'video' ? 'Call back (video)' : 'Call back (voice)'}
            disabled={callBackDisabled}
            onClick={() => onCallBack?.(view.type)}
          >
            <CallTypeIcon type={view.type} size={18} />
          </button>
        )}
      </div>
    </div>
  );
};

export default CallLogBubble;
