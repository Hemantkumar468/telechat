import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { trapTabKey } from '../utils/focusTrap';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  compressImageFile,
  downloadMediaFile,
  formatFileSize,
  getDocExtensionBadge,
  refreshMessageFileUrl,
} from '../utils/media';
import { copyTextWithFallback, shareOrCopyLink } from '../utils/shareLink';
import {
  ALLOWED_AVATAR_EXTENSIONS,
  ALLOWED_AVATAR_TYPES,
  MAX_AVATAR_BYTES,
} from '../utils/settingsCopy';
import Avatar from './Avatar';
import AudioMessagePlayer from './AudioMessagePlayer';

const MAX_GROUP_MEMBERS = 256;
const MAX_GROUP_NAME = 50;
const MAX_GROUP_DESC = 250;

const isValidGroupPhoto = (file) => {
  if (!file) return false;
  const typeOk = ALLOWED_AVATAR_TYPES.includes((file.type || '').toLowerCase());
  const lower = (file.name || '').toLowerCase();
  const extOk = ALLOWED_AVATAR_EXTENSIONS.some((ext) => lower.endsWith(ext));
  return typeOk || extOk;
};

const formatMuteLabel = (mute = {}) => {
  if (!mute?.isMuted) return 'Notifications are on';
  if (!mute.mutedUntil) return 'Muted always';
  const until = new Date(mute.mutedUntil);
  if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
    return 'Notifications are on';
  }
  return `Muted until ${until.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })}`;
};

const GroupInfoSheet = ({
  group,
  contacts = [],
  isOpen,
  onClose,
  onSelectMember,
  onGroupUpdated,
  onGroupLeft,
  onGroupDeleted,
  returnFocusRef,
}) => {
  const { user } = useAuth();
  const { showToast } = useToast();

  const [editingInfo, setEditingInfo] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [savingInfo, setSavingInfo] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [savingSettingKey, setSavingSettingKey] = useState('');

  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addSearch, setAddSearch] = useState('');
  const [selectedToAdd, setSelectedToAdd] = useState([]);
  const [addingMembers, setAddingMembers] = useState(false);

  const [busyMemberId, setBusyMemberId] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState('');

  const [inviteBusyAction, setInviteBusyAction] = useState(''); // '' | 'generate' | 'reset' | 'disable'
  const [confirmResetInvite, setConfirmResetInvite] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [busyJoinRequestId, setBusyJoinRequestId] = useState('');

  const [leaveStep, setLeaveStep] = useState('idle'); // idle | confirm | pickAdmin
  const [nextAdminId, setNextAdminId] = useState('');
  const [leaving, setLeaving] = useState(false);

  const [mutingBusy, setMutingBusy] = useState(false);
  const [groupMedia, setGroupMedia] = useState([]);
  const [loadingMedia, setLoadingMedia] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [mediaFilter, setMediaFilter] = useState('all'); // all | photos | files | voice
  const [failedMediaIds, setFailedMediaIds] = useState({});
  const [zoomMedia, setZoomMedia] = useState(null);

  const [deleteGroupConfirm, setDeleteGroupConfirm] = useState(false);
  const [deletingGroup, setDeletingGroup] = useState(false);

  const sheetRef = useRef(null);
  const closeBtnRef = useRef(null);
  const photoInputRef = useRef(null);
  const copiedTimerRef = useRef(null);
  const refreshedMediaIdsRef = useRef(new Set());

  const myId = user?._id || '';
  const members = group?.members || [];
  const settings = group?.settings || {};
  const joinRequests = group?.joinRequests || [];
  const inviteActive = Boolean(group?.inviteEnabled && group?.inviteCode);
  const inviteUrl =
    inviteActive && typeof window !== 'undefined'
      ? `${window.location.origin}/join/${group.inviteCode}`
      : inviteActive
      ? `/join/${group.inviteCode}`
      : '';

  const myEntry = members.find((m) => (m.user?._id || m.user) === myId);
  const isAdmin = myEntry?.role === 'admin';
  const adminCount = members.filter((m) => m.role === 'admin').length;
  const canEditInfo = isAdmin || !settings.onlyAdminsCanEditInfo;
  const isLastAdminWithOthers = isAdmin && adminCount <= 1 && members.length > 1;

  // Sync draft form whenever group changes or opens
  useEffect(() => {
    if (!isOpen || !group) {
      setEditingInfo(false);
      setAddPanelOpen(false);
      setAddSearch('');
      setSelectedToAdd([]);
      setConfirmRemoveId('');
      setConfirmResetInvite(false);
      setCopiedInvite(false);
      setLeaveStep('idle');
      setNextAdminId('');
      setDeleteGroupConfirm(false);
      setZoomMedia(null);
      setMediaFilter('all');
      return;
    }

    setNameInput(group.name || '');
    setDescInput(group.description || '');
  }, [isOpen, group?._id, group?.name, group?.description]);

  const loadGroupMedia = useCallback(async () => {
    if (!isOpen || !group?._id) return;
    setLoadingMedia(true);
    setMediaError('');
    try {
      const data = await apiFetch(`/api/groups/${group._id}/media`);
      setGroupMedia(data?.media || []);
      setFailedMediaIds({});
      refreshedMediaIdsRef.current = new Set();
    } catch (err) {
      setMediaError(getFriendlyErrorMessage(err, 'Could not load shared media.'));
    } finally {
      setLoadingMedia(false);
    }
  }, [isOpen, group?._id]);

  useEffect(() => {
    if (isOpen && group?._id) {
      loadGroupMedia();
    }
  }, [isOpen, group?._id, loadGroupMedia]);

  useEffect(() => {
    if (!isOpen) return undefined;
    requestAnimationFrame(() => closeBtnRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (zoomMedia) {
          setZoomMedia(null);
          return;
        }
        onClose();
        return;
      }
      trapTabKey(e, sheetRef.current);
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
    };
  }, [isOpen, onClose, returnFocusRef, zoomMedia]);

  const filteredMedia = useMemo(() => {
    if (mediaFilter === 'photos') {
      return groupMedia.filter((m) => m.type === 'image' || m.type === 'video');
    }
    if (mediaFilter === 'files') {
      return groupMedia.filter((m) => m.type === 'document');
    }
    if (mediaFilter === 'voice') {
      return groupMedia.filter((m) => m.type === 'audio');
    }
    return groupMedia;
  }, [groupMedia, mediaFilter]);

  const memberIdSet = useMemo(
    () => new Set(members.map((m) => (m.user?._id || m.user || '').toString())),
    [members]
  );

  const otherMembers = useMemo(
    () =>
      members
        .map((m) => ({ role: m.role, user: m.user }))
        .filter((m) => m.user?._id && m.user._id !== myId),
    [members, myId]
  );

  const addableContacts = useMemo(() => {
    const q = addSearch.trim().toLowerCase();
    return contacts.filter((c) => {
      if (!c?._id || memberIdSet.has(c._id)) return false;
      if (!q) return true;
      return (
        (c.name || '').toLowerCase().includes(q) ||
        (c.username || '').toLowerCase().includes(q)
      );
    });
  }, [contacts, memberIdSet, addSearch]);

  if (!isOpen || !group) return null;

  const handleSaveInfo = async (e) => {
    e.preventDefault();
    if (savingInfo) return;
    const trimmedName = nameInput.trim();
    if (!trimmedName) {
      showToast('Group name cannot be empty.', { type: 'error' });
      return;
    }

    setSavingInfo(true);
    try {
      const data = await apiFetch(`/api/groups/${group._id}`, {
        method: 'PATCH',
        body: {
          name: trimmedName,
          description: descInput.trim(),
        },
      });
      if (data?.group) onGroupUpdated?.(data.group);
      setEditingInfo(false);
      showToast('Group info saved.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not update group info.'), {
        type: 'error',
      });
    } finally {
      setSavingInfo(false);
    }
  };

  const handlePhotoPick = async (event) => {
    const rawFile = event.target.files?.[0];
    event.target.value = '';
    if (!rawFile) return;

    if (!isValidGroupPhoto(rawFile)) {
      showToast('Please pick a JPG, PNG, or WEBP photo.', { type: 'error' });
      return;
    }
    if (rawFile.size > 25 * 1024 * 1024) {
      showToast('Group photo must be 5 MB or less.', { type: 'error' });
      return;
    }

    setUploadingPhoto(true);
    try {
      const { file } = await compressImageFile(rawFile, 960, 0.84);
      if (file.size > MAX_AVATAR_BYTES) {
        showToast('Group photo must be 5 MB or less.', { type: 'error' });
        return;
      }
      const formData = new FormData();
      formData.append('photo', file);
      const data = await apiFetch(`/api/groups/${group._id}/photo`, {
        method: 'POST',
        body: formData,
      });
      if (data?.group) onGroupUpdated?.(data.group);
      showToast('Group photo updated.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not upload group photo.'), {
        type: 'error',
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleRemovePhoto = async () => {
    setUploadingPhoto(true);
    try {
      const data = await apiFetch(`/api/groups/${group._id}/photo`, {
        method: 'DELETE',
      });
      if (data?.group) onGroupUpdated?.(data.group);
      showToast('Group photo removed.', { type: 'info' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not remove photo.'), {
        type: 'error',
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleToggleSetting = async (key) => {
    if (!isAdmin || savingSettingKey) return;
    const nextVal = !settings[key];
    setSavingSettingKey(key);
    try {
      const data = await apiFetch(`/api/groups/${group._id}/settings`, {
        method: 'PATCH',
        body: { [key]: nextVal },
      });
      if (data?.group) onGroupUpdated?.(data.group);
      showToast('Group setting updated.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not update setting.'), {
        type: 'error',
      });
    } finally {
      setSavingSettingKey('');
    }
  };

  const handleGenerateInvite = async () => {
    if (!isAdmin || inviteBusyAction) return;
    setInviteBusyAction('generate');
    try {
      const data = await apiFetch(`/api/groups/${group._id}/invite`, { method: 'POST' });
      if (data?.group) onGroupUpdated?.(data.group);
      showToast('Invite link created.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not create invite link.'), {
        type: 'error',
      });
    } finally {
      setInviteBusyAction('');
    }
  };

  const handleCopyInvite = async () => {
    if (!inviteUrl) return;
    const res = await copyTextWithFallback(inviteUrl);
    if (res.ok) {
      setCopiedInvite(true);
      showToast('Link copied.', { type: 'success' });
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedInvite(false), 2000);
    } else {
      showToast('Could not copy automatically. Select and copy the link manually.', {
        type: 'error',
      });
    }
  };

  const handleShareInvite = async () => {
    if (!inviteUrl) return;
    await shareOrCopyLink({
      url: inviteUrl,
      title: group?.name ? `Join ${group.name} on TeleChat` : 'Join group on TeleChat',
      text: group?.name ? `Join "${group.name}" on TeleChat:` : 'Join our group on TeleChat:',
      onToast: (msg, opts) => showToast(msg, opts),
      copiedMessage: 'Link copied.',
    });
  };

  const handleResetInvite = async () => {
    if (!isAdmin || inviteBusyAction) return;
    setInviteBusyAction('reset');
    try {
      const data = await apiFetch(`/api/groups/${group._id}/invite/reset`, { method: 'POST' });
      if (data?.group) onGroupUpdated?.(data.group);
      setConfirmResetInvite(false);
      setCopiedInvite(false);
      showToast('Invite link reset. Old links no longer work.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not reset invite link.'), {
        type: 'error',
      });
    } finally {
      setInviteBusyAction('');
    }
  };

  const handleDisableInvite = async () => {
    if (!isAdmin || inviteBusyAction) return;
    setInviteBusyAction('disable');
    try {
      const data = await apiFetch(`/api/groups/${group._id}/invite`, { method: 'DELETE' });
      if (data?.group) onGroupUpdated?.(data.group);
      setConfirmResetInvite(false);
      setCopiedInvite(false);
      showToast('Invite link turned off.', { type: 'info' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not disable invite link.'), {
        type: 'error',
      });
    } finally {
      setInviteBusyAction('');
    }
  };

  const handleResolveJoinRequest = async (targetUserId, action) => {
    if (!isAdmin || busyJoinRequestId) return;
    setBusyJoinRequestId(targetUserId);
    try {
      const data = await apiFetch(
        `/api/groups/${group._id}/join-requests/${targetUserId}/${action}`,
        { method: 'POST' }
      );
      if (data?.group) onGroupUpdated?.(data.group);
      showToast(action === 'approve' ? 'Member approved.' : 'Request declined.', {
        type: action === 'approve' ? 'success' : 'info',
      });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not update join request.'), {
        type: 'error',
      });
    } finally {
      setBusyJoinRequestId('');
    }
  };

  const handleAddMembers = async () => {
    if (addingMembers || selectedToAdd.length === 0) return;
    setAddingMembers(true);
    try {
      const data = await apiFetch(`/api/groups/${group._id}/members`, {
        method: 'POST',
        body: { memberIds: selectedToAdd },
      });
      if (data?.group) onGroupUpdated?.(data.group);
      setSelectedToAdd([]);
      setAddSearch('');
      setAddPanelOpen(false);
      showToast('Members added.', { type: 'success' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not add members.'), {
        type: 'error',
      });
    } finally {
      setAddingMembers(false);
    }
  };

  const handleToggleAdminRole = async (memberId, currentRole) => {
    if (!isAdmin || busyMemberId) return;
    setBusyMemberId(memberId);
    try {
      const nextRole = currentRole === 'admin' ? 'member' : 'admin';
      const data = await apiFetch(`/api/groups/${group._id}/admins/${memberId}`, {
        method: 'PATCH',
        body: { role: nextRole },
      });
      if (data?.group) onGroupUpdated?.(data.group);
      showToast(
        nextRole === 'admin' ? 'Promoted to admin.' : 'Removed admin role.',
        { type: 'success' }
      );
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not change member role.'), {
        type: 'error',
      });
    } finally {
      setBusyMemberId('');
    }
  };

  const handleRemoveMember = async (memberId) => {
    if (!isAdmin || busyMemberId) return;
    setBusyMemberId(memberId);
    try {
      const data = await apiFetch(`/api/groups/${group._id}/members/${memberId}`, {
        method: 'DELETE',
      });
      if (data?.group) onGroupUpdated?.(data.group);
      setConfirmRemoveId('');
      showToast('Member removed.', { type: 'info' });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not remove this member.'), {
        type: 'error',
      });
    } finally {
      setBusyMemberId('');
    }
  };

  const handleLeaveStart = () => {
    if (isLastAdminWithOthers) {
      setNextAdminId(otherMembers[0]?.user?._id || '');
      setLeaveStep('pickAdmin');
    } else {
      setLeaveStep('confirm');
    }
  };

  const handleConfirmLeave = async () => {
    if (leaving) return;
    setLeaving(true);
    try {
      await apiFetch(`/api/groups/${group._id}/leave`, {
        method: 'POST',
        body: isLastAdminWithOthers && nextAdminId ? { newAdminId: nextAdminId } : {},
      });
      showToast('You left the group.', { type: 'info' });
      onClose();
      onGroupLeft?.(group._id);
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not leave the group.'), {
        type: 'error',
      });
    } finally {
      setLeaving(false);
    }
  };

  const handleMuteDuration = async (duration) => {
    if (mutingBusy) return;
    setMutingBusy(true);
    try {
      const data = await apiFetch(`/api/groups/${group._id}/mute`, {
        method: 'PATCH',
        body: { duration },
      });
      if (data?.mute) {
        onGroupUpdated?.({ ...group, mute: data.mute });
      }
      showToast(
        duration === 'off' ? 'Group notifications unmuted.' : 'Group notifications muted.',
        { type: 'info' }
      );
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not update mute preference.'), {
        type: 'error',
      });
    } finally {
      setMutingBusy(false);
    }
  };

  const handleDeleteGroupPermanently = async () => {
    if (!isAdmin || deletingGroup) return;
    setDeletingGroup(true);
    try {
      await apiFetch(`/api/groups/${group._id}`, { method: 'DELETE' });
      showToast('Group deleted permanently.', { type: 'info' });
      onClose();
      if (onGroupDeleted) {
        onGroupDeleted(group._id);
      } else {
        onGroupLeft?.(group._id);
      }
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, 'Could not delete this group.'), {
        type: 'error',
      });
    } finally {
      setDeletingGroup(false);
    }
  };

  const handleRefreshMediaUrl = async (messageId) => {
    if (!messageId || refreshedMediaIdsRef.current.has(messageId)) {
      setFailedMediaIds((prev) => ({ ...prev, [messageId]: true }));
      return '';
    }
    refreshedMediaIdsRef.current.add(messageId);
    try {
      const refreshed = await refreshMessageFileUrl(messageId);
      if (refreshed?.unavailable || !refreshed?.url) {
        setFailedMediaIds((prev) => ({ ...prev, [messageId]: true }));
        return '';
      }
      setGroupMedia((prev) =>
        prev.map((m) =>
          m._id === messageId
            ? { ...m, file: { ...m.file, url: refreshed.url, expiresAt: refreshed.expiresAt, unavailable: false } }
            : m
        )
      );
      return refreshed.url;
    } catch {
      setFailedMediaIds((prev) => ({ ...prev, [messageId]: true }));
      return '';
    }
  };

  const handleOpenMediaZoom = async (item) => {
    if (!item?.file?.url) return;
    let url = item.file.url;
    if (item.file.expiresAt && Date.now() >= item.file.expiresAt - 30000) {
      const fresh = await handleRefreshMediaUrl(item._id);
      if (fresh) url = fresh;
    }
    setZoomMedia({
      type: item.type === 'video' ? 'video' : 'image',
      url,
      name: item.file.name || group.name,
    });
  };

  return (
    <>
      <div className="profile-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        ref={sheetRef}
        className="profile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Group info"
      >
        <div className="profile-sheet-handle" aria-hidden="true" />
        <div className="profile-sheet-header">
          <button
            type="button"
            className="settings-icon-btn profile-sheet-back-btn"
            onClick={onClose}
            aria-label="Back to chat"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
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
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="profile-sheet-body">
          {/* Group Hero & Photo Upload */}
          <div className="profile-sheet-hero">
            {group.avatar ? (
              <button
                type="button"
                className="profile-avatar-zoom-btn"
                onClick={() =>
                  setZoomMedia({ type: 'image', url: group.avatar, name: group.name })
                }
                aria-label="Zoom group photo"
              >
                <Avatar user={group} size={88} />
              </button>
            ) : (
              <Avatar user={group} size={88} />
            )}

            {canEditInfo && (
              <div className="group-hero-photo-btns">
                <button
                  type="button"
                  className="action-btn action-secondary"
                  disabled={uploadingPhoto}
                  onClick={() => photoInputRef.current?.click()}
                >
                  {uploadingPhoto ? 'Uploading...' : group.avatar ? 'Change photo' : 'Add photo'}
                </button>
                {group.avatar && (
                  <button
                    type="button"
                    className="action-btn action-muted"
                    disabled={uploadingPhoto}
                    onClick={handleRemovePhoto}
                  >
                    Remove
                  </button>
                )}
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  hidden
                  onChange={handlePhotoPick}
                />
              </div>
            )}

            {!editingInfo ? (
              <>
                <h3 className="profile-sheet-name">{group.name}</h3>
                <div className="profile-sheet-status">
                  Group · {members.length} / {MAX_GROUP_MEMBERS} members
                </div>
                {canEditInfo ? (
                  <button
                    type="button"
                    className="action-btn action-secondary"
                    onClick={() => setEditingInfo(true)}
                  >
                    Edit name & description
                  </button>
                ) : (
                  <div className="group-lock-note">
                    Only admins can edit group info
                  </div>
                )}
              </>
            ) : (
              <form className="group-edit-form" onSubmit={handleSaveInfo}>
                <div className="settings-field">
                  <div className="group-field-head">
                    <label htmlFor="edit-group-name" className="settings-label">
                      Group name
                    </label>
                    <span className="settings-counter">
                      {nameInput.length}/{MAX_GROUP_NAME}
                    </span>
                  </div>
                  <input
                    id="edit-group-name"
                    type="text"
                    className="settings-input"
                    maxLength={MAX_GROUP_NAME}
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    required
                  />
                </div>

                <div className="settings-field">
                  <div className="group-field-head">
                    <label htmlFor="edit-group-desc" className="settings-label">
                      Description
                    </label>
                    <span className="settings-counter">
                      {descInput.length}/{MAX_GROUP_DESC}
                    </span>
                  </div>
                  <textarea
                    id="edit-group-desc"
                    className="settings-textarea"
                    rows={3}
                    maxLength={MAX_GROUP_DESC}
                    value={descInput}
                    onChange={(e) => setDescInput(e.target.value)}
                  />
                </div>

                <div className="group-edit-actions">
                  <button
                    type="button"
                    className="action-btn action-muted"
                    disabled={savingInfo}
                    onClick={() => {
                      setNameInput(group.name || '');
                      setDescInput(group.description || '');
                      setEditingInfo(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="action-btn action-primary"
                    disabled={savingInfo || !nameInput.trim()}
                  >
                    {savingInfo ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Description block */}
          {!editingInfo && (
            <div className="profile-info-card">
              <div className="profile-info-row">
                <span className="profile-info-label">Description</span>
                <span className="profile-info-value">
                  {group.description || 'No description added.'}
                </span>
              </div>
            </div>
          )}

          {/* Mute Notifications Section */}
          <div className="group-settings-card">
            <div className="group-members-head">
              <h4 className="profile-media-heading">Mute notifications</h4>
              <span className="group-mute-status-pill">
                {formatMuteLabel(group.mute)}
              </span>
            </div>
            <div className="group-mute-pills">
              <button
                type="button"
                className="action-btn action-secondary"
                disabled={mutingBusy}
                onClick={() => handleMuteDuration('8h')}
              >
                8 hours
              </button>
              <button
                type="button"
                className="action-btn action-secondary"
                disabled={mutingBusy}
                onClick={() => handleMuteDuration('1w')}
              >
                1 week
              </button>
              <button
                type="button"
                className="action-btn action-secondary"
                disabled={mutingBusy}
                onClick={() => handleMuteDuration('always')}
              >
                Always
              </button>
              {group.mute?.isMuted && (
                <button
                  type="button"
                  className="action-btn action-primary"
                  disabled={mutingBusy}
                  onClick={() => handleMuteDuration('off')}
                >
                  Unmute
                </button>
              )}
            </div>
          </div>

          {/* Shared Media, Files, and Voice Grid */}
          <div className="profile-media-section">
            <div className="profile-media-header">
              <h4 className="profile-media-heading">Shared media</h4>
              <div className="profile-media-tabs" role="tablist" aria-label="Shared group media filters">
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
                    className={`profile-media-tab ${mediaFilter === tab.key ? 'active' : ''}`}
                    onClick={() => setMediaFilter(tab.key)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {loadingMedia ? (
              <div className="profile-media-empty">Loading shared media...</div>
            ) : mediaError ? (
              <div className="profile-media-empty">
                {mediaError}{' '}
                <button type="button" className="group-inline-cancel" onClick={loadGroupMedia}>
                  Retry
                </button>
              </div>
            ) : filteredMedia.length === 0 ? (
              <div className="profile-media-empty">No shared items in this category yet.</div>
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
                    item.file?.unavailable || failedMediaIds[item._id] || !item.file?.url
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
                        {getDocExtensionBadge(item.file?.name, item.file?.mimeType)}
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

          {/* Group Settings (Admin toggles; Member read-only notice) */}
          <div className="group-settings-card">
            <h4 className="profile-media-heading">Group permissions</h4>

            <div className="group-toggle-row">
              <div className="group-toggle-copy">
                <div className="group-toggle-title">Only admins can send messages</div>
                <div className="group-toggle-sub">
                  {settings.onlyAdminsCanMessage ? 'Admins only' : 'All members'}
                </div>
              </div>
              {isAdmin && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.onlyAdminsCanMessage)}
                  aria-label="Only admins can send messages"
                  disabled={savingSettingKey === 'onlyAdminsCanMessage'}
                  className={`group-switch ${settings.onlyAdminsCanMessage ? 'on' : ''}`}
                  onClick={() => handleToggleSetting('onlyAdminsCanMessage')}
                >
                  <span className="group-switch-knob" />
                </button>
              )}
            </div>

            <div className="group-toggle-row">
              <div className="group-toggle-copy">
                <div className="group-toggle-title">Only admins can edit group info</div>
                <div className="group-toggle-sub">
                  {settings.onlyAdminsCanEditInfo ? 'Admins only' : 'All members'}
                </div>
              </div>
              {isAdmin && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.onlyAdminsCanEditInfo)}
                  aria-label="Only admins can edit group info"
                  disabled={savingSettingKey === 'onlyAdminsCanEditInfo'}
                  className={`group-switch ${settings.onlyAdminsCanEditInfo ? 'on' : ''}`}
                  onClick={() => handleToggleSetting('onlyAdminsCanEditInfo')}
                >
                  <span className="group-switch-knob" />
                </button>
              )}
            </div>

            <div className="group-toggle-row">
              <div className="group-toggle-copy">
                <div className="group-toggle-title">Only admins can pin messages</div>
                <div className="group-toggle-sub">
                  {settings.onlyAdminsCanPin ? 'Admins only' : 'All members'}
                </div>
              </div>
              {isAdmin && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.onlyAdminsCanPin)}
                  aria-label="Only admins can pin messages"
                  disabled={savingSettingKey === 'onlyAdminsCanPin'}
                  className={`group-switch ${settings.onlyAdminsCanPin ? 'on' : ''}`}
                  onClick={() => handleToggleSetting('onlyAdminsCanPin')}
                >
                  <span className="group-switch-knob" />
                </button>
              )}
            </div>

            <div className="group-toggle-row">
              <div className="group-toggle-copy">
                <div className="group-toggle-title">Admin approval required</div>
                <div className="group-toggle-sub">
                  {settings.requireAdminApproval
                    ? 'Admins approve people joining via invite link'
                    : 'Anyone with the invite link joins right away'}
                </div>
              </div>
              {isAdmin && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.requireAdminApproval)}
                  aria-label="Admin approval required"
                  disabled={savingSettingKey === 'requireAdminApproval'}
                  className={`group-switch ${settings.requireAdminApproval ? 'on' : ''}`}
                  onClick={() => handleToggleSetting('requireAdminApproval')}
                >
                  <span className="group-switch-knob" />
                </button>
              )}
            </div>
          </div>

          {/* Invite Link Management (Admin only) */}
          {isAdmin && (
            <div className="group-invite-card">
              <div className="group-invite-head">
                <h4 className="profile-media-heading">Invite via link</h4>
                <span className={`group-invite-status ${inviteActive ? 'active' : ''}`}>
                  {inviteActive ? 'Active' : 'Off'}
                </span>
              </div>

              {!inviteActive ? (
                <>
                  <p className="group-invite-hint">
                    Create a private invite link so people you share it with can preview and join this group.
                  </p>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={Boolean(inviteBusyAction)}
                    onClick={handleGenerateInvite}
                  >
                    {inviteBusyAction === 'generate' ? 'Creating link...' : 'Generate invite link'}
                  </button>
                </>
              ) : (
                <>
                  <div className="group-invite-url-box" title={inviteUrl}>
                    {inviteUrl}
                  </div>
                  <div className="group-invite-actions">
                    <button
                      type="button"
                      className="action-btn action-primary"
                      disabled={Boolean(inviteBusyAction)}
                      onClick={handleShareInvite}
                    >
                      Share link
                    </button>

                    <button
                      type="button"
                      className="action-btn action-secondary"
                      disabled={Boolean(inviteBusyAction)}
                      onClick={handleCopyInvite}
                    >
                      {copiedInvite ? 'Copied!' : 'Copy link'}
                    </button>

                    {!confirmResetInvite ? (
                      <button
                        type="button"
                        className="action-btn action-secondary"
                        disabled={Boolean(inviteBusyAction)}
                        onClick={() => setConfirmResetInvite(true)}
                      >
                        Reset link
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="action-btn action-danger"
                        disabled={Boolean(inviteBusyAction)}
                        onClick={handleResetInvite}
                      >
                        {inviteBusyAction === 'reset' ? 'Resetting...' : 'Confirm reset'}
                      </button>
                    )}

                    <button
                      type="button"
                      className="action-btn action-muted"
                      disabled={Boolean(inviteBusyAction)}
                      onClick={handleDisableInvite}
                    >
                      {inviteBusyAction === 'disable' ? 'Turning off...' : 'Disable'}
                    </button>
                  </div>
                  {confirmResetInvite && (
                    <div className="group-invite-reset-note">
                      Resetting makes old invite links stop working immediately.{' '}
                      <button
                        type="button"
                        className="group-inline-cancel"
                        onClick={() => setConfirmResetInvite(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Pending Join Requests (Admin only) */}
          {isAdmin && (joinRequests.length > 0 || settings.requireAdminApproval) && (
            <div className="group-settings-card">
              <div className="group-members-head">
                <h4 className="profile-media-heading">
                  Join requests ({joinRequests.length})
                </h4>
              </div>

              {joinRequests.length === 0 ? (
                <div className="group-invite-hint">No pending join requests right now.</div>
              ) : (
                <div className="group-member-list">
                  {joinRequests.map((entry) => {
                    const reqUser = entry.user;
                    if (!reqUser?._id) return null;
                    const busy = busyJoinRequestId === reqUser._id;
                    return (
                      <div key={reqUser._id} className="group-member-manage-row">
                        <button
                          type="button"
                          className="group-member-row"
                          onClick={() => onSelectMember?.(reqUser._id)}
                        >
                          <Avatar user={reqUser} size={38} />
                          <div className="group-member-meta">
                            <div className="group-member-name">{reqUser.name}</div>
                            {reqUser.username && (
                              <div className="group-member-username">@{reqUser.username}</div>
                            )}
                          </div>
                        </button>
                        <div className="group-member-actions">
                          <button
                            type="button"
                            className="action-btn action-accept"
                            disabled={busy}
                            onClick={() => handleResolveJoinRequest(reqUser._id, 'approve')}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="action-btn action-danger"
                            disabled={busy}
                            onClick={() => handleResolveJoinRequest(reqUser._id, 'reject')}
                          >
                            Decline
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Members Section + Admin Add/Promote/Remove */}
          <div className="profile-media-section">
            <div className="group-members-head">
              <h4 className="profile-media-heading">
                Members ({members.length})
              </h4>
              {isAdmin && members.length < MAX_GROUP_MEMBERS && (
                <button
                  type="button"
                  className="action-btn action-primary"
                  onClick={() => setAddPanelOpen((prev) => !prev)}
                >
                  {addPanelOpen ? 'Close' : '+ Add members'}
                </button>
              )}
            </div>

            {addPanelOpen && isAdmin && (
              <div className="group-add-panel">
                <input
                  type="text"
                  className="search-input"
                  placeholder="Search accepted contacts..."
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                />

                <div className="group-add-list">
                  {addableContacts.length === 0 ? (
                    <div className="requests-empty">
                      No available accepted contacts to add.
                    </div>
                  ) : (
                    addableContacts.map((c) => {
                      const checked = selectedToAdd.includes(c._id);
                      return (
                        <label key={c._id} className="group-pick-row compact">
                          <input
                            type="checkbox"
                            className="group-pick-checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedToAdd((prev) =>
                                prev.includes(c._id)
                                  ? prev.filter((id) => id !== c._id)
                                  : [...prev, c._id]
                              )
                            }
                          />
                          <Avatar user={c} size={34} />
                          <span className="group-member-name">{c.name}</span>
                        </label>
                      );
                    })
                  )}
                </div>

                {selectedToAdd.length > 0 && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={addingMembers}
                    onClick={handleAddMembers}
                  >
                    {addingMembers
                      ? 'Adding...'
                      : `Add ${selectedToAdd.length} member${selectedToAdd.length === 1 ? '' : 's'}`}
                  </button>
                )}
              </div>
            )}

            <div className="group-member-list">
              {members.map((entry) => {
                const memberUser = entry.user || entry;
                if (!memberUser?._id) return null;
                const memberId = memberUser._id;
                const isSelf = memberId === myId;
                const isMemberAdmin = entry.role === 'admin';
                const isBusy = busyMemberId === memberId;

                return (
                  <div key={memberId} className="group-member-manage-row">
                    <button
                      type="button"
                      className="group-member-row"
                      onClick={() => onSelectMember?.(memberId)}
                    >
                      <Avatar user={memberUser} size={40} />
                      <div className="group-member-meta">
                        <div className="group-member-name">
                          {memberUser.name}
                          {isSelf && <span className="group-you-tag"> (You)</span>}
                        </div>
                        {memberUser.username && (
                          <div className="group-member-username">
                            @{memberUser.username}
                          </div>
                        )}
                      </div>
                      {isMemberAdmin && (
                        <span className="group-role-badge">admin</span>
                      )}
                    </button>

                    {isAdmin && !isSelf && (
                      <div className="group-member-actions">
                        <button
                          type="button"
                          className="action-btn action-secondary"
                          disabled={isBusy}
                          onClick={() => handleToggleAdminRole(memberId, entry.role)}
                        >
                          {isMemberAdmin ? 'Demote' : 'Make admin'}
                        </button>

                        {confirmRemoveId === memberId ? (
                          <button
                            type="button"
                            className="action-btn action-danger"
                            disabled={isBusy}
                            onClick={() => handleRemoveMember(memberId)}
                          >
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="action-btn action-muted"
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveId(memberId)}
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Leave Group Section */}
          <div className="group-leave-section">
            {leaveStep === 'idle' && (
              <button
                type="button"
                className="btn-danger"
                onClick={handleLeaveStart}
              >
                Exit group
              </button>
            )}

            {leaveStep === 'confirm' && (
              <div className="group-leave-confirm">
                <p className="group-leave-warning">
                  {members.length === 1
                    ? 'You are the last member. Leaving will delete this group.'
                    : 'Leave this group? You will stop seeing new messages.'}
                </p>
                <div className="group-edit-actions">
                  <button
                    type="button"
                    className="action-btn action-muted"
                    disabled={leaving}
                    onClick={() => setLeaveStep('idle')}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="action-btn action-danger"
                    disabled={leaving}
                    onClick={handleConfirmLeave}
                  >
                    {leaving ? 'Leaving...' : 'Exit group'}
                  </button>
                </div>
              </div>
            )}

            {leaveStep === 'pickAdmin' && (
              <div className="group-leave-confirm">
                <p className="group-leave-warning">
                  You are the only admin. Choose who becomes the new admin before you leave:
                </p>
                <select
                  className="settings-input"
                  value={nextAdminId}
                  onChange={(e) => setNextAdminId(e.target.value)}
                  aria-label="Choose new group admin"
                >
                  {otherMembers.map((m) => (
                    <option key={m.user._id} value={m.user._id}>
                      {m.user.name}
                    </option>
                  ))}
                </select>
                <div className="group-edit-actions">
                  <button
                    type="button"
                    className="action-btn action-muted"
                    disabled={leaving}
                    onClick={() => setLeaveStep('idle')}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="action-btn action-danger"
                    disabled={leaving || !nextAdminId}
                    onClick={handleConfirmLeave}
                  >
                    {leaving ? 'Leaving...' : 'Make admin & exit'}
                  </button>
                </div>
              </div>
            )}

            {/* Admin-only Permanent Delete Group */}
            {isAdmin && (
              <>
                {!deleteGroupConfirm ? (
                  <button
                    type="button"
                    className="btn-danger group-delete-btn"
                    onClick={() => setDeleteGroupConfirm(true)}
                  >
                    Delete group permanently
                  </button>
                ) : (
                  <div className="group-leave-confirm">
                    <p className="group-leave-warning">
                      Delete &ldquo;{group.name}&rdquo; permanently for everyone? All messages, pins, and shared files will be erased forever.
                    </p>
                    <div className="group-edit-actions">
                      <button
                        type="button"
                        className="action-btn action-muted"
                        disabled={deletingGroup}
                        onClick={() => setDeleteGroupConfirm(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="action-btn action-danger"
                        disabled={deletingGroup}
                        onClick={handleDeleteGroupPermanently}
                      >
                        {deletingGroup ? 'Deleting...' : 'Delete forever'}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </aside>

      {/* Tap-to-zoom Media & Group Photo Lightbox */}
      {zoomMedia && (
        <div
          className="lightbox-overlay profile-zoom-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={zoomMedia.name || 'Media preview'}
          onClick={() => setZoomMedia(null)}
        >
          <button
            type="button"
            className="lightbox-close"
            onClick={() => setZoomMedia(null)}
            aria-label="Close media preview"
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
              alt={zoomMedia.name || 'Group preview'}
              className="lightbox-img"
              onClick={(e) => e.stopPropagation()}
            />
          )}
        </div>
      )}
    </>
  );
};

export default GroupInfoSheet;
