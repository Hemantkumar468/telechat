/**
 * Formats duration seconds into WhatsApp-style labels:
 * e.g. 155 -> "2:35", 3720 -> "1h 02m".
 */
export const formatCallLogDuration = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

export const formatCallLogTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
};

export const formatCallDateGroupLabel = (isoDate) => {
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

/**
 * Resolves viewer-relative call direction, normalized status, copy, color tone, and ARIA label
 * so caller & callee each see their own perspective of the exact same call record.
 */
export const resolveCallLogViewModel = (rawData = {}, viewerId = '') => {
  const callType =
    rawData.type === 'video' || rawData.callType === 'video' ? 'video' : 'audio';
  const callerIdStr = rawData.callerId ? String(rawData.callerId) : '';
  const viewerIdStr = viewerId ? String(viewerId) : '';

  const direction =
    callerIdStr && viewerIdStr
      ? callerIdStr === viewerIdStr
        ? 'outgoing'
        : 'incoming'
      : rawData.direction === 'outgoing'
      ? 'outgoing'
      : 'incoming';

  const rawStatus = String(rawData.status || '').trim();
  const duration = Math.max(0, Number(rawData.duration) || 0);
  const startedAt = rawData.startedAt || rawData.createdAt || null;
  const timeLabel = formatCallLogTime(startedAt);

  let status = 'missed';
  if (rawStatus === 'answered' || rawStatus === 'completed') {
    status = 'answered';
  } else if (rawStatus === 'cancelled') {
    status = 'cancelled';
  } else if (rawStatus === 'declined' || rawStatus === 'rejected') {
    status = 'declined';
  } else if (rawStatus === 'busy') {
    status = 'busy';
  } else if (rawStatus === 'noAnswer' || rawStatus === 'missed') {
    status = direction === 'outgoing' ? 'noAnswer' : 'missed';
  }

  let tone = 'grey';
  let text = '';

  switch (status) {
    case 'answered': {
      tone = 'green';
      const prefix = callType === 'video' ? 'Video call' : 'Voice call';
      text = `${prefix}, ${formatCallLogDuration(duration)}`;
      break;
    }
    case 'missed': {
      tone = 'red';
      text = callType === 'video' ? 'Missed video call' : 'Missed voice call';
      break;
    }
    case 'noAnswer': {
      tone = 'red';
      text = 'No answer';
      break;
    }
    case 'cancelled': {
      tone = 'grey';
      text = 'Cancelled call';
      break;
    }
    case 'declined': {
      tone = 'grey';
      text = 'Declined call';
      break;
    }
    case 'busy': {
      tone = 'orange';
      text = 'Busy';
      break;
    }
    default: {
      tone = 'grey';
      text = callType === 'video' ? 'Video call' : 'Voice call';
    }
  }

  const directionWord = direction === 'outgoing' ? 'Outgoing' : 'Incoming';
  const partnerPart = rawData.partnerName ? ` with ${rawData.partnerName}` : '';
  const timePart = timeLabel ? ` at ${timeLabel}` : '';
  const ariaLabel =
    status === 'missed'
      ? `${text}${partnerPart}${timePart}`
      : `${directionWord} ${text}${partnerPart}${timePart}`;

  return {
    callId: rawData.callId ? String(rawData.callId) : '',
    type: callType,
    direction,
    status,
    startedAt,
    duration,
    timeLabel,
    tone,
    text,
    ariaLabel,
  };
};
