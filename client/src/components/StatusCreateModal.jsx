import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  compressImageFile,
  formatFileSize,
  MAX_STATUS_VIDEO_SECONDS,
  readVideoDurationSeconds,
  uploadStatusWithProgress,
  validateClientMediaSelection,
} from '../utils/media';
import {
  describeStatusPrivacy,
  MAX_STATUS_CAPTION_LENGTH,
  MAX_STATUS_TEXT_LENGTH,
  STATUS_BG_COLORS,
  STATUS_PRIVACY_OPTIONS,
} from '../utils/statusUtils';
import { trapTabKey } from '../utils/focusTrap';
import StatusContactPicker from './StatusContactPicker';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const StatusCreateModal = ({
  isOpen,
  user,
  contacts = [],
  onClose,
  onStatusCreated,
  onUserUpdated,
  onToast,
  returnFocusRef,
}) => {
  const [mode, setMode] = useState('text'); // 'text' | 'media'
  const [text, setText] = useState('');
  const [backgroundColor, setBackgroundColor] = useState(STATUS_BG_COLORS[0].hex);

  const [mediaFile, setMediaFile] = useState(null);
  const [mediaCategory, setMediaCategory] = useState(''); // 'image' | 'video'
  const [mediaPreviewUrl, setMediaPreviewUrl] = useState('');
  const [mediaDuration, setMediaDuration] = useState(0);
  const [caption, setCaption] = useState('');
  const [mediaError, setMediaError] = useState('');
  const [preparingMedia, setPreparingMedia] = useState(false);

  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [privacyMode, setPrivacyMode] = useState('contacts');
  const [selectedUsers, setSelectedUsers] = useState([]);
  const [exceptUsers, setExceptUsers] = useState([]);
  const [saveAsDefault, setSaveAsDefault] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);

  const modalRef = useRef(null);
  const textAreaRef = useRef(null);
  const fileInputRef = useRef(null);
  const uploadAbortRef = useRef(null);
  const submittingRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting]);

  const clearMediaSelection = () => {
    setMediaPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setMediaFile(null);
    setMediaCategory('');
    setMediaDuration(0);
    setMediaError('');
  };

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setMode('text');
      setText('');
      setBackgroundColor(STATUS_BG_COLORS[0].hex);
      clearMediaSelection();
      setCaption('');
      setPrivacyOpen(false);
      setUploadProgress(null);
      setSubmitting(false);

      const savedPriv = user?.settings?.privacy || {};
      setPrivacyMode(savedPriv.statusPrivacy || 'contacts');
      setSelectedUsers(savedPriv.statusSelectedUsers || []);
      setExceptUsers(savedPriv.statusExceptUsers || []);
      setSaveAsDefault(false);

      requestAnimationFrame(() => {
        textAreaRef.current?.focus();
      });
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      uploadAbortRef.current?.();
      uploadAbortRef.current = null;
      clearMediaSelection();
      requestAnimationFrame(() => {
        returnFocusRef?.current?.focus();
      });
    }
  }, [isOpen, user?.settings?.privacy, returnFocusRef]);

  useEffect(() => {
    return () => {
      if (mediaPreviewUrl) URL.revokeObjectURL(mediaPreviewUrl);
    };
  }, [mediaPreviewUrl]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (submittingRef.current) {
          uploadAbortRef.current?.();
        } else {
          onClose();
        }
        return;
      }
      trapTabKey(event, modalRef.current);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleFileChange = async (event) => {
    const rawFile = event.target.files?.[0];
    event.target.value = '';
    if (!rawFile) return;

    setMediaError('');
    setPreparingMedia(true);

    try {
      const mime = (rawFile.type || '').toLowerCase();
      const nameLower = (rawFile.name || '').toLowerCase();
      const isVideo =
        mime.startsWith('video/') ||
        nameLower.endsWith('.mp4') ||
        nameLower.endsWith('.webm');
      const category = isVideo ? 'video' : 'image';

      const preErr = validateClientMediaSelection(rawFile, category);
      if (preErr) {
        setMediaError(preErr);
        onToast(preErr, { type: 'error' });
        return;
      }

      if (category === 'image') {
        let finalFile = rawFile;
        if (rawFile.size > 2 * 1024 * 1024) {
          const compressed = await compressImageFile(rawFile, 1920, 0.84);
          finalFile = compressed.file;
        }
        if (finalFile.size > MAX_IMAGE_BYTES) {
          const msg = 'Please choose a photo under 10 MB.';
          setMediaError(msg);
          onToast(msg, { type: 'error' });
          return;
        }
        clearMediaSelection();
        setMediaFile(finalFile);
        setMediaCategory('image');
        setMediaDuration(0);
        setMediaPreviewUrl(URL.createObjectURL(finalFile));
      } else {
        if (rawFile.size > MAX_VIDEO_BYTES) {
          const msg = 'Please choose a video under 50 MB.';
          setMediaError(msg);
          onToast(msg, { type: 'error' });
          return;
        }
        const durationSec = await readVideoDurationSeconds(rawFile);
        if (!durationSec || durationSec <= 0) {
          const msg =
            'Could not read this video length. Please choose an MP4 or WEBM video under 30 seconds.';
          setMediaError(msg);
          onToast(msg, { type: 'error' });
          return;
        }
        if (durationSec > MAX_STATUS_VIDEO_SECONDS) {
          const msg = 'Video statuses can be up to 30 seconds long.';
          setMediaError(msg);
          onToast(msg, { type: 'error' });
          return;
        }
        clearMediaSelection();
        setMediaFile(rawFile);
        setMediaCategory('video');
        setMediaDuration(Math.min(MAX_STATUS_VIDEO_SECONDS, Math.round(durationSec)));
        setMediaPreviewUrl(URL.createObjectURL(rawFile));
      }
    } finally {
      setPreparingMedia(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting || preparingMedia) return;

    if (privacyMode === 'selected' && selectedUsers.length === 0) {
      setPrivacyOpen(true);
      onToast('Please pick at least one contact to share your status with.', {
        type: 'error',
      });
      return;
    }

    if (mode === 'text') {
      const cleanText = text.trim();
      if (!cleanText) {
        onToast('Please write something for your status.', { type: 'error' });
        textAreaRef.current?.focus();
        return;
      }

      setSubmitting(true);
      try {
        const data = await apiFetch('/api/status', {
          method: 'POST',
          body: {
            type: 'text',
            text: cleanText,
            backgroundColor,
            privacy: privacyMode,
            ...(privacyMode === 'selected' ? { selectedUsers } : {}),
            ...(privacyMode === 'exceptWho' ? { exceptUsers } : {}),
          },
        });

        if (saveAsDefault) {
          const privRes = await apiFetch('/api/settings/privacy', {
            method: 'PATCH',
            body: {
              statusPrivacy: privacyMode,
              statusSelectedUsers: selectedUsers,
              statusExceptUsers: exceptUsers,
            },
          }).catch(() => null);
          if (privRes?.user && typeof onUserUpdated === 'function') {
            onUserUpdated(privRes.user);
          }
        }

        if (data?.status) {
          onStatusCreated?.(data.status);
        }
        onToast('Status posted.', { type: 'success' });
        onClose();
      } catch (error) {
        onToast(
          getFriendlyErrorMessage(error, 'Could not post your status. Please try again.'),
          { type: 'error' }
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // Media upload (image/video) with real progress bar
    if (!mediaFile || !mediaCategory) {
      onToast('Please choose a photo or short video first.', { type: 'error' });
      return;
    }

    const formData = new FormData();
    formData.append('type', mediaCategory);
    formData.append('file', mediaFile);
    if (caption.trim()) {
      formData.append('caption', caption.trim());
    }
    if (mediaCategory === 'video' && mediaDuration > 0) {
      formData.append('duration', String(mediaDuration));
    }
    formData.append('privacy', privacyMode);
    if (privacyMode === 'selected') {
      formData.append('selectedUsers', JSON.stringify(selectedUsers));
    } else if (privacyMode === 'exceptWho') {
      formData.append('exceptUsers', JSON.stringify(exceptUsers));
    }

    setSubmitting(true);
    setUploadProgress(0);

    const { promise, abort } = uploadStatusWithProgress({
      formData,
      onProgress: (pct) => setUploadProgress(pct),
    });
    uploadAbortRef.current = abort;

    try {
      const data = await promise;
      uploadAbortRef.current = null;

      if (saveAsDefault) {
        const privRes = await apiFetch('/api/settings/privacy', {
          method: 'PATCH',
          body: {
            statusPrivacy: privacyMode,
            statusSelectedUsers: selectedUsers,
            statusExceptUsers: exceptUsers,
          },
        }).catch(() => null);
        if (privRes?.user && typeof onUserUpdated === 'function') {
          onUserUpdated(privRes.user);
        }
      }

      if (data?.status) {
        onStatusCreated?.(data.status);
      }
      onToast('Status posted.', { type: 'success' });
      onClose();
    } catch (error) {
      uploadAbortRef.current = null;
      if (error?.aborted) {
        onToast(FRIENDLY_MESSAGES.UPLOAD_CANCELLED, { type: 'info' });
      } else {
        onToast(
          getFriendlyErrorMessage(error, FRIENDLY_MESSAGES.UPLOAD_FAILED),
          { type: 'error' }
        );
      }
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  };

  const privacyLabel = describeStatusPrivacy(
    privacyMode,
    selectedUsers.length,
    exceptUsers.length
  );

  return (
    <div
      className="group-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="group-modal status-create-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Create new status"
      >
        <div className="group-modal-header">
          <button
            type="button"
            className="icon-btn"
            onClick={submitting ? () => uploadAbortRef.current?.() : onClose}
            aria-label={submitting ? 'Cancel upload' : 'Close status creator'}
          >
            &times;
          </button>
          <div className="group-modal-title-wrap">
            <h3>New status</h3>
            <span>Visible to allowed contacts for 24 hours</span>
          </div>
          <div style={{ width: 44 }} aria-hidden="true" />
        </div>

        <form className="status-create-form" onSubmit={handleSubmit}>
          {/* Mode Tabs: Text vs Photo / Video */}
          <div className="status-mode-tabs" role="tablist" aria-label="Status type">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'text'}
              className={`status-mode-tab ${mode === 'text' ? 'active' : ''}`}
              disabled={submitting}
              onClick={() => setMode('text')}
            >
              Text status
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'media'}
              className={`status-mode-tab ${mode === 'media' ? 'active' : ''}`}
              disabled={submitting}
              onClick={() => setMode('media')}
            >
              Photo / Video
            </button>
          </div>

          <div className="status-create-body">
            {mode === 'text' ? (
              <>
                <div
                  className="status-text-canvas"
                  style={{ backgroundColor }}
                >
                  <textarea
                    ref={textAreaRef}
                    className="status-text-input"
                    value={text}
                    maxLength={MAX_STATUS_TEXT_LENGTH}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Share a quick thought..."
                    aria-label="Status text"
                    disabled={submitting}
                    rows={5}
                  />
                  <span className="status-char-count">
                    {text.length}/{MAX_STATUS_TEXT_LENGTH}
                  </span>
                </div>

                <div
                  className="status-color-palette"
                  role="group"
                  aria-label="Background color"
                >
                  {STATUS_BG_COLORS.map((swatch) => (
                    <button
                      key={swatch.hex}
                      type="button"
                      className={`status-color-swatch ${
                        backgroundColor === swatch.hex ? 'active' : ''
                      }`}
                      style={{ backgroundColor: swatch.hex }}
                      aria-label={swatch.label}
                      aria-pressed={backgroundColor === swatch.hex}
                      disabled={submitting}
                      onClick={() => setBackgroundColor(swatch.hex)}
                    />
                  ))}
                </div>
              </>
            ) : (
              <div className="status-media-stage">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/jpg,image/png,image/webp,video/mp4,video/webm"
                  onChange={handleFileChange}
                  className="sr-only-input"
                  aria-label="Choose photo or video for status"
                />

                {!mediaPreviewUrl ? (
                  <button
                    type="button"
                    className="status-media-dropzone"
                    disabled={preparingMedia || submitting}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <svg
                      width="36"
                      height="36"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" />
                      <polyline points="21 15 16 10 5 21" />
                    </svg>
                    <strong>
                      {preparingMedia ? 'Checking file...' : 'Choose photo or video'}
                    </strong>
                    <span>
                      Photos up to 10 MB (JPG, PNG, WEBP) &middot; Videos up to 30s &amp;
                      50 MB (MP4, WEBM)
                    </span>
                  </button>
                ) : (
                  <div className="status-media-preview-box">
                    {mediaCategory === 'video' ? (
                      <video
                        src={mediaPreviewUrl}
                        controls
                        muted
                        playsInline
                        className="status-media-preview-el"
                      />
                    ) : (
                      <img
                        src={mediaPreviewUrl}
                        alt="Status upload preview"
                        className="status-media-preview-el"
                      />
                    )}
                    <div className="status-media-preview-meta">
                      <span>
                        {mediaFile?.name} ({formatFileSize(mediaFile?.size || 0)}
                        {mediaDuration > 0 ? ` · ${mediaDuration}s` : ''})
                      </span>
                      <button
                        type="button"
                        className="status-change-media-btn"
                        disabled={submitting}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        Change
                      </button>
                    </div>
                  </div>
                )}

                {mediaError && (
                  <div className="form-error-inline" role="alert">
                    {mediaError}
                  </div>
                )}

                <input
                  type="text"
                  className="status-caption-input"
                  value={caption}
                  maxLength={MAX_STATUS_CAPTION_LENGTH}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Add a caption (optional)..."
                  aria-label="Status caption"
                  disabled={submitting}
                />
              </div>
            )}

            {/* Privacy Picker */}
            <div className="status-privacy-picker-box">
              <button
                type="button"
                className="status-privacy-toggle-btn"
                aria-expanded={privacyOpen}
                disabled={submitting}
                onClick={() => setPrivacyOpen((prev) => !prev)}
              >
                <span className="status-privacy-toggle-left">
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                  <span>Audience: {privacyLabel}</span>
                </span>
                <span className="status-privacy-chevron" aria-hidden="true">
                  {privacyOpen ? 'Hide' : 'Change'}
                </span>
              </button>

              {privacyOpen && (
                <div className="status-privacy-drawer">
                  <div
                    className="privacy-segmented"
                    role="group"
                    aria-label="Who can view this status"
                  >
                    {STATUS_PRIVACY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`privacy-seg-btn ${
                          privacyMode === opt.value ? 'active' : ''
                        }`}
                        aria-pressed={privacyMode === opt.value}
                        disabled={submitting}
                        onClick={() => setPrivacyMode(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  {(privacyMode === 'selected' || privacyMode === 'exceptWho') && (
                    <StatusContactPicker
                      contacts={contacts}
                      selectedIds={
                        privacyMode === 'selected' ? selectedUsers : exceptUsers
                      }
                      onChange={
                        privacyMode === 'selected' ? setSelectedUsers : setExceptUsers
                      }
                      helperText={
                        privacyMode === 'selected'
                          ? 'Only selected accepted contacts can view this status.'
                          : 'Everyone in your contacts except checked people can view.'
                      }
                    />
                  )}

                  <label className="status-save-default-check">
                    <input
                      type="checkbox"
                      checked={saveAsDefault}
                      disabled={submitting}
                      onChange={(e) => setSaveAsDefault(e.target.checked)}
                    />
                    <span>Remember this as my default status privacy</span>
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Upload Progress + Post Footer */}
          <div className="status-create-footer">
            {submitting && uploadProgress !== null && (
              <div
                className="status-upload-progress-wrap"
                role="progressbar"
                aria-valuenow={uploadProgress}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Status upload progress"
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

            <div className="status-create-actions">
              {submitting && uploadProgress !== null ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => uploadAbortRef.current?.()}
                >
                  Cancel upload
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={submitting}
                  onClick={onClose}
                >
                  Cancel
                </button>
              )}

              <button
                type="submit"
                className="btn-primary"
                disabled={
                  submitting ||
                  preparingMedia ||
                  (mode === 'text' ? !text.trim() : !mediaFile)
                }
              >
                {submitting
                  ? uploadProgress !== null
                    ? `Posting (${uploadProgress}%)`
                    : 'Posting...'
                  : 'Post status'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};

export default StatusCreateModal;
