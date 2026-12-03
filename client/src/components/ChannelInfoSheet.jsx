import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { compressImageFile, validateClientMediaSelection } from '../utils/media';
import { copyTextWithFallback, shareOrCopyLink } from '../utils/shareLink';
import {
  channelAsAvatarUser,
  getChannelShareUrl,
  MAX_CHANNEL_DESCRIPTION,
  MAX_CHANNEL_NAME,
} from '../utils/channelUtils';
import { trapTabKey } from '../utils/focusTrap';
import Avatar from './Avatar';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const ChannelInfoSheet = ({
  channel,
  isOpen,
  onClose,
  onChannelUpdated,
  onChannelFollowed,
  onChannelUnfollowed,
  onChannelDeleted,
  onToast,
  returnFocusRef,
}) => {
  const [editing, setEditing] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [slugInput, setSlugInput] = useState('');
  const [visInput, setVisInput] = useState('public');
  const [savingInfo, setSavingInfo] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [muting, setMuting] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [resettingInvite, setResettingInvite] = useState(false);
  const [confirmResetInvite, setConfirmResetInvite] = useState(false);
  const [followBusy, setFollowBusy] = useState(false);
  const [confirmUnfollow, setConfirmUnfollow] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Admin/Owner-only Followers & Admin Management state
  const [followers, setFollowers] = useState([]);
  const [followersTotal, setFollowersTotal] = useState(0);
  const [followersPage, setFollowersPage] = useState(1);
  const [hasMoreFollowers, setHasMoreFollowers] = useState(false);
  const [loadingFollowers, setLoadingFollowers] = useState(false);
  const [followersError, setFollowersError] = useState('');
  const [busyAdminUserId, setBusyAdminUserId] = useState('');

  const [addAdminOpen, setAddAdminOpen] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [userSearchResults, setUserSearchResults] = useState([]);
  const [searchingUsers, setSearchingUsers] = useState(false);

  const sheetRef = useRef(null);
  const closeBtnRef = useRef(null);
  const photoInputRef = useRef(null);
  const copiedTimerRef = useRef(null);
  const wasOpenRef = useRef(false);

  const isOwner = Boolean(channel?.isOwner);
  const isAdmin = Boolean(channel?.isAdmin);
  const shareUrl = getChannelShareUrl(channel);

  const loadFollowers = useCallback(
    async (pageNum = 1, append = false) => {
      if (!channel?._id || !isAdmin) return;
      setLoadingFollowers(true);
      setFollowersError('');
      try {
        const data = await apiFetch(
          `/api/channels/${channel._id}/followers?page=${pageNum}&limit=40`
        );
        const rows = data.followers || [];
        setFollowers((prev) => {
          if (!append) return rows;
          const seen = new Set(prev.map((r) => r.user?._id));
          return [...prev, ...rows.filter((r) => !seen.has(r.user?._id))];
        });
        setFollowersTotal(data.total ?? rows.length);
        setFollowersPage(pageNum);
        setHasMoreFollowers(Boolean(data.pagination?.hasMore));
      } catch (err) {
        setFollowersError(
          getFriendlyErrorMessage(err, 'Could not load followers right now.')
        );
      } finally {
        setLoadingFollowers(false);
      }
    },
    [channel?._id, isAdmin]
  );

  useEffect(() => {
    if (!isOpen || !channel) return;
    setEditing(false);
    setNameInput(channel.name || '');
    setDescInput(channel.description || '');
    setSlugInput(channel.slug || '');
    setVisInput(channel.visibility || 'public');
    setConfirmUnfollow(false);
    setConfirmDelete(false);
    setConfirmResetInvite(false);
    setAddAdminOpen(false);
    setUserSearch('');
    setUserSearchResults([]);

    if (isAdmin) {
      loadFollowers(1, false);
    } else {
      setFollowers([]);
    }

    requestAnimationFrame(() => closeBtnRef.current?.focus());
  }, [isOpen, channel?._id, isAdmin, loadFollowers]);

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      requestAnimationFrame(() => returnFocusRef?.current?.focus());
    }
  }, [isOpen, returnFocusRef]);

  useEffect(() => {
    if (!isOpen) return undefined;

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (confirmDelete && !deleting) {
          setConfirmDelete(false);
        } else {
          onClose();
        }
        return;
      }
      trapTabKey(e, sheetRef.current);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, confirmDelete, deleting, onClose]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !isOwner || !addAdminOpen) return undefined;
    const timer = setTimeout(async () => {
      setSearchingUsers(true);
      try {
        const q = encodeURIComponent(userSearch.trim());
        const data = await apiFetch(q ? `/api/users?search=${q}` : '/api/users');
        setUserSearchResults(data.users || []);
      } catch {
        setUserSearchResults([]);
      } finally {
        setSearchingUsers(false);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [isOpen, isOwner, addAdminOpen, userSearch]);

  if (!isOpen || !channel) return null;

  const handleSaveInfo = async (e) => {
    e.preventDefault();
    if (savingInfo) return;
    const trimmedName = nameInput.trim();
    if (!trimmedName) {
      onToast('Channel name cannot be empty.', { type: 'error' });
      return;
    }

    setSavingInfo(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}`, {
        method: 'PATCH',
        body: {
          name: trimmedName,
          description: descInput.trim(),
          slug: slugInput.trim(),
          visibility: visInput,
        },
      });
      if (data?.channel) onChannelUpdated?.(data.channel);
      setEditing(false);
      onToast('Channel updated.', { type: 'success' });
    } catch (err) {
      onToast(
        getFriendlyErrorMessage(err, 'Could not update channel details.'),
        { type: 'error' }
      );
    } finally {
      setSavingInfo(false);
    }
  };

  const handlePhotoUpload = async (e) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    if (!rawFile || uploadingPhoto) return;

    const err = validateClientMediaSelection(rawFile, 'image');
    if (err) {
      onToast(err, { type: 'error' });
      return;
    }

    setUploadingPhoto(true);
    try {
      const { file } = await compressImageFile(rawFile, 960, 0.84);
      if (file.size > MAX_PHOTO_BYTES) {
        onToast('Channel photo must be 5 MB or less.', { type: 'error' });
        return;
      }
      const formData = new FormData();
      formData.append('photo', file);
      const data = await apiFetch(`/api/channels/${channel._id}`, {
        method: 'PATCH',
        body: formData,
      });
      if (data?.channel) onChannelUpdated?.(data.channel);
      onToast('Channel photo updated.', { type: 'success' });
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, 'Could not update photo.'), {
        type: 'error',
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleRemovePhoto = async () => {
    if (uploadingPhoto) return;
    setUploadingPhoto(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}`, {
        method: 'PATCH',
        body: { removePhoto: true },
      });
      if (data?.channel) onChannelUpdated?.(data.channel);
      onToast('Channel photo removed.', { type: 'info' });
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not remove photo.'), {
        type: 'error',
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleToggleMute = async () => {
    if (muting) return;
    setMuting(true);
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
      onToast(data.isMuted ? 'Channel muted.' : 'Channel notifications turned on.', {
        type: 'info',
      });
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not change mute setting.'), {
        type: 'error',
      });
    } finally {
      setMuting(false);
    }
  };

  const handleCopyShareLink = async () => {
    if (!shareUrl) return;
    const res = await copyTextWithFallback(shareUrl);
    if (res.ok) {
      setCopiedLink(true);
      onToast('Link copied.', { type: 'success' });
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedLink(false), 2000);
    } else {
      onToast('Could not copy automatically. Long-press the link instead.', {
        type: 'error',
      });
    }
  };

  const handleShareChannelLink = async () => {
    if (!shareUrl) return;
    await shareOrCopyLink({
      url: shareUrl,
      title: channel?.name ? `${channel.name} on TeleChat` : 'TeleChat Channel',
      text: channel?.name
        ? `Follow "${channel.name}" on TeleChat:`
        : 'Follow this channel on TeleChat:',
      onToast: (msg, opts) => onToast(msg, opts),
      copiedMessage: 'Link copied.',
    });
  };

  const handleResetInvite = async () => {
    if (resettingInvite) return;
    setResettingInvite(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/invite/reset`, {
        method: 'POST',
      });
      if (data?.channel) onChannelUpdated?.(data.channel);
      setConfirmResetInvite(false);
      onToast('Previous invite link deactivated. New link created.', {
        type: 'success',
      });
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not reset invite link.'), {
        type: 'error',
      });
    } finally {
      setResettingInvite(false);
    }
  };

  const handleFollow = async () => {
    if (followBusy) return;
    setFollowBusy(true);
    try {
      const data = await apiFetch(`/api/channels/${channel._id}/follow`, {
        method: 'POST',
      });
      if (data?.channel) onChannelFollowed?.(data.channel);
      onToast('Following channel.', { type: 'success' });
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not follow this channel.'), {
        type: 'error',
      });
    } finally {
      setFollowBusy(false);
    }
  };

  const handleUnfollow = async () => {
    if (followBusy) return;
    setFollowBusy(true);
    try {
      await apiFetch(`/api/channels/${channel._id}/follow`, { method: 'DELETE' });
      onToast(`Unfollowed ${channel.name}.`, { type: 'info' });
      onChannelUnfollowed?.(channel._id);
      onClose();
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not unfollow this channel.'), {
        type: 'error',
      });
    } finally {
      setFollowBusy(false);
      setConfirmUnfollow(false);
    }
  };

  const handleSetAdminRole = async (targetUserId, makeAdmin) => {
    if (!targetUserId || busyAdminUserId) return;
    setBusyAdminUserId(targetUserId);
    try {
      const data = makeAdmin
        ? await apiFetch(`/api/channels/${channel._id}/admins`, {
            method: 'POST',
            body: { userId: targetUserId },
          })
        : await apiFetch(`/api/channels/${channel._id}/admins/${targetUserId}`, {
            method: 'DELETE',
          });
      if (data?.channel) onChannelUpdated?.(data.channel);
      await loadFollowers(1, false);
      onToast(makeAdmin ? 'Added as channel admin.' : 'Removed admin role.', {
        type: 'success',
      });
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not update admin role.'), {
        type: 'error',
      });
    } finally {
      setBusyAdminUserId('');
    }
  };

  const handleDeleteChannel = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/channels/${channel._id}`, { method: 'DELETE' });
      onToast('Channel deleted.', { type: 'info' });
      onChannelDeleted?.(channel._id);
      onClose();
    } catch (err) {
      onToast(getFriendlyErrorMessage(err, 'Could not delete channel.'), {
        type: 'error',
      });
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  return (
    <div
      className="profile-sheet-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !deleting) onClose();
      }}
    >
      <aside
        ref={sheetRef}
        className="profile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Channel information"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />
        <div className="profile-sheet-header">
          <button
            ref={closeBtnRef}
            type="button"
            className="settings-icon-btn"
            onClick={onClose}
            aria-label="Close channel info"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
          <h3 className="profile-sheet-title">Channel info</h3>
          {isAdmin ? (
            <button
              type="button"
              className="action-btn action-secondary"
              onClick={() => setEditing((prev) => !prev)}
            >
              {editing ? 'Done' : 'Edit'}
            </button>
          ) : (
            <div style={{ width: 40 }} aria-hidden="true" />
          )}
        </div>

        <div className="profile-sheet-body">
          {/* Hero */}
          <div className="channel-info-hero">
            <Avatar user={channelAsAvatarUser(channel)} size={72} />
            {isAdmin && (
              <div className="channel-photo-actions">
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/jpeg,image/jpg,image/png,image/webp"
                  hidden
                  onChange={handlePhotoUpload}
                  aria-label="Change channel photo"
                />
                <button
                  type="button"
                  className="action-btn action-secondary"
                  disabled={uploadingPhoto}
                  onClick={() => photoInputRef.current?.click()}
                >
                  {uploadingPhoto ? 'Uploading...' : 'Change photo'}
                </button>
                {channel.photo && (
                  <button
                    type="button"
                    className="action-btn action-muted"
                    disabled={uploadingPhoto}
                    onClick={handleRemovePhoto}
                  >
                    Remove
                  </button>
                )}
              </div>
            )}

            <h4 className="channel-info-name">{channel.name}</h4>
            <div className="channel-info-meta">
              @{channel.slug} &middot;{' '}
              {channel.visibility === 'private' ? 'Private channel' : 'Public channel'}{' '}
              &middot; {channel.followersCount || 0}{' '}
              {(channel.followersCount || 0) === 1 ? 'follower' : 'followers'}
            </div>
            <p className="channel-info-desc">
              {channel.description || 'No description added yet.'}
            </p>
          </div>

          {/* Edit Channel Form (Owner / Admin) */}
          {editing && isAdmin && (
            <form className="channel-edit-card" onSubmit={handleSaveInfo}>
              <div className="settings-field">
                <div className="group-field-head">
                  <label htmlFor="edit-ch-name" className="settings-label">
                    Channel name
                  </label>
                  <span className="settings-counter">
                    {nameInput.trim().length}/{MAX_CHANNEL_NAME}
                  </span>
                </div>
                <input
                  id="edit-ch-name"
                  type="text"
                  className="settings-input"
                  maxLength={MAX_CHANNEL_NAME}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  required
                />
              </div>

              <div className="settings-field">
                <div className="group-field-head">
                  <label htmlFor="edit-ch-desc" className="settings-label">
                    Description
                  </label>
                  <span className="settings-counter">
                    {descInput.length}/{MAX_CHANNEL_DESCRIPTION}
                  </span>
                </div>
                <textarea
                  id="edit-ch-desc"
                  rows={3}
                  className="settings-input settings-textarea"
                  maxLength={MAX_CHANNEL_DESCRIPTION}
                  value={descInput}
                  onChange={(e) => setDescInput(e.target.value)}
                />
              </div>

              <div className="settings-field">
                <label htmlFor="edit-ch-slug" className="settings-label">
                  Link handle
                </label>
                <input
                  id="edit-ch-slug"
                  type="text"
                  className="settings-input"
                  maxLength={40}
                  value={slugInput}
                  onChange={(e) =>
                    setSlugInput(
                      e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9-]/g, '-')
                        .replace(/-+/g, '-')
                    )
                  }
                />
              </div>

              <div className="settings-field">
                <span className="settings-label">Visibility</span>
                <div className="privacy-segmented">
                  <button
                    type="button"
                    className={`privacy-seg-btn ${visInput === 'public' ? 'active' : ''}`}
                    onClick={() => setVisInput('public')}
                  >
                    Public
                  </button>
                  <button
                    type="button"
                    className={`privacy-seg-btn ${visInput === 'private' ? 'active' : ''}`}
                    onClick={() => setVisInput('private')}
                  >
                    Private
                  </button>
                </div>
              </div>

              <div className="group-modal-footer-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={savingInfo}
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={savingInfo}>
                  {savingInfo ? 'Saving...' : 'Save changes'}
                </button>
              </div>
            </form>
          )}

          {/* Notifications & Share */}
          <div className="channel-info-section">
            {channel.isFollowing && (
              <button
                type="button"
                className="channel-info-row-btn"
                disabled={muting}
                onClick={handleToggleMute}
              >
                <span>Notifications</span>
                <span className="channel-info-row-value">
                  {muting ? '...' : channel.isMuted ? 'Muted' : 'On'}
                </span>
              </button>
            )}

            {shareUrl && (
              <div className="channel-share-box">
                <div className="channel-share-label">
                  {channel.visibility === 'private'
                    ? 'Private invite link'
                    : 'Share channel link'}
                </div>
                <div className="channel-share-url" title={shareUrl}>
                  {shareUrl}
                </div>
                <div className="channel-share-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleShareChannelLink}
                  >
                    Share link
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleCopyShareLink}
                  >
                    {copiedLink ? 'Copied!' : 'Copy link'}
                  </button>
                  {isAdmin &&
                    (!confirmResetInvite ? (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setConfirmResetInvite(true)}
                      >
                        Reset link
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={resettingInvite}
                        onClick={handleResetInvite}
                      >
                        {resettingInvite ? 'Resetting...' : 'Confirm reset'}
                      </button>
                    ))}
                </div>
              </div>
            )}
          </div>

          {/* Followers & Admin Management (Owner / Admins ONLY) */}
          {isAdmin && (
            <div className="channel-info-section">
              <div className="channel-followers-header">
                <strong>Followers ({followersTotal || channel.followersCount || 0})</strong>
                {isOwner && (
                  <button
                    type="button"
                    className="action-btn action-secondary"
                    onClick={() => setAddAdminOpen((prev) => !prev)}
                  >
                    {addAdminOpen ? 'Close' : '+ Add admin'}
                  </button>
                )}
              </div>

              {isOwner && addAdminOpen && (
                <div className="channel-add-admin-box">
                  <input
                    type="text"
                    className="status-picker-search"
                    placeholder="Search user to make admin..."
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    aria-label="Search user to add as channel admin"
                  />
                  <div className="channel-admin-search-list">
                    {searchingUsers ? (
                      <div className="status-picker-empty">Searching...</div>
                    ) : userSearchResults.length === 0 ? (
                      <div className="status-picker-empty">No matching users.</div>
                    ) : (
                      userSearchResults.map((u) => {
                        const alreadyAdmin =
                          u._id === channel.ownerId ||
                          (channel.admins || []).some((a) => a._id === u._id);
                        return (
                          <div key={u._id} className="channel-follower-row">
                            <Avatar user={u} size={34} />
                            <div className="status-picker-user">
                              <span className="status-picker-name">{u.name}</span>
                              {u.username && (
                                <span className="status-picker-handle">@{u.username}</span>
                              )}
                            </div>
                            <button
                              type="button"
                              className="action-btn action-primary"
                              disabled={alreadyAdmin || busyAdminUserId === u._id}
                              onClick={() => handleSetAdminRole(u._id, true)}
                            >
                              {alreadyAdmin
                                ? 'Admin'
                                : busyAdminUserId === u._id
                                ? '...'
                                : 'Add admin'}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {followersError && (
                <div className="status-error-card">
                  <span>{followersError}</span>
                  <button
                    type="button"
                    className="retry-inline-btn"
                    onClick={() => loadFollowers(1, false)}
                  >
                    Try again
                  </button>
                </div>
              )}

              {loadingFollowers && followers.length === 0 ? (
                <div className="status-picker-empty">Loading followers...</div>
              ) : (
                <div className="channel-followers-list">
                  {followers.map((row) => {
                    const fUser = row.user;
                    if (!fUser?._id) return null;
                    const busy = busyAdminUserId === fUser._id;
                    return (
                      <div key={fUser._id} className="channel-follower-row">
                        <Avatar user={fUser} size={36} />
                        <div className="status-picker-user" style={{ flex: 1 }}>
                          <span className="status-picker-name">{fUser.name}</span>
                          <span className="status-picker-handle">
                            {row.role === 'owner'
                              ? 'Owner'
                              : row.role === 'admin'
                              ? 'Admin'
                              : 'Follower'}
                          </span>
                        </div>
                        {isOwner && row.role !== 'owner' && (
                          <button
                            type="button"
                            className={`action-btn ${
                              row.role === 'admin' ? 'action-danger' : 'action-secondary'
                            }`}
                            disabled={busy}
                            onClick={() =>
                              handleSetAdminRole(fUser._id, row.role !== 'admin')
                            }
                          >
                            {busy
                              ? '...'
                              : row.role === 'admin'
                              ? 'Remove admin'
                              : 'Make admin'}
                          </button>
                        )}
                      </div>
                    );
                  })}

                  {hasMoreFollowers && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={loadingFollowers}
                      onClick={() => loadFollowers(followersPage + 1, true)}
                    >
                      {loadingFollowers ? 'Loading...' : 'Load more followers'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Follow / Unfollow / Delete */}
          <div className="channel-info-danger-zone">
            {!isOwner && (
              <>
                {!channel.isFollowing ? (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={followBusy}
                    onClick={handleFollow}
                  >
                    {followBusy ? 'Following...' : 'Follow channel'}
                  </button>
                ) : !confirmUnfollow ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setConfirmUnfollow(true)}
                  >
                    Unfollow channel
                  </button>
                ) : (
                  <div className="channel-confirm-row">
                    <span>Unfollow {channel.name}?</span>
                    <div className="channel-confirm-buttons">
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={followBusy}
                        onClick={() => setConfirmUnfollow(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={followBusy}
                        onClick={handleUnfollow}
                      >
                        {followBusy ? 'Leaving...' : 'Unfollow'}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {isOwner &&
              (!confirmDelete ? (
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete channel
                </button>
              ) : (
                <div className="channel-confirm-row danger-box">
                  <span>
                    Delete this channel permanently? All posts and uploaded files will be
                    deleted.
                  </span>
                  <div className="channel-confirm-buttons">
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={deleting}
                      onClick={handleDeleteChannel}
                    >
                      {deleting ? 'Deleting...' : 'Delete forever'}
                    </button>
                  </div>
                </div>
              ))}
          </div>
        </div>
      </aside>
    </div>
  );
};

export default ChannelInfoSheet;
