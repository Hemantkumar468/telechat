import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { compressImageFile } from '../utils/media';
import {
  ALLOWED_AVATAR_EXTENSIONS,
  ALLOWED_AVATAR_TYPES,
  MAX_AVATAR_BYTES,
  SETTINGS_COPY,
} from '../utils/settingsCopy';
import { trapTabKey } from '../utils/focusTrap';
import Avatar from './Avatar';
import EditProfileView from './settings/EditProfileView';
import ViewProfileView from './settings/ViewProfileView';
import PrivacySettingsView from './settings/PrivacySettingsView';
import BlockedUsersView from './settings/BlockedUsersView';
import LogoutConfirmDialog from './settings/LogoutConfirmDialog';

const SettingsPanel = ({
  isOpen,
  onClose,
  returnFocusRef,
  contacts = [],
  initialSubView = 'main',
}) => {
  const { user, logout, updateUser } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  const [subView, setSubView] = useState('main'); // main | edit | view | blocked
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  // Avatar file selection & preview state
  const [avatarPreview, setAvatarPreview] = useState(null); // { file, url }
  const [uploadingAvatar, setUploadingAvatar] = useState(false);

  const panelRef = useRef(null);
  const backBtnRef = useRef(null);
  const fileInputRef = useRef(null);
  const logoutRowRef = useRef(null);
  const wasOpenRef = useRef(false);

  const clearAvatarPreview = useCallback(() => {
    setAvatarPreview((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return null;
    });
  }, []);

  // Reset sub-screen and focus into the panel when opened; restore focus on close
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setSubView(initialSubView || 'main');
      setShowLogoutConfirm(false);
      clearAvatarPreview();
      requestAnimationFrame(() => {
        backBtnRef.current?.focus();
      });
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      clearAvatarPreview();
      requestAnimationFrame(() => {
        returnFocusRef?.current?.focus();
      });
    }
  }, [isOpen, initialSubView, clearAvatarPreview, returnFocusRef]);

  // Revoke object URL if unmounted mid-preview
  useEffect(() => {
    return () => {
      if (avatarPreview?.url) {
        URL.revokeObjectURL(avatarPreview.url);
      }
    };
  }, [avatarPreview]);

  // Move focus cleanly when switching between sub-screens
  useEffect(() => {
    if (!isOpen || showLogoutConfirm) return;
    if (subView !== 'edit') {
      backBtnRef.current?.focus();
    }
  }, [isOpen, subView, showLogoutConfirm]);

  // Esc closes Settings; Tab trapping keeps focus inside Settings when dialog is not open
  useEffect(() => {
    if (!isOpen || showLogoutConfirm) return undefined;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }

      // Trap focus when on phone (< 768px) or when user tabs within the panel
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        trapTabKey(event, panelRef.current);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, showLogoutConfirm, onClose]);

  if (!isOpen) return null;

  const headerTitle =
    subView === 'edit'
      ? SETTINGS_COPY.editProfile.title
      : subView === 'view'
      ? SETTINGS_COPY.viewProfile.title
      : subView === 'privacy'
      ? SETTINGS_COPY.privacy.title
      : subView === 'blocked'
      ? SETTINGS_COPY.blockedUsers.title
      : SETTINGS_COPY.title;

  const handleBackClick = () => {
    if (subView !== 'main') {
      setSubView('main');
      return;
    }
    onClose();
  };

  const handleAvatarFilePicked = async (event) => {
    const rawFile = event.target.files?.[0];
    event.target.value = '';
    if (!rawFile) return;

    const lowerName = (rawFile.name || '').toLowerCase();
    const validExt = ALLOWED_AVATAR_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
    const mime = (rawFile.type || '').toLowerCase();
    const validMime = mime ? ALLOWED_AVATAR_TYPES.includes(mime) : validExt;

    if (!validExt || !validMime) {
      showToast(SETTINGS_COPY.avatar.invalidType, { type: 'error' });
      return;
    }

    if (rawFile.size > 25 * 1024 * 1024) {
      showToast(SETTINGS_COPY.avatar.tooLarge, { type: 'error' });
      return;
    }

    const { file } = await compressImageFile(rawFile, 800, 0.84);
    if (file.size > MAX_AVATAR_BYTES) {
      showToast(SETTINGS_COPY.avatar.tooLarge, { type: 'error' });
      return;
    }

    clearAvatarPreview();
    setAvatarPreview({
      file,
      url: URL.createObjectURL(file),
    });
  };

  const handleSaveAvatar = async () => {
    if (!avatarPreview?.file || uploadingAvatar) return;

    setUploadingAvatar(true);

    try {
      const formData = new FormData();
      formData.append('avatar', avatarPreview.file);

      const data = await apiFetch('/api/profile/avatar', {
        method: 'POST',
        body: formData,
        timeout: 60000,
      });

      if (data.user) {
        updateUser(data.user);
      } else if (data.avatar && user) {
        updateUser({ ...user, avatar: data.avatar });
      }

      clearAvatarPreview();
      showToast(SETTINGS_COPY.avatar.successToast, { type: 'success' });
    } catch (error) {
      const friendly = getFriendlyErrorMessage(
        error,
        SETTINGS_COPY.avatar.uploadFailed
      );
      showToast(friendly, { type: 'error' });
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleLogoutCancel = () => {
    setShowLogoutConfirm(false);
    requestAnimationFrame(() => {
      logoutRowRef.current?.focus();
    });
  };

  const handleLogoutConfirm = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await logout();
      setShowLogoutConfirm(false);
      onClose();
      navigate('/login', { replace: true });
    } catch (error) {
      showToast(
        getFriendlyErrorMessage(error, SETTINGS_COPY.logoutDialog.failedToast),
        { type: 'error' }
      );
      setIsLoggingOut(false);
    }
  };

  return (
    <section
      ref={panelRef}
      className="settings-panel"
      role="dialog"
      aria-modal="true"
      aria-label={headerTitle}
    >
      {/* Top Bar */}
      <header className="settings-header">
        <button
          ref={backBtnRef}
          type="button"
          className="settings-icon-btn"
          onClick={handleBackClick}
          aria-label={
            subView === 'main' ? SETTINGS_COPY.closeLabel : SETTINGS_COPY.backLabel
          }
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>

        <h2 className="settings-header-title">{headerTitle}</h2>

        <button
          type="button"
          className="settings-icon-btn"
          onClick={onClose}
          aria-label={SETTINGS_COPY.closeLabel}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </header>

      {/* Scrollable Body */}
      <div className="settings-body">
        {subView === 'main' && (
          <>
            {/* Profile Card + Avatar Picker */}
            <div className="settings-profile-card">
              <div className="settings-avatar-wrap">
                <Avatar user={user} size={76} />

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleAvatarFilePicked}
                  hidden
                />

                <button
                  type="button"
                  className="settings-camera-btn"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={SETTINGS_COPY.avatar.changeLabel}
                  title={SETTINGS_COPY.avatar.changeLabel}
                  disabled={uploadingAvatar}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                </button>
              </div>

              <div className="settings-profile-identity">
                <div className="settings-profile-name">{user?.name}</div>
                <div className="settings-profile-email">{user?.email}</div>
                <div className="settings-profile-username">
                  {user?.username
                    ? `@${user.username}`
                    : SETTINGS_COPY.noUsernameHint}
                </div>
              </div>
            </div>

            {/* Preview + Save / Cancel when a new avatar is picked */}
            {avatarPreview && (
              <div className="settings-avatar-preview-card">
                <img
                  src={avatarPreview.url}
                  alt={SETTINGS_COPY.avatar.previewTitle}
                  className="settings-avatar-preview-img"
                />
                <div className="settings-avatar-preview-meta">
                  <div className="settings-avatar-preview-title">
                    {SETTINGS_COPY.avatar.previewTitle}
                  </div>
                  <div className="settings-avatar-preview-actions">
                    <button
                      type="button"
                      className="action-btn action-primary"
                      onClick={handleSaveAvatar}
                      disabled={uploadingAvatar}
                    >
                      {uploadingAvatar
                        ? SETTINGS_COPY.avatar.savingBtn
                        : SETTINGS_COPY.avatar.saveBtn}
                    </button>
                    <button
                      type="button"
                      className="action-btn action-secondary"
                      onClick={clearAvatarPreview}
                      disabled={uploadingAvatar}
                    >
                      {SETTINGS_COPY.avatar.cancelBtn}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Navigation Rows */}
            <nav className="settings-nav-list" aria-label="Account settings">
              <button
                type="button"
                className="settings-nav-row"
                onClick={() => setSubView('edit')}
              >
                <span className="settings-row-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                  </svg>
                </span>
                <span className="settings-row-label">{SETTINGS_COPY.rows.editProfile}</span>
                <span className="settings-row-chevron" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </span>
              </button>

              <button
                type="button"
                className="settings-nav-row"
                onClick={() => setSubView('view')}
              >
                <span className="settings-row-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                    <circle cx="12" cy="7" r="4" />
                  </svg>
                </span>
                <span className="settings-row-label">{SETTINGS_COPY.rows.viewProfile}</span>
                <span className="settings-row-chevron" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </span>
              </button>

              <button
                type="button"
                className="settings-nav-row"
                onClick={() => setSubView('privacy')}
              >
                <span className="settings-row-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                </span>
                <span className="settings-row-label">{SETTINGS_COPY.rows.privacy}</span>
                <span className="settings-row-chevron" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </span>
              </button>

              <button
                type="button"
                className="settings-nav-row"
                onClick={() => setSubView('blocked')}
              >
                <span className="settings-row-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="9" />
                    <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
                  </svg>
                </span>
                <span className="settings-row-label">{SETTINGS_COPY.rows.blockedUsers}</span>
                <span className="settings-row-chevron" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </span>
              </button>

              <button
                ref={logoutRowRef}
                type="button"
                className="settings-nav-row settings-row-danger"
                onClick={() => setShowLogoutConfirm(true)}
              >
                <span className="settings-row-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                    <polyline points="16 17 21 12 16 7" />
                    <line x1="21" y1="12" x2="9" y2="12" />
                  </svg>
                </span>
                <span className="settings-row-label">{SETTINGS_COPY.rows.logout}</span>
                <span className="settings-row-chevron" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </span>
              </button>
            </nav>
          </>
        )}

        {subView === 'edit' && (
          <EditProfileView
            user={user}
            onUserUpdated={updateUser}
            onToast={showToast}
          />
        )}

        {subView === 'view' && <ViewProfileView user={user} />}

        {subView === 'privacy' && (
          <PrivacySettingsView
            user={user}
            contacts={contacts}
            onUserUpdated={updateUser}
            onToast={showToast}
          />
        )}

        {subView === 'blocked' && <BlockedUsersView onToast={showToast} />}
      </div>

      <LogoutConfirmDialog
        isOpen={showLogoutConfirm}
        isLoggingOut={isLoggingOut}
        onCancel={handleLogoutCancel}
        onConfirm={handleLogoutConfirm}
      />
    </section>
  );
};

export default SettingsPanel;
