/**
 * Shared constants, formatters, and pure state updaters for Status (stories).
 */

export const STATUS_AUTO_ADVANCE_MS = 5000;
export const MAX_STATUS_TEXT_LENGTH = 700;
export const MAX_STATUS_CAPTION_LENGTH = 500;

export const STATUS_BG_COLORS = [
  { hex: '#0f766e', label: 'Deep teal' },
  { hex: '#1e3a8a', label: 'Royal blue' },
  { hex: '#6d28d9', label: 'Violet' },
  { hex: '#be123c', label: 'Crimson' },
  { hex: '#b45309', label: 'Warm amber' },
  { hex: '#065f46', label: 'Forest green' },
  { hex: '#334155', label: 'Slate' },
  { hex: '#111827', label: 'Midnight' },
];

export const STATUS_PRIVACY_OPTIONS = [
  { value: 'contacts', label: 'My contacts' },
  { value: 'selected', label: 'Only share with...' },
  { value: 'exceptWho', label: 'My contacts except...' },
];

export const formatStatusRelativeTime = (isoDate) => {
  if (!isoDate) return '';
  const ts = new Date(isoDate).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return 'Earlier';
};

export const formatStatusClockTime = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

export const describeStatusPrivacy = (privacy, selectedCount = 0, exceptCount = 0) => {
  if (privacy === 'selected') {
    return `Only ${selectedCount} ${selectedCount === 1 ? 'contact' : 'contacts'}`;
  }
  if (privacy === 'exceptWho') {
    return exceptCount > 0
      ? `Contacts except ${exceptCount}`
      : 'My contacts (0 excluded)';
  }
  return 'My contacts';
};

const computeGroupMeta = (groupStatuses = []) => {
  const sorted = [...groupStatuses].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
  const unseenCount = sorted.filter((s) => !s.viewedByMe).length;
  const latestAt = sorted.length > 0 ? sorted[sorted.length - 1].createdAt : null;
  return {
    statuses: sorted,
    latestAt,
    totalCount: sorted.length,
    unseenCount,
    hasUnseen: unseenCount > 0,
    seenAll: sorted.length > 0 && unseenCount === 0,
  };
};

export const upsertStatusIntoFeed = (feed = [], incomingStatus) => {
  if (!incomingStatus?._id || !incomingStatus?.owner?._id) return feed;
  const ownerId = incomingStatus.owner._id;
  const targetIdx = feed.findIndex((g) => g.owner?._id === ownerId);

  let nextFeed;
  if (targetIdx === -1) {
    const group = {
      owner: incomingStatus.owner,
      ...computeGroupMeta([incomingStatus]),
    };
    nextFeed = [group, ...feed];
  } else {
    nextFeed = feed.map((group, idx) => {
      if (idx !== targetIdx) return group;
      const existingIdx = group.statuses.findIndex((s) => s._id === incomingStatus._id);
      const nextStatuses =
        existingIdx === -1
          ? [...group.statuses, incomingStatus]
          : group.statuses.map((s, sIdx) => (sIdx === existingIdx ? incomingStatus : s));
      return {
        ...group,
        owner: incomingStatus.owner || group.owner,
        ...computeGroupMeta(nextStatuses),
      };
    });
  }

  return nextFeed.sort(
    (a, b) => new Date(b.latestAt || 0).getTime() - new Date(a.latestAt || 0).getTime()
  );
};

export const removeStatusFromFeed = (feed = [], statusId, ownerId = null) => {
  if (!statusId) return feed;
  let changed = false;
  const nextFeed = [];

  for (const group of feed) {
    if (ownerId && group.owner?._id !== ownerId) {
      nextFeed.push(group);
      continue;
    }
    const filtered = group.statuses.filter((s) => s._id !== statusId);
    if (filtered.length !== group.statuses.length) {
      changed = true;
      if (filtered.length > 0) {
        nextFeed.push({
          ...group,
          ...computeGroupMeta(filtered),
        });
      }
    } else {
      nextFeed.push(group);
    }
  }

  return changed ? nextFeed : feed;
};

export const markStatusViewedInFeed = (feed = [], ownerId, statusId) => {
  if (!statusId) return feed;
  let changed = false;
  const nextFeed = feed.map((group) => {
    if (ownerId && group.owner?._id !== ownerId) return group;
    const hit = group.statuses.some((s) => s._id === statusId && !s.viewedByMe);
    if (!hit) return group;
    changed = true;
    const updatedStatuses = group.statuses.map((s) =>
      s._id === statusId ? { ...s, viewedByMe: true } : s
    );
    return {
      ...group,
      ...computeGroupMeta(updatedStatuses),
    };
  });
  return changed ? nextFeed : feed;
};

export const setStatusLikedInFeed = (feed = [], ownerId, statusId, liked) => {
  if (!statusId) return feed;
  const nextLiked = Boolean(liked);
  let changed = false;
  const nextFeed = feed.map((group) => {
    if (ownerId && group.owner?._id !== ownerId) return group;
    const hit = group.statuses.some(
      (s) => s._id === statusId && Boolean(s.likedByMe) !== nextLiked
    );
    if (!hit) return group;
    changed = true;
    const updatedStatuses = group.statuses.map((s) =>
      s._id === statusId ? { ...s, likedByMe: nextLiked } : s
    );
    return {
      ...group,
      statuses: updatedStatuses,
    };
  });
  return changed ? nextFeed : feed;
};
