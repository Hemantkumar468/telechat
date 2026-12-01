import React from 'react';
import Avatar from '../Avatar';
import { SETTINGS_COPY } from '../../utils/settingsCopy';

const ViewProfileView = ({ user }) => {
  return (
    <div className="settings-view-profile">
      <p className="settings-section-subtitle">{SETTINGS_COPY.viewProfile.subtitle}</p>

      <div className="settings-preview-profile-card">
        <Avatar user={user} size={84} isOnline />

        <div className="settings-preview-name">{user?.name}</div>
        <div className="settings-preview-username">
          {user?.username ? `@${user.username}` : SETTINGS_COPY.viewProfile.noUsername}
        </div>
      </div>

      <div className="settings-meta-card">
        <div className="settings-meta-row">
          <span className="settings-meta-label">
            {SETTINGS_COPY.viewProfile.nameLabel}
          </span>
          <span className="settings-meta-value">{user?.name || '—'}</span>
        </div>

        <div className="settings-meta-row">
          <span className="settings-meta-label">
            {SETTINGS_COPY.viewProfile.usernameLabel}
          </span>
          <span className="settings-meta-value">
            {user?.username
              ? `@${user.username}`
              : SETTINGS_COPY.viewProfile.noUsername}
          </span>
        </div>

        <div className="settings-meta-row settings-meta-row-col">
          <span className="settings-meta-label">
            {SETTINGS_COPY.viewProfile.bioLabel}
          </span>
          <span className="settings-meta-value">
            {user?.bio ? user.bio : SETTINGS_COPY.viewProfile.noBio}
          </span>
        </div>
      </div>
    </div>
  );
};

export default ViewProfileView;
