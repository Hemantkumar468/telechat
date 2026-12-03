import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { shareOrCopyLink } from '../utils/shareLink';
import {
  compressImageFile,
  formatFileSize,
  getDocExtensionBadge,
  uploadChannelPostWithProgress,
  validateClientMediaSelection,
} from '../utils/media';
import {
  CHANNEL_EMOJIS,
  channelAsAvatarUser,
  formatChannelPostTime,
  formatChannelViewsCount,
  getChannelShareUrl,
  MAX_CHANNEL_POST_LENGTH,
  mergeChannelReactions,
} from '../utils/channelUtils';
import Avatar from './Avatar';

const ChannelInfoSheet = lazy(() => import('./ChannelInfoSheet'));

const ChannelWindow = ({
  channel,
  onBack,
  otherUnreadCount = 0,
  onChannelUpdated,
  onChannelFollowed,
  onChannelUnfollowed,
  onChannelDeleted,
  onPostsRead,
  registerChannelLiveHandler,
}) => {
  const { user } = useAuth();
  const { showToast } = useToast();

  const [posts, setPosts] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingPosts, setLoadingPosts] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [infoOpen, setInfoOpen] = useState(false);
  const infoTriggerRef = useRef(null);

  const [openPickerPostId, setOpenPickerPostId] = useState('');
  const [reactBusyKey, setReactBusyKey] = useState('');
  const [confirmDeletePostId, setConfirmDeletePostId] = useState('');
  const [deletingPostId, setDeletingPostId] = useState('');
  const [lightboxImage, setLightboxImage] = useState(null);
  const [followBusy, setFollowBusy] = useState(false);
  const [muteBusy, setMuteBusy] = useState(false);

  // Composer state (owner / admins only)
  const [composerText, setComposerText] = useState('');
  const [pendingAttachment, setPendingAttachment] = useState(null); // { category, file, previewUrl }
  const [pollOpen, setPollOpen] = useState(false);
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState(['', '']);
  const [posting, setPosting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);

  const feedBottomRef = useRef(null);
  const composerTextareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const uploadAbortRef = useRef(null);
  const activeChannelIdRef = useRef(channel?._id || '');

  const handleCloseInfo = useCallback(() => setInfoOpen(false), []);

  useEffect(() => {
    activeChannelIdRef.current = channel?._id || '';
  }, [channel?._id]);

  const clearPendingAttachment = useCallback(() => {
    setPendingAttachment((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  }, []);

  const fetchPostsPage = useCallback(
    async (targetChannelId, pageNum = 1, appendOlder = false) => {
      if (!targetChannelId) return;
      if (appendOlder) {
        setLoadingOlder(true);
      } else {
        setLoadingPosts(true);
        setLoadError('');
      }

      try {
        const data = await apiFetch(
          `/api/channels/${targetChannelId}/posts?page=${pageNum}&limit=20`
        );
        if (activeChannelIdRef.current !== targetChannelId) return;

        const incoming = data.posts || [];
        setPosts((prev) => {
          if (!appendOlder) return incoming;
          const existingIds = new Set(prev.map((p) => p._id));
          const uniqueOlder = incoming.filter((p) => !existingIds.has(p._id));
          return [...uniqueOlder, ...prev];
        });
        setPage(pageNum);
        setHasMore(Boolean(data.pagination?.hasMore));

        if (pageNum === 1) {
          onPostsRead?.(targetChannelId);
          requestAnimationFrame(() => {
            feedBottomRef.current?.scrollIntoView({ behavior: 'auto' });
          });
        }
      } catch (err) {
        if (activeChannelIdRef.current !== targetChannelId) return;
        setLoadError(
          getFriendlyErrorMessage(err, 'Could not load channel posts right now.')
        );
      } finally {
        setLoadingPosts(false);
        setLoadingOlder(false);
      }
    },
    [onPostsRead]
  );

  // Load posts when selected channel changes & refresh channel details cleanly
  useEffect(() => {
    setOpenPickerPostId('');
    setConfirmDeletePostId('');
    setLightboxImage(null);
    clearPendingAttachment();
    setPollOpen(false);
    setPollQuestion('');
    setPollOptions(['', '']);
    setComposerText('');
    if (composerTextareaRef.current) {
      composerTextareaRef.current.style.height = 'auto';
    }
    setUploadProgress(null);
    uploadAbortRef.current?.();
    uploadAbortRef.current = null;

    if (!channel?._id) {
      setPosts([]);
      return;
    }

    fetchPostsPage(channel._id, 1, false);
    apiFetch(`/api/channels/${channel._id}`)
      .then((res) => {
        if (res?.channel && activeChannelIdRef.current === res.channel._id) {
          onChannelUpdated?.(res.channel);
        }
      })
      .catch(() => {});
  }, [channel?._id, fetchPostsPage, clearPendingAttachment]);

  // Register live handler with ChatPage's single central socket listener (no duplicate listeners)
  useEffect(() => {
    if (typeof registerChannelLiveHandler !== 'function') return undefined;

    return registerChannelLiveHandler({
      onPostNew: ({ channelId, post }) => {
        if (channelId !== activeChannelIdRef.current || !post?._id) return;
        setPosts((prev) => {
          if (prev.some((p) => p._id === post._id)) return prev;
          return [...prev, { ...post, canDelete: Boolean(channel?.canPost) }];
        });
        onPostsRead?.(channelId);
        requestAnimationFrame(() => {
          feedBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
        });
      },
      onPostDeleted: ({ channelId, postId }) => {
        if (channelId !== activeChannelIdRef.current || !postId) return;
        setPosts((prev) => prev.filter((p) => p._id !== postId));
      },
      onReaction: ({ channelId, postId, reactions, actorId, emoji, action }) => {
        if (channelId !== activeChannelIdRef.current || !postId) return;
        setPosts((prev) =>
          prev.map((p) =>
            p._id === postId
              ? {
                  ...p,
                  reactions: mergeChannelReactions(p.reactions, {
                    reactions,
                    actorId,
                    emoji,
                    action,
                    myId: user?._id,
                  }),
                }
              : p
          )
        );
      },
      onPollUpdated: ({ channelId, postId, poll }) => {
        if (channelId !== activeChannelIdRef.current || !postId || !poll) return;
        setPosts((prev) =>
          prev.map((p) => {
            if (p._id !== postId) return p;
            const prevVotedMap = new Map(
              (p.poll?.options || []).map((o) => [o.id, Boolean(o.votedByMe)])
            );
            return {
              ...p,
              poll: {
                ...poll,
                options: (poll.options || []).map((opt) => ({
                  ...opt,
                  votedByMe: prevVotedMap.get(opt.id) || false,
                })),
              },
            };
          })
        );
      },
    });
  }, [registerChannelLiveHandler, channel?.canPost, onPostsRead, user?._id]);

  if (!channel) return null;

  const canPost = Boolean(channel.canPost);
  const canReact = Boolean(channel.isFollowing || canPost);
  const shareUrl = getChannelShareUrl(channel);
  const unreadLabel = otherUnreadCount > 99 ? '99+' : otherUnreadCount;

  const handleShareClick = async () => {
    if (!shareUrl) return;
    await shareOrCopyLink({
      url: shareUrl,
      title: channel?.name ? `${channel.name} on TeleChat` : 'TeleChat Channel',
      text: channel?.name
        ? `Follow "${channel.name}" on TeleChat:`
        : 'Follow this channel on TeleChat:',
      onToast: showToast,
      copiedMessage: 'Link copied.',
    });
  };

  const handleToggleFollow = async () => {
    if (followBusy) return;
    setFollowBusy(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/follow`, {
        method: 'POST',
      });
      if (data?.channel) {
        onChannelFollowed?.(data.channel);
        showToast(`Following ${channel.name}!`, { type: 'success' });
      }
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not follow this channel.'), {
        type: 'error',
      });
    } finally {
      setFollowBusy(false);
    }
  };

  const handleToggleMute = async () => {
    if (muteBusy) return;
    setMuteBusy(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/mute`, {
        method: 'PATCH',
        body: { muted: !channel.isMuted },
      });
      onChannelUpdated?.({
        ...channel,
        isMuted: Boolean(data.isMuted),
        mutedAt: data.mutedAt || null,
      });
      showToast(data.isMuted ? 'Channel muted.' : 'Notifications turned on.', {
        type: 'info',
      });
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not update mute setting.'), {
        type: 'error',
      });
    } finally {
      setMuteBusy(false);
    }
  };

  const handleReact = async (postId, emoji) => {
    if (!canReact || reactBusyKey) return;
    setReactBusyKey(`${postId}:${emoji}`);
    setOpenPickerPostId('');
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/posts/${postId}/react`, {
        method: 'POST',
        body: { emoji },
      });
      if (Array.isArray(data?.reactions)) {
        setPosts((prev) =>
          prev.map((p) => (p._id === postId ? { ...p, reactions: data.reactions } : p))
        );
      }
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not update reaction.'), {
        type: 'error',
      });
    } finally {
      setReactBusyKey('');
    }
  };

  const handlePollVote = async (postId, optionId) => {
    if (!canReact) return;
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/posts/${postId}/vote`, {
        method: 'POST',
        body: { optionId },
      });
      if (data?.poll) {
        setPosts((prev) =>
          prev.map((p) => (p._id === postId ? { ...p, poll: data.poll } : p))
        );
      }
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not record your vote.'), {
        type: 'error',
      });
    }
  };

  const handleDeletePost = async (postId) => {
    if (!postId || deletingPostId) return;
    setDeletingPostId(postId);
    try {
      await apiFetch(`/api/channels/${channel._id}/posts/${postId}`, {
        method: 'DELETE',
      });
      setPosts((prev) => prev.filter((p) => p._id !== postId));
      setConfirmDeletePostId('');
      showToast('Post deleted.', { type: 'info' });
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not delete post.'), {
        type: 'error',
      });
    } finally {
      setDeletingPostId('');
    }
  };

  // Auto-resize composer textarea cleanly as multi-line sentences are typed
  useEffect(() => {
    const el = composerTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [composerText, pollOpen]);

  const handleSelectFileObject = async (file) => {
    if (!file) return;

    const mime = (file.type || '').toLowerCase();
    const lower = (file.name || '').toLowerCase();
    let category = 'document';
    if (
      mime.startsWith('image/') ||
      /\.(jpg|jpeg|png|webp)$/i.test(lower)
    ) {
      category = 'image';
    } else if (mime.startsWith('video/') || /\.(mp4|webm)$/i.test(lower)) {
      category = 'video';
    } else if (mime.startsWith('audio/') || /\.(mp3|ogg|m4a)$/i.test(lower)) {
      category = 'audio';
    }

    const err = validateClientMediaSelection(file, category);
    if (err) {
      showToast(err, { type: 'error' });
      return;
    }

    let finalFile = file;
    if (category === 'image' && file.size > 2 * 1024 * 1024) {
      const compressed = await compressImageFile(file, 1920, 0.84);
      finalFile = compressed.file;
      if (finalFile.size > 10 * 1024 * 1024) {
        showToast('Photo must be under 10 MB.', { type: 'error' });
        return;
      }
    }

    clearPendingAttachment();
    setPollOpen(false);
    setPendingAttachment({
      category: category === 'image' || category === 'video' ? category : 'file',
      file: finalFile,
      previewUrl:
        category === 'image' || category === 'video'
          ? URL.createObjectURL(finalFile)
          : '',
    });
    requestAnimationFrame(() => composerTextareaRef.current?.focus());
  };

  const handleSelectFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    await handleSelectFileObject(file);
  };

  const handleComposerPaste = async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItem = items.find(
      (item) => item.kind === 'file' && item.type?.startsWith('image/')
    );
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (file) {
      e.preventDefault();
      await handleSelectFileObject(file);
    }
  };

  const handleSendPost = async (e) => {
    e.preventDefault();
    if (!canPost || posting) return;

    if (pollOpen) {
      const q = pollQuestion.trim();
      const validOpts = pollOptions.map((o) => o.trim()).filter(Boolean);
      if (!q) {
        showToast('Please enter a poll question.', { type: 'error' });
        return;
      }
      if (validOpts.length < 2) {
        showToast('Please enter at least 2 poll options.', { type: 'error' });
        return;
      }
      setPosting(true);
      try {
        const data = await apiFetch(`/api/channels/${channel._id}/posts`, {
          method: 'POST',
          body: { type: 'poll', question: q, options: validOpts },
        });
        if (data?.post) {
          setPosts((prev) =>
            prev.some((p) => p._id === data.post._id) ? prev : [...prev, data.post]
          );
          onChannelUpdated?.({ ...channel, lastPost: data.post });
          requestAnimationFrame(() => {
            feedBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
          });
        }
        setPollOpen(false);
        setPollQuestion('');
        setPollOptions(['', '']);
      } catch (err) {
        showToast(getFriendlyErrorMessage(err, 'Could not post poll.'), {
          type: 'error',
        });
      } finally {
        setPosting(false);
      }
      return;
    }

    const trimmedContent = composerText.trim();
    if (!pendingAttachment && !trimmedContent) return;

    if (pendingAttachment) {
      const formData = new FormData();
      formData.append('type', pendingAttachment.category);
      formData.append('file', pendingAttachment.file);
      if (trimmedContent) formData.append('content', trimmedContent);

      setPosting(true);
      setUploadProgress(0);
      const { promise, abort } = uploadChannelPostWithProgress({
        channelId: channel._id,
        formData,
        onProgress: (pct) => setUploadProgress(pct),
      });
      uploadAbortRef.current = abort;

      try {
        const data = await promise;
        uploadAbortRef.current = null;
        if (data?.post) {
          setPosts((prev) =>
            prev.some((p) => p._id === data.post._id) ? prev : [...prev, data.post]
          );
          onChannelUpdated?.({ ...channel, lastPost: data.post });
          requestAnimationFrame(() => {
            feedBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
          });
        }
        setComposerText('');
        clearPendingAttachment();
        requestAnimationFrame(() => composerTextareaRef.current?.focus());
      } catch (err) {
        uploadAbortRef.current = null;
        if (!err?.aborted) {
          showToast(getFriendlyErrorMessage(err, 'Could not upload post.'), {
            type: 'error',
          });
        }
      } finally {
        setPosting(false);
        setUploadProgress(null);
      }
      return;
    }

    setPosting(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/posts`, {
        method: 'POST',
        body: { type: 'text', content: trimmedContent },
      });
      if (data?.post) {
        setPosts((prev) =>
          prev.some((p) => p._id === data.post._id) ? prev : [...prev, data.post]
        );
        onChannelUpdated?.({ ...channel, lastPost: data.post });
        requestAnimationFrame(() => {
          feedBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
        });
      }
      setComposerText('');
      requestAnimationFrame(() => composerTextareaRef.current?.focus());
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, 'Could not publish post.'), {
        type: 'error',
      });
    } finally {
      setPosting(false);
    }
  };

  return (
    <main className="chat-window channel-window">
      {/* Channel Header */}
      <header className="chat-header">
        <button
          type="button"
          className="mobile-back-btn"
          onClick={onBack}
          aria-label="Back to channels"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25">
            <polyline points="15 18 9 12 15 6" />
          </svg>
          {otherUnreadCount > 0 && (
            <span className="mobile-back-badge" aria-hidden="true">
              {unreadLabel}
            </span>
          )}
        </button>

        <button
          ref={infoTriggerRef}
          type="button"
          className="chat-header-profile-btn"
          onClick={() => setInfoOpen(true)}
          aria-label={`View ${channel.name} channel info`}
        >
          <Avatar user={channelAsAvatarUser(channel)} size={42} />
          <div className="chat-header-info">
            <div className="chat-header-name" title={channel.name}>
              {channel.name}
            </div>
            <div className="chat-header-status">
              {channel.followersCount || 0}{' '}
              {(channel.followersCount || 0) === 1 ? 'follower' : 'followers'}
              {channel.visibility === 'private' ? ' · Private' : ''}
              {channel.isMuted ? ' · Muted' : ''}
            </div>
          </div>
        </button>

        <div className="chat-header-actions">
          {shareUrl && (
            <button
              type="button"
              className="icon-btn"
              onClick={handleShareClick}
              aria-label="Share channel link"
              title="Copy link"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="18" cy="5" r="3" />
                <circle cx="6" cy="12" r="3" />
                <circle cx="18" cy="19" r="3" />
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
              </svg>
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            onClick={() => setInfoOpen(true)}
            aria-label="Channel details"
            title="Channel info"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="16" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12.01" y2="8" />
            </svg>
          </button>
        </div>
      </header>

      {/* Posts Feed */}
      <div className="messages-container channel-posts-feed">
        {hasMore && (
          <div className="load-more-row">
            <button
              type="button"
              className="load-more-btn"
              disabled={loadingOlder}
              onClick={() => fetchPostsPage(channel._id, page + 1, true)}
            >
              {loadingOlder ? 'Loading...' : 'Load older posts'}
            </button>
          </div>
        )}

        {loadError && (
          <div className="status-error-card" role="alert">
            <span>{loadError}</span>
            <button
              type="button"
              className="retry-inline-btn"
              onClick={() => fetchPostsPage(channel._id, 1, false)}
            >
              Try again
            </button>
          </div>
        )}

        {loadingPosts && posts.length === 0 ? (
          <div className="messages-empty">Loading posts...</div>
        ) : posts.length === 0 && !loadError ? (
          <div className="messages-empty">
            {canPost
              ? 'No posts yet. Broadcast the first update below!'
              : 'No posts in this channel yet.'}
          </div>
        ) : (
          posts.map((post) => {
            const hasFileUnavailable =
              ['image', 'video', 'file'].includes(post.type) &&
              (post.unavailable || !post.mediaUrl);

            return (
              <article key={post._id} className="channel-post-card">
                <div className="channel-post-top">
                  <span className="channel-post-author">{channel.name}</span>
                  {(canPost || post.canDelete) && (
                    <div className="channel-post-delete-wrap">
                      {confirmDeletePostId === post._id ? (
                        <div className="channel-post-confirm-inline">
                          <button
                            type="button"
                            className="action-btn action-secondary"
                            disabled={deletingPostId === post._id}
                            onClick={() => setConfirmDeletePostId('')}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="action-btn action-danger"
                            disabled={deletingPostId === post._id}
                            onClick={() => handleDeletePost(post._id)}
                          >
                            {deletingPostId === post._id ? '...' : 'Delete'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="channel-post-delete-btn"
                          onClick={() => setConfirmDeletePostId(post._id)}
                          aria-label="Delete post"
                          title="Delete post"
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {hasFileUnavailable ? (
                  <div className="msg-file-unavailable">Media unavailable</div>
                ) : post.type === 'image' ? (
                  <button
                    type="button"
                    className="msg-image-btn"
                    onClick={() =>
                      setLightboxImage({ url: post.mediaUrl, alt: post.content || 'Photo' })
                    }
                  >
                    <img
                      src={post.mediaUrl}
                      alt={post.content || 'Channel photo'}
                      className="channel-post-image"
                      loading="lazy"
                    />
                  </button>
                ) : post.type === 'video' ? (
                  <video
                    src={post.mediaUrl}
                    controls
                    preload="none"
                    playsInline
                    className="channel-post-video"
                  />
                ) : post.type === 'file' ? (
                  <a
                    href={post.mediaUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    download={post.mediaName || 'file'}
                    className="msg-doc-card channel-post-file-link"
                  >
                    <span className="msg-doc-badge">
                      {getDocExtensionBadge(post.mediaName, post.mediaMimeType)}
                    </span>
                    <div className="msg-doc-info">
                      <div className="msg-doc-name">{post.mediaName || 'Attachment'}</div>
                      <div className="msg-doc-size">{formatFileSize(post.mediaSize)}</div>
                    </div>
                  </a>
                ) : null}

                {post.type === 'poll' && post.poll && (
                  <div className="channel-poll-card">
                    <div className="channel-poll-question">{post.poll.question}</div>
                    <div className="channel-poll-options">
                      {(post.poll.options || []).map((opt) => {
                        const pct =
                          post.poll.totalVotes > 0
                            ? Math.round((opt.count / post.poll.totalVotes) * 100)
                            : 0;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            className={`channel-poll-option-btn ${
                              opt.votedByMe ? 'voted' : ''
                            }`}
                            disabled={!canReact}
                            onClick={() => handlePollVote(post._id, opt.id)}
                          >
                            <span
                              className="channel-poll-option-fill"
                              style={{ width: `${pct}%` }}
                            />
                            <span className="channel-poll-option-label">{opt.text}</span>
                            <span className="channel-poll-option-pct">
                              {pct}% ({opt.count})
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="channel-poll-total">
                      {post.poll.totalVotes}{' '}
                      {post.poll.totalVotes === 1 ? 'vote' : 'votes'}
                    </div>
                  </div>
                )}

                {post.content && post.type !== 'poll' && (
                  <div className="channel-post-content">{post.content}</div>
                )}

                {/* Reactions + Views + Timestamp */}
                <div className="channel-post-footer">
                  <div className="channel-reactions-row">
                    {(post.reactions || []).map((r) => (
                      <button
                        key={r.emoji}
                        type="button"
                        className={`channel-reaction-pill ${
                          r.reactedByMe ? 'reacted' : ''
                        }`}
                        disabled={!canReact || reactBusyKey === `${post._id}:${r.emoji}`}
                        onClick={() => handleReact(post._id, r.emoji)}
                        aria-label={`${r.emoji} reaction count ${r.count}`}
                      >
                        <span>{r.emoji}</span>
                        <span>{r.count}</span>
                      </button>
                    ))}

                    {canReact && (
                      <button
                        type="button"
                        className="channel-react-add-btn"
                        onClick={() =>
                          setOpenPickerPostId((prev) =>
                            prev === post._id ? '' : post._id
                          )
                        }
                        aria-label="Add emoji reaction"
                      >
                        + React
                      </button>
                    )}
                  </div>

                  <div className="channel-post-stats">
                    <span
                      className="channel-views-badge"
                      title={`${post.viewsCount || 0} views`}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <span>{formatChannelViewsCount(post.viewsCount)}</span>
                    </span>
                    <span className="channel-post-time">
                      {formatChannelPostTime(post.createdAt)}
                    </span>
                  </div>
                </div>

                {openPickerPostId === post._id && canReact && (
                  <div className="channel-emoji-picker-bar" role="group" aria-label="Choose emoji">
                    {CHANNEL_EMOJIS.map((em) => (
                      <button
                        key={em}
                        type="button"
                        className="channel-emoji-pick-btn"
                        onClick={() => handleReact(post._id, em)}
                        aria-label={`React with ${em}`}
                      >
                        {em}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })
        )}

        <div ref={feedBottomRef} />
      </div>

      {/* Bottom Bar: Follow CTA | Read-only Follower Mute Bar | Admin Composer */}
      {!channel.isFollowing && !canPost ? (
        <div className="channel-readonly-bar">
          <button
            type="button"
            className="btn-primary channel-follow-cta-btn"
            disabled={followBusy}
            onClick={handleToggleFollow}
          >
            {followBusy ? 'Following...' : 'Follow channel'}
          </button>
        </div>
      ) : !canPost ? (
        <div className="channel-readonly-bar">
          <span className="channel-readonly-hint">Only channel admins can post</span>
          <button
            type="button"
            className="action-btn action-secondary"
            disabled={muteBusy}
            onClick={handleToggleMute}
          >
            {muteBusy ? '...' : channel.isMuted ? 'Unmute' : 'Mute'}
          </button>
        </div>
      ) : (
        <form className="channel-composer-shell" onSubmit={handleSendPost}>
          {pollOpen && (
            <div className="channel-poll-builder">
              <div className="channel-poll-builder-header">
                <strong>Create a poll</strong>
                <button
                  type="button"
                  className="retry-inline-btn"
                  onClick={() => setPollOpen(false)}
                >
                  Close poll
                </button>
              </div>
              <input
                type="text"
                className="channel-composer-input"
                placeholder="Ask a question..."
                maxLength={300}
                value={pollQuestion}
                onChange={(e) => setPollQuestion(e.target.value)}
              />
              {pollOptions.map((opt, idx) => (
                <div key={idx} className="channel-poll-option-input-row">
                  <input
                    type="text"
                    className="channel-composer-input"
                    placeholder={`Option ${idx + 1}`}
                    maxLength={120}
                    value={opt}
                    onChange={(e) =>
                      setPollOptions((prev) =>
                        prev.map((val, i) => (i === idx ? e.target.value : val))
                      )
                    }
                  />
                  {pollOptions.length > 2 && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove option ${idx + 1}`}
                      onClick={() =>
                        setPollOptions((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  )}
                </div>
              ))}
              {pollOptions.length < 6 && (
                <button
                  type="button"
                  className="action-btn action-secondary"
                  onClick={() => setPollOptions((prev) => [...prev, ''])}
                >
                  + Add option
                </button>
              )}
            </div>
          )}

          {pendingAttachment && (
            <div className="channel-composer-attachment-strip">
              {pendingAttachment.previewUrl &&
              pendingAttachment.category === 'image' ? (
                <img
                  src={pendingAttachment.previewUrl}
                  alt="Upload preview"
                  className="channel-composer-thumb"
                />
              ) : (
                <span className="msg-doc-badge">
                  {pendingAttachment.category.toUpperCase()}
                </span>
              )}
              <span className="channel-composer-file-name">
                {pendingAttachment.file?.name} (
                {formatFileSize(pendingAttachment.file?.size || 0)})
              </span>
              <button
                type="button"
                className="icon-btn"
                disabled={posting}
                onClick={clearPendingAttachment}
                aria-label="Remove attachment"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          )}

          {posting && uploadProgress !== null && (
            <div
              className="status-upload-progress-wrap"
              role="progressbar"
              aria-valuenow={uploadProgress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="status-upload-progress-track">
                <div
                  className="status-upload-progress-fill"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
              <span className="status-upload-progress-text">
                Uploading... {uploadProgress}%
              </span>
            </div>
          )}

          <div className="channel-composer-row">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,video/mp4,video/webm,audio/*,.pdf,.docx,.xlsx,.zip"
              hidden
              onChange={handleSelectFile}
              aria-label="Attach photo, video, or document"
            />

            <button
              type="button"
              className="icon-btn"
              disabled={posting || pollOpen}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach photo, video, or file"
              title="Attach media or file"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>

            <button
              type="button"
              className="icon-btn"
              disabled={posting || Boolean(pendingAttachment)}
              onClick={() => setPollOpen((prev) => !prev)}
              aria-label="Toggle poll builder"
              title="Create poll"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="18" y1="20" x2="18" y2="10" />
                <line x1="12" y1="20" x2="12" y2="4" />
                <line x1="6" y1="20" x2="6" y2="14" />
              </svg>
            </button>

            {!pollOpen && (
              <textarea
                ref={composerTextareaRef}
                rows={1}
                className="channel-composer-textarea"
                value={composerText}
                maxLength={pendingAttachment ? 1000 : MAX_CHANNEL_POST_LENGTH}
                onChange={(e) => setComposerText(e.target.value)}
                onPaste={handleComposerPaste}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSendPost(e);
                  }
                }}
                placeholder={
                  pendingAttachment ? 'Add a caption...' : 'Broadcast a post to followers...'
                }
                aria-label="Channel post message"
                disabled={posting}
              />
            )}

            {posting && uploadProgress !== null ? (
              <button
                type="button"
                className="action-btn action-danger"
                onClick={() => uploadAbortRef.current?.()}
              >
                Cancel
              </button>
            ) : (
              <button
                type="submit"
                className="send-btn"
                disabled={
                  posting ||
                  (!pollOpen && !pendingAttachment && !composerText.trim())
                }
                aria-label="Publish post"
                title="Publish post"
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="22" y1="2" x2="11" y2="13" />
                  <polygon points="22 2 15 22 11 13 2 9 22 2" />
                </svg>
              </button>
            )}
          </div>
        </form>
      )}

      {/* Channel Info & Admin Sheet */}
      {infoOpen && (
        <Suspense fallback={null}>
          <ChannelInfoSheet
            channel={channel}
            isOpen={infoOpen}
            onClose={handleCloseInfo}
            onChannelUpdated={onChannelUpdated}
            onChannelFollowed={onChannelFollowed}
            onChannelUnfollowed={onChannelUnfollowed}
            onChannelDeleted={onChannelDeleted}
            onToast={showToast}
            returnFocusRef={infoTriggerRef}
          />
        </Suspense>
      )}

      {/* Image Lightbox Preview */}
      {lightboxImage && (
        <div
          className="status-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
          onClick={() => setLightboxImage(null)}
        >
          <div className="channel-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="status-viewer-icon-btn"
              onClick={() => setLightboxImage(null)}
              aria-label="Close image preview"
              style={{ alignSelf: 'flex-end', marginBottom: '0.5rem' }}
            >
              &times;
            </button>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.alt}
              className="channel-lightbox-img"
            />
          </div>
        </div>
      )}
    </main>
  );
};

export default ChannelWindow;
