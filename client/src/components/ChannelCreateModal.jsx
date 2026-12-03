import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { compressImageFile, validateClientMediaSelection } from '../utils/media';
import {
  MAX_CHANNEL_DESCRIPTION,
  MAX_CHANNEL_NAME,
} from '../utils/channelUtils';
import { trapTabKey } from '../utils/focusTrap';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const ChannelCreateModal = ({
  isOpen,
  onClose,
  onChannelCreated,
  onToast,
  returnFocusRef,
}) => {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [slug, setSlug] = useState('');
  const [visibility, setVisibility] = useState('public');
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const modalRef = useRef(null);
  const nameInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const submittingRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting]);

  const clearPhoto = () => {
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setPhotoFile(null);
  };

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setName('');
      setDescription('');
      setSlug('');
      setVisibility('public');
      clearPhoto();
      setSubmitting(false);
      requestAnimationFrame(() => {
        nameInputRef.current?.focus();
      });
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      clearPhoto();
      requestAnimationFrame(() => {
        returnFocusRef?.current?.focus();
      });
    }
  }, [isOpen, returnFocusRef]);

  useEffect(() => {
    return () => {
      if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
    };
  }, [photoPreviewUrl]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!submittingRef.current) onClose();
        return;
      }
      trapTabKey(e, modalRef.current);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handlePhotoChange = async (e) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    if (!rawFile) return;

    const err = validateClientMediaSelection(rawFile, 'image');
    if (err) {
      onToast(err, { type: 'error' });
      return;
    }

    const { file } = await compressImageFile(rawFile, 960, 0.84);
    if (file.size > MAX_PHOTO_BYTES) {
      onToast('Channel photo must be 5 MB or less.', { type: 'error' });
      return;
    }

    clearPhoto();
    setPhotoFile(file);
    setPhotoPreviewUrl(URL.createObjectURL(file));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;

    const cleanName = name.trim();
    if (!cleanName) {
      onToast('Please enter a channel name.', { type: 'error' });
      nameInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      let data;
      if (photoFile) {
        const formData = new FormData();
        formData.append('name', cleanName);
        formData.append('description', description.trim());
        formData.append('visibility', visibility);
        if (slug.trim()) formData.append('slug', slug.trim());
        formData.append('photo', photoFile);
        data = await apiFetch('/api/channels', {
          method: 'POST',
          body: formData,
        });
      } else {
        data = await apiFetch('/api/channels', {
          method: 'POST',
          body: {
            name: cleanName,
            description: description.trim(),
            visibility,
            ...(slug.trim() ? { slug: slug.trim() } : {}),
          },
        });
      }

      if (data?.channel) {
        onChannelCreated?.(data.channel);
      }
      onToast('Channel created.', { type: 'success' });
      onClose();
    } catch (error) {
      onToast(
        getFriendlyErrorMessage(error, 'Could not create channel. Please try again.'),
        { type: 'error' }
      );
    } finally {
      setSubmitting(false);
    }
  };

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
        className="group-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Create new channel"
      >
        <div className="group-modal-header">
          <div className="group-modal-heading">
            <h2 className="group-modal-title">New channel</h2>
            <div className="group-modal-sub">Broadcast updates to unlimited followers</div>
          </div>
          <button
            type="button"
            className="settings-icon-btn"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close create channel"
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
        </div>

        <form className="group-modal-form" onSubmit={handleSubmit}>
          <div className="group-photo-picker">
            <button
              type="button"
              className="group-photo-circle"
              disabled={submitting}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Choose channel photo"
            >
              {photoPreviewUrl ? (
                <img
                  src={photoPreviewUrl}
                  alt="Channel preview"
                  className="group-photo-img"
                />
              ) : (
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                >
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
              )}
            </button>

            <div className="group-photo-actions">
              <button
                type="button"
                className="action-btn action-secondary"
                disabled={submitting}
                onClick={() => fileInputRef.current?.click()}
              >
                {photoPreviewUrl ? 'Change photo' : 'Add channel photo'}
              </button>
              {photoPreviewUrl && (
                <button
                  type="button"
                  className="action-btn action-muted"
                  disabled={submitting}
                  onClick={clearPhoto}
                >
                  Remove
                </button>
              )}
              <div className="settings-hint">JPG, PNG, or WEBP up to 5 MB</div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/jpg,image/png,image/webp"
              hidden
              onChange={handlePhotoChange}
              aria-label="Choose channel photo"
            />
          </div>

          <div className="settings-field">
            <div className="group-field-head">
              <label htmlFor="channel-name-input" className="settings-label">
                Channel name *
              </label>
              <span className="settings-counter">
                {name.trim().length}/{MAX_CHANNEL_NAME}
              </span>
            </div>
            <input
              id="channel-name-input"
              ref={nameInputRef}
              type="text"
              className="settings-input"
              value={name}
              maxLength={MAX_CHANNEL_NAME}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Product Updates"
              disabled={submitting}
              required
            />
          </div>

          <div className="settings-field">
            <div className="group-field-head">
              <label htmlFor="channel-desc-input" className="settings-label">
                Description (optional)
              </label>
              <span className="settings-counter">
                {description.length}/{MAX_CHANNEL_DESCRIPTION}
              </span>
            </div>
            <textarea
              id="channel-desc-input"
              rows={3}
              className="settings-input settings-textarea"
              value={description}
              maxLength={MAX_CHANNEL_DESCRIPTION}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What is this channel about?"
              disabled={submitting}
            />
          </div>

          <div className="settings-field">
            <span className="settings-label">Visibility</span>
            <div className="privacy-segmented" role="group" aria-label="Channel visibility">
              <button
                type="button"
                className={`privacy-seg-btn ${visibility === 'public' ? 'active' : ''}`}
                aria-pressed={visibility === 'public'}
                disabled={submitting}
                onClick={() => setVisibility('public')}
              >
                Public
              </button>
              <button
                type="button"
                className={`privacy-seg-btn ${visibility === 'private' ? 'active' : ''}`}
                aria-pressed={visibility === 'private'}
                disabled={submitting}
                onClick={() => setVisibility('private')}
              >
                Private (invite link)
              </button>
            </div>
          </div>

          <div className="settings-field">
            <div className="group-field-head">
              <label htmlFor="channel-slug-input" className="settings-label">
                Custom link handle (optional)
              </label>
            </div>
            <input
              id="channel-slug-input"
              type="text"
              className="settings-input"
              value={slug}
              maxLength={40}
              onChange={(e) =>
                setSlug(
                  e.target.value
                    .toLowerCase()
                    .replace(/[^a-z0-9-]/g, '-')
                    .replace(/-+/g, '-')
                )
              }
              placeholder="e.g. product-updates"
              disabled={submitting}
            />
            <div className="settings-hint">Lowercase letters, numbers, and dashes only</div>
          </div>

          <div className="group-modal-footer-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={submitting || !name.trim()}
            >
              {submitting ? 'Creating...' : 'Create channel'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default ChannelCreateModal;
