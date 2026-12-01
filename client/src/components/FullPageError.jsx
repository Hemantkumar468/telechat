import React from 'react';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

const FullPageError = ({
  title = FRIENDLY_MESSAGES.PAGE_BROKEN_TITLE,
  message = FRIENDLY_MESSAGES.DEFAULT,
  actionLabel = 'Try again',
  onAction,
  secondaryLabel,
  onSecondary,
}) => {
  return (
    <div className="screen-center">
      <div className="full-page-error-card" role="alert">
        <div className="full-page-error-icon" aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            width="32"
            height="32"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
        </div>
        <h1 className="full-page-error-title">{title}</h1>
        <p className="full-page-error-message">{message}</p>
        <div className="full-page-error-actions">
          {onAction && (
            <button type="button" className="btn-primary" onClick={onAction}>
              {actionLabel}
            </button>
          )}
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              className="btn-secondary"
              onClick={onSecondary}
            >
              {secondaryLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default FullPageError;
