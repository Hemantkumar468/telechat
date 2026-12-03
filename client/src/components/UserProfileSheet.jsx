import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  downloadMediaFile,
  formatFileSize,
  getDocExtensionBadge,
  refreshMessageFileUrl,
} from '../utils/media';
import { trapTabKey } from '../utils/focusTrap';
import { getProfileShareUrl, shareOrCopyLink } from '../utils/shareLink';
import Avatar from './Avatar';
import AudioMessagePlayer from './AudioMessagePlayer';

const formatLastSeenText = (isoDate) => {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const timeStr = date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });

  if (date.toDateString() === now.toDateString()) {
    return `Last seen today at ${timeStr}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return `Last seen yesterday at ${timeStr}`;
  }

  const dateStr = date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return `Last seen ${dateStr} at ${timeStr}`;
};

/**
 * Responsive View Profile drawer:
 * - Mobile (< 768px): bottom sheet with safe-area padding
 * - Desktop (768px+): right side panel
 * Closeable via Back button, X button, backdrop tap, or Esc key.
 */
export const UserProfileSheet = ({
  userId,
  isOpen,
  onClose,
  onBack = null,
  returnFocusRef = null,
  onMessageUser = null,
  onBlockUser = null,
  onUnblockUser = null,
}) => {
  const { user: currentUser } = useAuth();
  const { socket } = useSocket();
  const { toast } = useToast();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [profileData, setProfileData] = useState(null);
  const [mediaFilter, setMediaFilter] = useState('all'); // 'all' | 'photos' | 'files' | 'voice'
  const [actionBusy, setActionBusy] = useState(''); // '' | 'mute' | 'block' | 'request'
  const [zoomMedia, setZoomMedia] = useState(null); // { type: 'image'|'video', url, name, messageId? }

  const sheetRef = useRef(null);
  const closeBtnRef = useRef(null);
  const refreshedIdsRef = useRef(new Set());
  const wasOpenRef = useRef(false);

  const loadProfile = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiFetch(`/api/users/${userId}/profile`);
      setProfileData(data);
    } catch (error) {
      const msg = getFriendlyErrorMessage(
        error,
        'Could not load this profile. Please try again.'
      );
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [userId, toast]);

  useEffect(() => {
    if (isOpen && userId) {
      setMediaFilter('all');
      setZoomMedia(null);
      refreshedIdsRef.current = new Set();
      loadProfile();
    }
  }, [isOpen, userId, loadProfile]);

  // Refresh open profile immediately when target (or viewer for reciprocal lastSeen) updates privacy
  useEffect(() => {
    if (!socket || !isOpen || !userId) return undefined;

    const handlePrivacyUpdated = ({ userId: updatedUserId } = {}) => {
      if (!updatedUserId || updatedUserId === userId || updatedUserId === currentUser?._id) {
        loadProfile();
      }
    };

    socket.on('privacy:updated', handlePrivacyUpdated);
    return () => socket.off('privacy:updated', handlePrivacyUpdated);
  }, [socket, isOpen, userId, currentUser?._id, loadProfile]);

  // Focus sheet on open and restore trigger focus on close
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      requestAnimationFrame(() => {
        closeBtnRef.current?.focus();
      });
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      setZoomMedia(null);
      requestAnimationFrame(() => {
        returnFocusRef?.current?.focus?.();
      });
    }
  }, [isOpen, returnFocusRef]);

  // Close zoom lightbox first on Esc, then close the profile sheet
  useEffect(() => {
    if (!isOpen) return undefined;

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (zoomMedia) {
          setZoomMedia(null);
          return;
        }
        onClose();
        return;
      }

      if (!zoomMedia) {
        trapTabKey(e, sheetRef.current);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, zoomMedia, onClose]);

  const handleRefreshMediaUrl = useCallback(async (messageId) => {
    if (!messageId || refreshedIdsRef.current.has(messageId)) return '';
    refreshedIdsRef.current.add(messageId);

    try {
      const data = await refreshMessageFileUrl(messageId);
      setProfileData((prev) => {
        if (!prev?.sharedMedia) return prev;
        return {
          ...prev,
          sharedMedia: prev.sharedMedia.map((item) =>
            item._id === messageId
              ? {
                  ...item,
                  file: {
                    ...item.file,
                    url: data?.url || '',
                    expiresAt: data?.expiresAt || 0,
                    unavailable: Boolean(data?.unavailable || !data?.url),
                  },
                }
              : item
          ),
        };
      });
      return data?.url || '';
    } catch {
      return '';
    }
  }, []);

  const handleToggleMute = async () => {
    if (!userId || actionBusy || !profileData?.available || profileData?.isSelf) return;
    const nextMuted = !profileData.isMuted;
    setActionBusy('mute');
    try {
      const data = await apiFetch(`/api/users/${userId}/mute`, {
        method: 'PATCH',
        body: { muted: nextMuted },
      });
      setProfileData((prev) =>
        prev ? { ...prev, isMuted: Boolean(data.isMuted) } : prev
      );
      toast.success(
        data.isMuted ? 'Notifications muted.' : 'Notifications unmuted.'
      );
    } catch (error) {
      toast.error(error, { fallback: 'Could not update mute setting.' });
    } finally {
      setActionBusy('');
    }
  };

  const handleBlockOrUnblock = async () => {
    if (!userId || actionBusy || profileData?.isSelf) return;
    setActionBusy('block');

    try {
      if (profileData?.blockedByMe) {
        if (typeof onUnblockUser === 'function') {
          await onUnblockUser(userId);
        } else {
          await apiFetch(`/api/blocks/${userId}`, { method: 'DELETE' });
        }
        toast.success('User unblocked.');
        await loadProfile();
      } else {
        if (typeof onBlockUser === 'function') {
          await onBlockUser(userId);
        } else {
          await apiFetch(`/api/blocks/${userId}`, { method: 'POST' });
        }
        setProfileData((prev) =>
          prev
            ? {
                ...prev,
                available: false,
                blockedByMe: true,
                canMessage: false,
                sharedMedia: [],
                profile: { _id: prev.profile?._id || userId, name: prev.profile?.name || '' },
              }
            : prev
        );
      }
    } catch (error) {
      toast.error(error, { fallback: 'Could not update block status.' });
    } finally {
      setActionBusy('');
    }
  };

  const handleSendFriendRequest = async () => {
    if (!userId || actionBusy) return;
    setActionBusy('request');
    try {
      const data = await apiFetch(`/api/requests/${userId}`, { method: 'POST' });
      if (data.autoAccepted) {
        toast.success('Contact request accepted.');
      } else {
        toast.success('Connection request sent.');
      }
      await loadProfile();
    } catch (error) {
      toast.error(error, { fallback: 'Could not send request. Please try again.' });
    } finally {
      setActionBusy('');
    }
  };

  const handleOpenMediaZoom = async (item) => {
    if (!item?.file || item.file.unavailable) return;
    let url = item.file.url;
    if (
      item.file.expiresAt &&
      Date.now() >= item.file.expiresAt - 30000 &&
      !refreshedIdsRef.current.has(item._id)
    ) {
      const freshUrl = await handleRefreshMediaUrl(item._id);
      if (!freshUrl) return;
      url = freshUrl;
    }
    if (!url) return;
    setZoomMedia({
      type: item.type === 'video' ? 'video' : 'image',
      url,
      name: item.file.name || 'Shared media',
      messageId: item._id,
    });
  };

  const sharedMedia = profileData?.sharedMedia || [];
  const filteredMedia = useMemo(() => {
    if (mediaFilter === 'photos') {
      return sharedMedia.filter((m) => m.type === 'image' || m.type === 'video');
    }
    if (mediaFilter === 'files') {
      return sharedMedia.filter((m) => m.type === 'document');
    }
    if (mediaFilter === 'voice') {
      return sharedMedia.filter((m) => m.type === 'audio');
    }
    return sharedMedia;
  }, [sharedMedia, mediaFilter]);

  if (!isOpen) return null;

  const profile = profileData?.profile;
  const available = profileData?.available !== false;
  const isSelf = Boolean(profileData?.isSelf);
  const canMessage = Boolean(profileData?.canMessage);
  const hasVisibleAvatar = available && Boolean(profile?.avatar);

  const statusLine = !available
    ? 'User not available'
    : profile?.isOnline
    ? 'online'
    : profile?.lastSeen
    ? formatLastSeenText(profile.lastSeen)
    : '';

  return (
    <>
      <div
        className="profile-sheet-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        ref={sheetRef}
        className="profile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="User profile"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />

        <div className="profile-sheet-header">
          <button
            type="button"
            className="settings-icon-btn profile-sheet-back-btn"
            onClick={onBack || onClose}
            aria-label={onBack ? 'Back' : 'Back to chat'}
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>

          <h2 className="profile-sheet-title">Profile</h2>

          <button
            ref={closeBtnRef}
            type="button"
            className="settings-icon-btn"
            onClick={onClose}
            aria-label="Close profile"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="profile-sheet-body">
          {loading ? (
            <div className="profile-sheet-loading">
              <div className="spinner" aria-hidden="true" />
              <span>Loading profile...</span>
            </div>
          ) : loadError && !profileData ? (
            <div className="profile-sheet-unavailable">
              <p>{loadError}</p>
              <button
                type="button"
                className="retry-inline-btn"
                onClick={loadProfile}
              >
                Try again
              </button>
            </div>
          ) : !available ? (
            <div className="profile-sheet-unavailable">
              <Avatar user={{ name: profile?.name || 'User', avatar: '' }} size={84} />
              <h3 className="profile-sheet-name">{profile?.name || 'TeleChat User'}</h3>
              <div className="profile-sheet-neutral-note" role="status">
                User not available
              </div>

              {profileData?.blockedByMe && (
                <div className="profile-sheet-actions">
                  <button
                    type="button"
                    className="profile-action-btn"
                    onClick={handleBlockOrUnblock}
                    disabled={actionBusy === 'block'}
                  >
                    {actionBusy === 'block' ? 'Updating...' : 'Unblock'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Hero: large avatar (tap to zoom if allowed), name, @username, online / last seen */}
              <div className="profile-sheet-hero">
                {hasVisibleAvatar ? (
                  <button
                    type="button"
                    className="profile-avatar-zoom-trigger"
                    onClick={() =>
                      setZoomMedia({
                        type: 'image',
                        url: profile.avatar,
                        name: profile.name || 'Profile photo',
                      })
                    }
                    aria-label="Zoom profile photo"
                  >
                    <Avatar
                      user={profile}
                      size={92}
                      isOnline={Boolean(profile?.isOnline)}
                    />
                  </button>
                ) : (
                  <Avatar
                    user={{ name: profile?.name || '', avatar: '' }}
                    size={92}
                    isOnline={Boolean(profile?.isOnline)}
                  />
                )}

                <h3 className="profile-sheet-name">{profile?.name}</h3>

                {profile?.username && (
                  <div className="profile-sheet-username">@{profile.username}</div>
                )}

                {statusLine && (
                  <div
                    className={`profile-sheet-status ${
                      profile?.isOnline ? 'online' : ''
                    }`}
                  >
                    {statusLine}
                  </div>
                )}
              </div>

              {/* Action row: Message, Mute, Block, Share profile */}
              <div className="profile-sheet-actions">
                {!isSelf && (
                  <>
                    {canMessage ? (
                      <button
                        type="button"
                        className="profile-action-btn primary"
                        onClick={() => {
                          if (typeof onMessageUser === 'function' && profile) {
                            onMessageUser(profile);
                          }
                          onClose();
                        }}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                        </svg>
                        <span>Message</span>
                      </button>
                    ) : profileData?.relationship === 'outgoing_pending' ? (
                      <button type="button" className="profile-action-btn" disabled>
                        <span>Requested</span>
                      </button>
                    ) : profileData?.relationship === 'none' ? (
                      <button
                        type="button"
                        className="profile-action-btn primary"
                        onClick={handleSendFriendRequest}
                        disabled={actionBusy === 'request'}
                      >
                        <span>
                          {actionBusy === 'request' ? 'Sending...' : 'Add contact'}
                        </span>
                      </button>
                    ) : null}

                    <button
                      type="button"
                      className={`profile-action-btn ${
                        profileData?.isMuted ? 'active' : ''
                      }`}
                      onClick={handleToggleMute}
                      disabled={actionBusy === 'mute'}
                      aria-pressed={Boolean(profileData?.isMuted)}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        {profileData?.isMuted ? (
                          <>
                            <path d="M11 5L6 9H2v6h4l5 4V5z" />
                            <line x1="23" y1="9" x2="17" y2="15" />
                            <line x1="17" y1="9" x2="23" y2="15" />
                          </>
                        ) : (
                          <>
                            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                          </>
                        )}
                      </svg>
                      <span>{profileData?.isMuted ? 'Unmute' : 'Mute'}</span>
                    </button>

                    <button
                      type="button"
                      className="profile-action-btn danger"
                      onClick={handleBlockOrUnblock}
                      disabled={actionBusy === 'block'}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <circle cx="12" cy="12" r="10" />
                        <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
                      </svg>
                      <span>{actionBusy === 'block' ? '...' : 'Block'}</span>
                    </button>
                  </>
                )}

                {profile?._id && (
                  <button
                    type="button"
                    className="profile-action-btn"
                    onClick={() =>
                      shareOrCopyLink({
                        url: getProfileShareUrl(profile._id),
                        title: profile.name ? `${profile.name} on TeleChat` : 'TeleChat Profile',
                        text: profile.name
                          ? `Connect with ${profile.name} on TeleChat:`
                          : 'Connect with this profile on TeleChat:',
                        onToast: (msg, opts) => showToast(msg, opts),
                        copiedMessage: 'Link copied.',
                      })
                    }
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="18" cy="5" r="3" />
                      <circle cx="6" cy="12" r="3" />
                      <circle cx="18" cy="19" r="3" />
                      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                    </svg>
                    <span>Share</span>
                  </button>
                )}
              </div>

              {/* Server-filtered identity details: render only fields returned by server */}
              {(profile?.bio || profile?.username || profile?.email) && (
                <div className="profile-info-card">
                  {profile?.bio && (
                    <div className="profile-info-row">
                      <span className="profile-info-label">Bio</span>
                      <span className="profile-info-value">{profile.bio}</span>
                    </div>
                  )}

                  {profile?.username && (
                    <div className="profile-info-row">
                      <span className="profile-info-label">Username</span>
                      <span className="profile-info-value accent">
                        @{profile.username}
                      </span>
                    </div>
                  )}

                  {profile?.email && (
                    <div className="profile-info-row">
                      <span className="profile-info-label">Email</span>
                      <span className="profile-info-value">{profile.email}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Shared Media Section */}
              {profileData?.isContact && (
                <div className="profile-media-section">
                  <div className="profile-media-header">
                    <h4 className="profile-media-heading">Shared media</h4>
                    <div className="profile-media-tabs" role="tablist" aria-label="Shared media filters">
                      {[
                        { key: 'all', label: 'All' },
                        { key: 'photos', label: 'Photos' },
                        { key: 'files', label: 'Files' },
                        { key: 'voice', label: 'Voice' },
                      ].map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          role="tab"
                          aria-selected={mediaFilter === tab.key}
                          className={`profile-media-tab ${
                            mediaFilter === tab.key ? 'active' : ''
                          }`}
                          onClick={() => setMediaFilter(tab.key)}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredMedia.length === 0 ? (
                    <div className="profile-media-empty">
                      No shared media in this category yet.
                    </div>
                  ) : (
                    <div
                      className={
                        mediaFilter === 'files' || mediaFilter === 'voice'
                          ? 'profile-media-list'
                          : 'profile-media-grid'
                      }
                    >
                      {filteredMedia.map((item) => {
                        const isUnavailable = Boolean(
                          item.file?.unavailable || !item.file?.url
                        );

                        if (item.type === 'image') {
                          return (
                            <button
                              key={item._id}
                              type="button"
                              className="profile-media-tile"
                              disabled={isUnavailable}
                              onClick={() => handleOpenMediaZoom(item)}
                              aria-label={`View ${item.file?.name || 'shared photo'}`}
                            >
                              {isUnavailable ? (
                                <span className="profile-media-fallback">Photo unavailable</span>
                              ) : (
                                <img
                                  src={item.file.url}
                                  alt={item.file.name || 'Shared photo'}
                                  loading="lazy"
                                  onError={() => handleRefreshMediaUrl(item._id)}
                                />
                              )}
                            </button>
                          );
                        }

                        if (item.type === 'video') {
                          return (
                            <button
                              key={item._id}
                              type="button"
                              className="profile-media-tile profile-media-video-tile"
                              disabled={isUnavailable}
                              onClick={() => handleOpenMediaZoom(item)}
                              aria-label={`Play ${item.file?.name || 'shared video'}`}
                            >
                              <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <polygon points="5 3 19 12 5 21 5 3" />
                              </svg>
                              <span className="profile-media-tile-label">
                                {item.file?.name || 'Video'}
                              </span>
                            </button>
                          );
                        }

                        if (item.type === 'audio') {
                          return (
                            <div key={item._id} className="profile-media-voice-row">
                              <AudioMessagePlayer
                                src={item.file?.url}
                                duration={item.file?.duration || item.duration || 0}
                                isMine={false}
                                messageId={item._id}
                                unavailable={isUnavailable}
                                onRefreshUrl={handleRefreshMediaUrl}
                              />
                            </div>
                          );
                        }

                        return (
                          <div key={item._id} className="profile-media-doc-row">
                            <span className="msg-doc-badge">
                              {getDocExtensionBadge(
                                item.file?.name,
                                item.file?.mimeType
                              )}
                            </span>
                            <div className="profile-media-doc-meta">
                              <div className="msg-doc-name" title={item.file?.name}>
                                {item.file?.name || 'Document'}
                              </div>
                              <div className="msg-doc-size">
                                {formatFileSize(item.file?.size || 0)}
                              </div>
                            </div>
                            {!isUnavailable && (
                              <button
                                type="button"
                                className="msg-doc-download"
                                onClick={() =>
                                  downloadMediaFile(item.file.url, item.file.name, {
                                    messageId: item._id,
                                    expiresAt: item.file.expiresAt,
                                  })
                                }
                                aria-label={`Download ${item.file?.name || 'file'}`}
                              >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                  <polyline points="7 10 12 15 17 10" />
                                  <line x1="12" y1="15" x2="12" y2="3" />
                                </svg>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </aside>

      {/* Tap-to-zoom full-screen media / avatar preview */}
      {zoomMedia && (
        <div
          className="lightbox-overlay profile-zoom-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={zoomMedia.name || 'Image preview'}
          onClick={() => setZoomMedia(null)}
        >
          <button
            type="button"
            className="lightbox-close"
            onClick={() => setZoomMedia(null)}
            aria-label="Close photo preview"
          >
            &times;
          </button>

          {zoomMedia.type === 'video' ? (
            <video
              src={zoomMedia.url}
              className="lightbox-img"
              controls
              autoPlay
              playsInline
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <img
              src={zoomMedia.url}
              alt={zoomMedia.name || 'Profile preview'}
              className="lightbox-img"
              onClick={(e) => e.stopPropagation()}
            />
          )}
        </div>
      )}
    </>
  );
};

/**
 * Group members drawer shown when clicking a group header;
 * clicking any member opens UserProfileSheet for that user.
 */
export const GroupMembersSheet = ({
  group,
  isOpen,
  onClose,
  onSelectMember,
  returnFocusRef = null,
}) => {
  const sheetRef = useRef(null);
  const closeBtnRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    requestAnimationFrame(() => closeBtnRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      trapTabKey(e, sheetRef.current);
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
    };
  }, [isOpen, onClose, returnFocusRef]);

  if (!isOpen || !group) return null;

  const members = group.members || [];

  return (
    <>
      <div className="profile-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        ref={sheetRef}
        className="profile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Group details"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />
        <div className="profile-sheet-header">
          <button
            type="button"
            className="settings-icon-btn profile-sheet-back-btn"
            onClick={onClose}
            aria-label="Back to chat"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <h2 className="profile-sheet-title">Group info</h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="settings-icon-btn"
            onClick={onClose}
            aria-label="Close group info"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="profile-sheet-body">
          <div className="profile-sheet-hero">
            <Avatar user={group} size={84} />
            <h3 className="profile-sheet-name">{group.name}</h3>
            <div className="profile-sheet-status">{members.length} members</div>
          </div>

          {group.description && (
            <div className="profile-info-card">
              <div className="profile-info-row">
                <span className="profile-info-label">Description</span>
                <span className="profile-info-value">{group.description}</span>
              </div>
            </div>
          )}

          <div className="profile-media-section">
            <h4 className="profile-media-heading">Members</h4>
            <div className="group-member-list">
              {members.map((entry) => {
                const memberUser = entry.user || entry;
                if (!memberUser?._id) return null;
                return (
                  <button
                    key={memberUser._id}
                    type="button"
                    className="group-member-row"
                    onClick={() => onSelectMember(memberUser._id)}
                  >
                    <Avatar user={memberUser} size={40} />
                    <div className="group-member-meta">
                      <div className="group-member-name">{memberUser.name}</div>
                      {memberUser.username && (
                        <div className="group-member-username">
                          @{memberUser.username}
                        </div>
                      )}
                    </div>
                    {entry.role === 'admin' && (
                      <span className="group-role-badge">admin</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </aside>
    </>
  );
};

export default UserProfileSheet;
