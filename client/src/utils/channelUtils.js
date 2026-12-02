/**
 * Shared constants, link helpers, formatters, and reaction/channel state updaters.
 */

export const CHANNEL_EMOJIS = ['👍', '❤️', '🔥', '😂', '😮', '😢', '👏', '🎉'];
export const MAX_CHANNEL_NAME = 60;
export const MAX_CHANNEL_DESCRIPTION = 300;
export const MAX_CHANNEL_POST_LENGTH = 4000;

export const channelAsAvatarUser = (channel) => ({
  name: channel?.name || 'Channel',
  avatar: channel?.photo || '',
});

export const formatChannelViewsCount = (count = 0) => {
  const n = Math.max(0, Number(count) || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
};

export const formatChannelPostTime = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

export const formatChannelSidebarTime = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

export const formatChannelPostPreview = (post) => {
  if (!post) return 'No posts yet';
  if (post.type === 'image') return post.content ? `📷 ${post.content}` : '📷 Photo';
  if (post.type === 'video') return post.content ? `🎥 ${post.content}` : '🎥 Video';
  if (post.type === 'file') {
    return post.mediaName ? `📎 ${post.mediaName}` : '📎 Attachment';
  }
  if (post.type === 'poll') {
    return `📊 ${post.poll?.question || post.content || 'Poll'}`;
  }
  return post.content || 'Post';
};

export const getChannelShareUrl = (channel) => {
  if (!channel) return '';
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  if (channel.visibility === 'private') {
    if (!channel.inviteToken) return '';
    return `${origin}/channel/join/${channel.inviteToken}`;
  }
  const slugOrId = channel.slug || channel._id;
  return `${origin}/chat?channel=${encodeURIComponent(slugOrId)}`;
};

export const sortChannelsByActivity = (list = []) =>
  [...list].sort((a, b) => {
    const aTime = new Date(a.lastPost?.createdAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.lastPost?.createdAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });

/**
 * Merges a Socket.io "channel:reaction" payload into a post's existing reactions array
 * while accurately preserving the current viewer's `reactedByMe` flags.
 */
export const mergeChannelReactions = (
  prevReactions = [],
  { reactions: serverReactions = [], actorId, emoji, action, myId }
) => {
  const prevMineMap = new Map(
    (prevReactions || []).map((r) => [r.emoji, Boolean(r.reactedByMe)])
  );

  return (serverReactions || [])
    .filter((r) => (Number(r.count) || 0) > 0)
    .map((r) => {
      let reactedByMe = Boolean(prevMineMap.get(r.emoji));
      if (actorId && myId && actorId === myId && r.emoji === emoji) {
        reactedByMe = action === 'added';
      }
      return {
        emoji: r.emoji,
        count: Number(r.count) || 0,
        reactedByMe,
      };
    });
};
