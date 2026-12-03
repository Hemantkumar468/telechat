import React, { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { trapTabKey } from '../utils/focusTrap';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { compressImageFile } from '../utils/media';
import {
  ALLOWED_AVATAR_EXTENSIONS,
  ALLOWED_AVATAR_TYPES,
  MAX_AVATAR_BYTES,
} from '../utils/settingsCopy';
import Avatar from './Avatar';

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

const NewGroupModal = ({
  isOpen,
  contacts = [],
  onClose,
  onGroupCreated,
  onToast,
  returnFocusRef,
}) => {
  const [step, setStep] = useState(1); // 1: pick contacts, 2: group info
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const modalRef = useRef(null);
  const fileInputRef = useRef(null);
  const searchInputRef = useRef(null);
  const nameInputRef = useRef(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting]);

  const clearPhoto = () => {
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setPhotoFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  useEffect(() => {
    if (!isOpen) {
      setStep(1);
      setSearch('');
      setSelectedIds([]);
      setName('');
      setDescription('');
      clearPhoto();
      setSubmitting(false);
      return undefined;
    }

    requestAnimationFrame(() => searchInputRef.current?.focus());

    const handleKey = (e) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        e.preventDefault();
        onClose();
        return;
      }
      trapTabKey(e, modalRef.current);
    };

    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
    };
  }, [isOpen, onClose, returnFocusRef]);

  useEffect(() => {
    if (isOpen && step === 2) {
      requestAnimationFrame(() => nameInputRef.current?.focus());
    }
  }, [isOpen, step]);

  useEffect(() => {
    return () => {
      if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
    };
  }, [photoPreviewUrl]);

  const contactsById = useMemo(() => {
    const map = new Map();
    contacts.forEach((c) => map.set(c._id, c));
    return map;
  }, [contacts]);

  const filteredContacts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter((c) => {
      const n = (c.name || '').toLowerCase();
      const u = (c.username || '').toLowerCase();
      return n.includes(q) || u.includes(q);
    });
  }, [contacts, search]);

  if (!isOpen) return null;

  const toggleContact = (contactId) => {
    setSelectedIds((prev) => {
      if (prev.includes(contactId)) {
        return prev.filter((id) => id !== contactId);
      }
      if (prev.length >= MAX_GROUP_MEMBERS - 1) {
        onToast?.(`Groups can have up to ${MAX_GROUP_MEMBERS} people.`, { type: 'info' });
        return prev;
      }
      return [...prev, contactId];
    });
  };

  const handlePhotoChange = async (event) => {
    const rawFile = event.target.files?.[0];
    if (!rawFile) return;

    if (!isValidGroupPhoto(rawFile)) {
      onToast?.('Please choose a JPG, PNG, or WEBP image.', { type: 'error' });
      event.target.value = '';
      return;
    }

    if (rawFile.size > 25 * 1024 * 1024) {
      onToast?.('Group photo must be 5 MB or less.', { type: 'error' });
      event.target.value = '';
      return;
    }

    const { file } = await compressImageFile(rawFile, 960, 0.84);
    if (file.size > MAX_AVATAR_BYTES) {
      onToast?.('Group photo must be 5 MB or less.', { type: 'error' });
      event.target.value = '';
      return;
    }

    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
    setPhotoFile(file);
  };

  const handleGoStep2 = () => {
    if (selectedIds.length === 0) {
      onToast?.('Pick at least one contact to start a group.', { type: 'info' });
      return;
    }
    setStep(2);
  };

  const handleCreateGroup = async (e) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      onToast?.('Please enter a group name.', { type: 'error' });
      return;
    }

    setSubmitting(true);
    try {
      let data;
      if (photoFile) {
        const formData = new FormData();
        formData.append('name', trimmedName);
        formData.append('description', description.trim());
        formData.append('memberIds', JSON.stringify(selectedIds));
        formData.append('photo', photoFile);
        data = await apiFetch('/api/groups', {
          method: 'POST',
          body: formData,
        });
      } else {
        data = await apiFetch('/api/groups', {
          method: 'POST',
          body: {
            name: trimmedName,
            description: description.trim(),
            memberIds: selectedIds,
          },
        });
      }

      onToast?.('Group created.', { type: 'success' });
      if (data?.group) {
        onGroupCreated?.(data.group);
      }
      onClose();
    } catch (error) {
      onToast?.(
        getFriendlyErrorMessage(error, 'Could not create the group. Please try again.'),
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
        aria-label="Create new group"
      >
        <div className="group-modal-header">
          <button
            type="button"
            className="settings-icon-btn"
            onClick={() => (step === 2 ? setStep(1) : onClose())}
            disabled={submitting}
            aria-label={step === 2 ? 'Back to contacts' : 'Close'}
          >
            {step === 2 ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            )}
          </button>

          <div className="group-modal-heading">
            <h2 className="group-modal-title">
              {step === 1 ? 'Add members' : 'New group'}
            </h2>
            <div className="group-modal-sub">
              {step === 1
                ? `${selectedIds.length} / ${MAX_GROUP_MEMBERS - 1} selected`
                : `Group with ${selectedIds.length} contact${selectedIds.length === 1 ? '' : 's'}`}
            </div>
          </div>

          {step === 1 ? (
            <button
              type="button"
              className="action-btn action-primary"
              disabled={selectedIds.length === 0}
              onClick={handleGoStep2}
            >
              Next
            </button>
          ) : (
            <button
              type="button"
              className="settings-icon-btn"
              onClick={onClose}
              disabled={submitting}
              aria-label="Close"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
        </div>

        {step === 1 ? (
          <div className="group-modal-body">
            {selectedIds.length > 0 && (
              <div className="group-chip-strip" aria-label="Selected members">
                {selectedIds.map((id) => {
                  const person = contactsById.get(id);
                  if (!person) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="group-chip"
                      onClick={() => toggleContact(id)}
                      aria-label={`Remove ${person.name}`}
                    >
                      <span>{person.name}</span>
                      <span aria-hidden="true">&times;</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="search-box">
              <input
                ref={searchInputRef}
                type="text"
                className="search-input"
                placeholder="Search contacts..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            <div className="group-pick-list">
              {contacts.length === 0 ? (
                <div className="sidebar-empty">
                  Add people in Search first so you can create a group with them.
                </div>
              ) : filteredContacts.length === 0 ? (
                <div className="sidebar-empty">No matching contacts.</div>
              ) : (
                filteredContacts.map((contact) => {
                  const checked = selectedIds.includes(contact._id);
                  return (
                    <label key={contact._id} className="group-pick-row">
                      <input
                        type="checkbox"
                        className="group-pick-checkbox"
                        checked={checked}
                        onChange={() => toggleContact(contact._id)}
                      />
                      <Avatar user={contact} size={42} />
                      <div className="group-pick-meta">
                        <div className="group-member-name">{contact.name}</div>
                        {contact.username && (
                          <div className="group-member-username">@{contact.username}</div>
                        )}
                      </div>
                    </label>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <form className="group-modal-form" onSubmit={handleCreateGroup}>
            <div className="group-photo-picker">
              <button
                type="button"
                className="group-photo-circle"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Choose group photo"
              >
                {photoPreviewUrl ? (
                  <img src={photoPreviewUrl} alt="Group preview" className="group-photo-img" />
                ) : (
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                )}
              </button>

              <div className="group-photo-actions">
                <button
                  type="button"
                  className="action-btn action-secondary"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {photoPreviewUrl ? 'Change photo' : 'Add photo'}
                </button>
                {photoPreviewUrl && (
                  <button
                    type="button"
                    className="action-btn action-muted"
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
                accept="image/jpeg,image/png,image/webp"
                hidden
                onChange={handlePhotoChange}
              />
            </div>

            <div className="settings-field">
              <div className="group-field-head">
                <label htmlFor="new-group-name" className="settings-label">
                  Group name *
                </label>
                <span className="settings-counter">
                  {name.length}/{MAX_GROUP_NAME}
                </span>
              </div>
              <input
                ref={nameInputRef}
                id="new-group-name"
                type="text"
                className="settings-input"
                placeholder="e.g. Weekend Trip"
                maxLength={MAX_GROUP_NAME}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            <div className="settings-field">
              <div className="group-field-head">
                <label htmlFor="new-group-desc" className="settings-label">
                  Description (optional)
                </label>
                <span className="settings-counter">
                  {description.length}/{MAX_GROUP_DESC}
                </span>
              </div>
              <textarea
                id="new-group-desc"
                className="settings-textarea"
                placeholder="What is this group about?"
                maxLength={MAX_GROUP_DESC}
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <button
              type="submit"
              className="btn-primary"
              disabled={submitting || !name.trim()}
            >
              {submitting ? 'Creating...' : 'Create group'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default NewGroupModal;
