import React, { useState, useEffect, useRef } from 'react';
import { apiFetch } from '../../utils/api';
import { getFriendlyErrorMessage } from '../../utils/errorMessages';
import { SETTINGS_COPY, USERNAME_PATTERN } from '../../utils/settingsCopy';
import FormError from '../FormError';

const EditProfileView = ({ user, onUserUpdated, onToast }) => {
  const initialName = user?.name || '';
  const initialUsername = user?.username || '';
  const initialBio = user?.bio || '';

  const [name, setName] = useState(initialName);
  const [username, setUsername] = useState(initialUsername);
  const [bio, setBio] = useState(initialBio);

  const [usernameStatus, setUsernameStatus] = useState('idle'); // idle | invalid | checking | available | taken | error
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);

  const nameInputRef = useRef(null);
  const checkCounterRef = useRef(0);

  useEffect(() => {
    nameInputRef.current?.focus();
  }, []);

  const trimmedName = name.trim();
  const normalizedUsername = username.trim().toLowerCase();
  const trimmedBio = bio.trim();

  const nameError =
    trimmedName.length < 2 || trimmedName.length > 50
      ? SETTINGS_COPY.editProfile.nameError
      : '';

  const bioError =
    trimmedBio.length > 150 ? SETTINGS_COPY.editProfile.bioError : '';

  const usernameChanged = normalizedUsername !== initialUsername;
  const usernameFormatError =
    normalizedUsername.length > 0 && !USERNAME_PATTERN.test(normalizedUsername)
      ? SETTINGS_COPY.editProfile.usernameInvalid
      : usernameChanged && normalizedUsername.length === 0
      ? SETTINGS_COPY.editProfile.usernameInvalid
      : '';

  const hasChanges =
    trimmedName !== initialName ||
    usernameChanged ||
    trimmedBio !== initialBio;

  // Debounced username uniqueness check
  useEffect(() => {
    if (!usernameChanged || !normalizedUsername) {
      setUsernameStatus('idle');
      return undefined;
    }

    if (!USERNAME_PATTERN.test(normalizedUsername)) {
      setUsernameStatus('invalid');
      return undefined;
    }

    setUsernameStatus('checking');
    const requestId = ++checkCounterRef.current;

    const timer = setTimeout(async () => {
      try {
        const data = await apiFetch(
          `/api/profile/username-available?username=${encodeURIComponent(normalizedUsername)}`
        );
        if (checkCounterRef.current !== requestId) return;

        if (!data.valid) {
          setUsernameStatus('invalid');
        } else if (data.available) {
          setUsernameStatus('available');
        } else {
          setUsernameStatus('taken');
        }
      } catch {
        if (checkCounterRef.current !== requestId) return;
        setUsernameStatus('error');
      }
    }, 400);

    return () => clearTimeout(timer);
  }, [normalizedUsername, usernameChanged]);

  const canSave =
    hasChanges &&
    !saving &&
    !nameError &&
    !bioError &&
    !usernameFormatError &&
    usernameStatus !== 'checking' &&
    usernameStatus !== 'taken';

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!canSave) return;

    setSubmitError('');
    setSaving(true);

    const payload = {};
    if (trimmedName !== initialName) payload.name = trimmedName;
    if (trimmedBio !== initialBio) payload.bio = trimmedBio;
    if (usernameChanged && normalizedUsername) payload.username = normalizedUsername;

    try {
      const data = await apiFetch('/api/profile', {
        method: 'PATCH',
        body: payload,
      });

      if (data.user) {
        onUserUpdated(data.user);
      }
      onToast(SETTINGS_COPY.editProfile.successToast, { type: 'success' });
    } catch (error) {
      if (error.code === 'USERNAME_TAKEN' || error.status === 409) {
        setUsernameStatus('taken');
      }
      const friendly = getFriendlyErrorMessage(
        error,
        SETTINGS_COPY.editProfile.saveFailed
      );
      setSubmitError(friendly);
      onToast(friendly, { type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="settings-subform" onSubmit={handleSubmit} noValidate>
      <FormError message={submitError} />

      <div className="settings-field">
        <label htmlFor="settings-name-input" className="settings-field-label">
          {SETTINGS_COPY.editProfile.nameLabel}
        </label>
        <input
          id="settings-name-input"
          ref={nameInputRef}
          type="text"
          className="settings-input"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (submitError) setSubmitError('');
          }}
          placeholder={SETTINGS_COPY.editProfile.namePlaceholder}
          maxLength={50}
          aria-invalid={Boolean(nameError)}
        />
        {nameError && <FormError message={nameError} />}
      </div>

      <div className="settings-field">
        <label htmlFor="settings-username-input" className="settings-field-label">
          {SETTINGS_COPY.editProfile.usernameLabel}
        </label>
        <div className="settings-username-wrap">
          <span className="settings-username-prefix" aria-hidden="true">
            @
          </span>
          <input
            id="settings-username-input"
            type="text"
            className="settings-input settings-username-input"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
              if (submitError) setSubmitError('');
            }}
            placeholder={SETTINGS_COPY.editProfile.usernamePlaceholder}
            maxLength={20}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={Boolean(usernameFormatError || usernameStatus === 'taken')}
          />
        </div>
        <div className="settings-field-hint">{SETTINGS_COPY.editProfile.usernameHint}</div>

        {usernameFormatError && <FormError message={usernameFormatError} />}
        {!usernameFormatError && usernameStatus === 'checking' && (
          <div className="settings-status-note checking" role="status">
            {SETTINGS_COPY.editProfile.usernameChecking}
          </div>
        )}
        {!usernameFormatError && usernameStatus === 'available' && (
          <div className="settings-status-note available" role="status">
            {SETTINGS_COPY.editProfile.usernameAvailable}
          </div>
        )}
        {!usernameFormatError && usernameStatus === 'taken' && (
          <FormError message={SETTINGS_COPY.editProfile.usernameTaken} />
        )}
        {!usernameFormatError && usernameStatus === 'error' && (
          <div className="settings-status-note muted">
            {SETTINGS_COPY.editProfile.usernameCheckFailed}
          </div>
        )}
      </div>

      <div className="settings-field">
        <div className="settings-label-row">
          <label htmlFor="settings-bio-input" className="settings-field-label">
            {SETTINGS_COPY.editProfile.bioLabel}
          </label>
          <span className="settings-char-count">{trimmedBio.length}/150</span>
        </div>
        <textarea
          id="settings-bio-input"
          className="settings-input settings-textarea"
          rows={3}
          value={bio}
          onChange={(e) => {
            setBio(e.target.value);
            if (submitError) setSubmitError('');
          }}
          placeholder={SETTINGS_COPY.editProfile.bioPlaceholder}
          maxLength={150}
          aria-invalid={Boolean(bioError)}
        />
        {bioError && <FormError message={bioError} />}
      </div>

      <button
        type="submit"
        className="btn-primary settings-save-btn"
        disabled={!canSave}
      >
        {saving
          ? SETTINGS_COPY.editProfile.savingBtn
          : SETTINGS_COPY.editProfile.saveBtn}
      </button>
    </form>
  );
};

export default EditProfileView;
