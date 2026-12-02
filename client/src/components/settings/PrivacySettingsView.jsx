import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../utils/api';
import { getFriendlyErrorMessage } from '../../utils/errorMessages';
import { SETTINGS_COPY } from '../../utils/settingsCopy';
import Avatar from '../Avatar';
import StatusContactPicker from '../StatusContactPicker';

const DEFAULT_PRIVACY = {
  profilePhoto: 'everyone',
  bio: 'everyone',
  email: 'contacts',
  lastSeen: 'everyone',
  onlineStatus: 'everyone',
  whoCanMessageMe: 'everyone',
  statusPrivacy: 'contacts',
  statusSelectedUsers: [],
  statusExceptUsers: [],
};

const canSee = (rule, audience) => {
  if (rule === 'everyone') return true;
  if (rule === 'contacts') return audience === 'contacts';
  return false;
};

const PrivacySettingsView = ({ user, contacts: propContacts, onUserUpdated, onToast }) => {
  const [privacy, setPrivacy] = useState(() => ({
    ...DEFAULT_PRIVACY,
    ...(user?.settings?.privacy || {}),
  }));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [savingKey, setSavingKey] = useState('');
  const [localContacts, setLocalContacts] = useState(() => propContacts || []);
  const [draftSelectedUsers, setDraftSelectedUsers] = useState(
    () => user?.settings?.privacy?.statusSelectedUsers || []
  );
  const [draftExceptUsers, setDraftExceptUsers] = useState(
    () => user?.settings?.privacy?.statusExceptUsers || []
  );
  const [savingStatusPrivacy, setSavingStatusPrivacy] = useState(false);

  useEffect(() => {
    if (Array.isArray(propContacts) && propContacts.length > 0) {
      setLocalContacts(propContacts);
    }
  }, [propContacts]);

  const loadPrivacy = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiFetch('/api/settings/privacy');
      if (data?.privacy) {
        const merged = { ...DEFAULT_PRIVACY, ...data.privacy };
        setPrivacy(merged);
        setDraftSelectedUsers(merged.statusSelectedUsers || []);
        setDraftExceptUsers(merged.statusExceptUsers || []);
      }
      if (!Array.isArray(propContacts) || propContacts.length === 0) {
        const contactsRes = await apiFetch('/api/contacts').catch(() => null);
        if (contactsRes?.contacts) {
          setLocalContacts(contactsRes.contacts);
        }
      }
    } catch (error) {
      const msg = getFriendlyErrorMessage(
        error,
        SETTINGS_COPY.privacy.loadFailed
      );
      setLoadError(msg);
      onToast(msg, { type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [onToast, propContacts]);

  useEffect(() => {
    loadPrivacy();
  }, [loadPrivacy]);

  useEffect(() => {
    if (user?.settings?.privacy) {
      setPrivacy((prev) => ({ ...prev, ...user.settings.privacy }));
      if (Array.isArray(user.settings.privacy.statusSelectedUsers)) {
        setDraftSelectedUsers(user.settings.privacy.statusSelectedUsers);
      }
      if (Array.isArray(user.settings.privacy.statusExceptUsers)) {
        setDraftExceptUsers(user.settings.privacy.statusExceptUsers);
      }
    }
  }, [user?.settings?.privacy]);

  const handleStatusPrivacyModeClick = async (mode) => {
    if (savingStatusPrivacy) return;
    setPrivacy((prev) => ({ ...prev, statusPrivacy: mode }));

    // When picking My contacts immediately save; for list modes with existing valid list, save or wait for list save
    if (mode === 'contacts') {
      setSavingStatusPrivacy(true);
      try {
        const data = await apiFetch('/api/settings/privacy', {
          method: 'PATCH',
          body: { statusPrivacy: 'contacts' },
        });
        if (data?.privacy) {
          setPrivacy({ ...DEFAULT_PRIVACY, ...data.privacy });
        }
        if (data?.user && typeof onUserUpdated === 'function') {
          onUserUpdated(data.user);
        }
        onToast(SETTINGS_COPY.privacy.statusPrivacy.savedToast, { type: 'success' });
      } catch (error) {
        onToast(
          getFriendlyErrorMessage(error, SETTINGS_COPY.privacy.saveFailed),
          { type: 'error' }
        );
      } finally {
        setSavingStatusPrivacy(false);
      }
    } else if (
      (mode === 'selected' && draftSelectedUsers.length > 0) ||
      mode === 'exceptWho'
    ) {
      setSavingStatusPrivacy(true);
      try {
        const payload =
          mode === 'selected'
            ? { statusPrivacy: 'selected', statusSelectedUsers: draftSelectedUsers }
            : { statusPrivacy: 'exceptWho', statusExceptUsers: draftExceptUsers };
        const data = await apiFetch('/api/settings/privacy', {
          method: 'PATCH',
          body: payload,
        });
        if (data?.privacy) {
          setPrivacy({ ...DEFAULT_PRIVACY, ...data.privacy });
        }
        if (data?.user && typeof onUserUpdated === 'function') {
          onUserUpdated(data.user);
        }
        onToast(SETTINGS_COPY.privacy.statusPrivacy.savedToast, { type: 'success' });
      } catch (error) {
        onToast(
          getFriendlyErrorMessage(error, SETTINGS_COPY.privacy.saveFailed),
          { type: 'error' }
        );
      } finally {
        setSavingStatusPrivacy(false);
      }
    }
  };

  const handleSaveStatusAudienceList = async () => {
    const mode = privacy.statusPrivacy || 'contacts';
    if (mode === 'selected' && draftSelectedUsers.length === 0) {
      onToast(SETTINGS_COPY.privacy.statusPrivacy.selectedEmptyError, { type: 'error' });
      return;
    }

    setSavingStatusPrivacy(true);
    try {
      const payload =
        mode === 'selected'
          ? { statusPrivacy: 'selected', statusSelectedUsers: draftSelectedUsers }
          : { statusPrivacy: 'exceptWho', statusExceptUsers: draftExceptUsers };
      const data = await apiFetch('/api/settings/privacy', {
        method: 'PATCH',
        body: payload,
      });
      if (data?.privacy) {
        const merged = { ...DEFAULT_PRIVACY, ...data.privacy };
        setPrivacy(merged);
        setDraftSelectedUsers(merged.statusSelectedUsers || []);
        setDraftExceptUsers(merged.statusExceptUsers || []);
      }
      if (data?.user && typeof onUserUpdated === 'function') {
        onUserUpdated(data.user);
      }
      onToast(SETTINGS_COPY.privacy.statusPrivacy.savedToast, { type: 'success' });
    } catch (error) {
      onToast(
        getFriendlyErrorMessage(error, SETTINGS_COPY.privacy.saveFailed),
        { type: 'error' }
      );
    } finally {
      setSavingStatusPrivacy(false);
    }
  };

  const handleOptionChange = async (key, nextValue) => {
    if (savingKey || privacy[key] === nextValue) return;

    const previous = { ...privacy };
    const optimistic = { ...privacy, [key]: nextValue };
    setPrivacy(optimistic);
    setSavingKey(key);

    try {
      const data = await apiFetch('/api/settings/privacy', {
        method: 'PATCH',
        body: { [key]: nextValue },
      });

      if (data?.privacy) {
        setPrivacy({ ...DEFAULT_PRIVACY, ...data.privacy });
      }
      if (data?.user && typeof onUserUpdated === 'function') {
        onUserUpdated(data.user);
      }
      onToast(SETTINGS_COPY.privacy.savedToast, { type: 'success' });
    } catch (error) {
      setPrivacy(previous);
      onToast(
        getFriendlyErrorMessage(error, SETTINGS_COPY.privacy.saveFailed),
        { type: 'error' }
      );
    } finally {
      setSavingKey('');
    }
  };

  const alwaysHiddenFields = SETTINGS_COPY.privacy.fields.filter(
    (f) => f.key !== 'whoCanMessageMe' && privacy[f.key] === 'nobody'
  );

  const renderPreviewAudience = (audience, label) => {
    const showPhoto = canSee(privacy.profilePhoto, audience);
    const showBio = canSee(privacy.bio, audience);
    const showEmail = canSee(privacy.email, audience);
    const showLastSeen = canSee(privacy.lastSeen, audience);
    const showOnline = canSee(privacy.onlineStatus, audience);
    const canRequest =
      audience === 'contacts' || privacy.whoCanMessageMe === 'everyone';

    const previewUser = {
      name: user?.name || 'You',
      avatar: showPhoto ? user?.avatar || '' : '',
    };

    const hiddenItems = [];
    if (!showPhoto) hiddenItems.push('Photo (shows initials)');
    if (!showBio) hiddenItems.push('Bio');
    if (!showEmail) hiddenItems.push('Email');
    if (!showLastSeen) hiddenItems.push('Last seen');
    if (!showOnline) hiddenItems.push('Online status');
    if (!canRequest) hiddenItems.push('New requests');

    return (
      <div className="privacy-preview-box">
        <div className="privacy-preview-box-title">{label}</div>
        <div className="privacy-preview-user-row">
          <Avatar user={previewUser} size={38} isOnline={showOnline} />
          <div className="privacy-preview-user-meta">
            <div className="privacy-preview-user-name">{user?.name || 'Your Name'}</div>
            <div className="privacy-preview-user-sub">
              {showOnline
                ? 'online'
                : showLastSeen
                ? 'last seen today'
                : 'status hidden'}
            </div>
          </div>
        </div>
        <div className="privacy-preview-hidden-row">
          {hiddenItems.length === 0 ? (
            <span className="privacy-preview-visible-pill">All visible</span>
          ) : (
            hiddenItems.map((item) => (
              <span key={item} className="privacy-hidden-chip">
                Hidden: {item}
              </span>
            ))
          )}
        </div>
      </div>
    );
  };

  if (loading && !user?.settings?.privacy) {
    return <div className="settings-empty-note">{SETTINGS_COPY.privacy.loading}</div>;
  }

  return (
    <div className="privacy-view">
      <p className="settings-section-subtitle">{SETTINGS_COPY.privacy.subtitle}</p>

      {loadError && (
        <div className="settings-blocked-error">
          <div className="settings-empty-note">{loadError}</div>
          <button type="button" className="retry-inline-btn" onClick={loadPrivacy}>
            {SETTINGS_COPY.privacy.retryBtn}
          </button>
        </div>
      )}

      {/* Privacy controls list */}
      <div className="privacy-controls-list">
        {SETTINGS_COPY.privacy.fields.map((field) => {
          const currentValue = privacy[field.key];
          return (
            <div key={field.key} className="privacy-row-card">
              <div className="privacy-row-header">
                <span className="privacy-row-label">{field.label}</span>
              </div>
              <p className="privacy-row-desc">{field.description}</p>
              <div
                className="privacy-segmented"
                role="group"
                aria-label={field.label}
              >
                {field.options.map((opt) => {
                  const isActive = currentValue === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`privacy-seg-btn ${isActive ? 'active' : ''}`}
                      aria-pressed={isActive}
                      disabled={savingKey === field.key}
                      onClick={() => handleOptionChange(field.key, opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}

        {/* Status Privacy Card */}
        <div className="privacy-row-card">
          <div className="privacy-row-header">
            <span className="privacy-row-label">
              {SETTINGS_COPY.privacy.statusPrivacy.label}
            </span>
          </div>
          <p className="privacy-row-desc">
            {SETTINGS_COPY.privacy.statusPrivacy.description}
          </p>
          <div
            className="privacy-segmented"
            role="group"
            aria-label={SETTINGS_COPY.privacy.statusPrivacy.label}
          >
            {SETTINGS_COPY.privacy.statusPrivacy.options.map((opt) => {
              const isActive = (privacy.statusPrivacy || 'contacts') === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  className={`privacy-seg-btn ${isActive ? 'active' : ''}`}
                  aria-pressed={isActive}
                  disabled={savingStatusPrivacy}
                  onClick={() => handleStatusPrivacyModeClick(opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {(privacy.statusPrivacy === 'selected' ||
            privacy.statusPrivacy === 'exceptWho') && (
            <div className="privacy-status-audience-box">
              <StatusContactPicker
                contacts={localContacts}
                selectedIds={
                  privacy.statusPrivacy === 'selected'
                    ? draftSelectedUsers
                    : draftExceptUsers
                }
                onChange={
                  privacy.statusPrivacy === 'selected'
                    ? setDraftSelectedUsers
                    : setDraftExceptUsers
                }
                helperText={
                  privacy.statusPrivacy === 'selected'
                    ? `Only these accepted contacts (${draftSelectedUsers.length} selected) will see your future statuses.`
                    : `All accepted contacts except ${draftExceptUsers.length} ${
                        draftExceptUsers.length === 1 ? 'person' : 'people'
                      } will see your future statuses.`
                }
              />
              <div className="privacy-status-save-row">
                <button
                  type="button"
                  className="btn-primary privacy-status-save-btn"
                  disabled={savingStatusPrivacy}
                  onClick={handleSaveStatusAudienceList}
                >
                  {savingStatusPrivacy
                    ? SETTINGS_COPY.privacy.statusPrivacy.savingContactsBtn
                    : SETTINGS_COPY.privacy.statusPrivacy.saveContactsBtn}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Live "Always hidden" preview card */}
      <div className="privacy-preview-card">
        <div className="privacy-preview-title">{SETTINGS_COPY.privacy.previewTitle}</div>
        <p className="privacy-preview-sub">{SETTINGS_COPY.privacy.previewSubtitle}</p>

        <div className="privacy-always-hidden-banner">
          <span className="privacy-always-hidden-label">
            {SETTINGS_COPY.privacy.alwaysHiddenLabel}
          </span>
          {alwaysHiddenFields.length === 0 ? (
            <span className="privacy-preview-visible-pill">
              {SETTINGS_COPY.privacy.nothingHidden}
            </span>
          ) : (
            <div className="privacy-always-hidden-chips">
              {alwaysHiddenFields.map((f) => (
                <span key={f.key} className="privacy-hidden-chip strong">
                  {f.label}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="privacy-preview-grid">
          {renderPreviewAudience('contacts', SETTINGS_COPY.privacy.contactsLabel)}
          {renderPreviewAudience('everyone', SETTINGS_COPY.privacy.strangersLabel)}
        </div>
      </div>
    </div>
  );
};

export default PrivacySettingsView;
