import React, { useEffect, useRef } from 'react';
import { SETTINGS_COPY } from '../../utils/settingsCopy';
import { trapTabKey } from '../../utils/focusTrap';

const LogoutConfirmDialog = ({
  isOpen,
  isLoggingOut,
  onCancel,
  onConfirm,
}) => {
  const dialogRef = useRef(null);
  const cancelBtnRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;

    cancelBtnRef.current?.focus();

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        if (!isLoggingOut) onCancel();
        return;
      }
      trapTabKey(event, dialogRef.current);
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, isLoggingOut, onCancel]);

  if (!isOpen) return null;

  return (
    <div
      className="settings-dialog-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isLoggingOut) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="settings-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="logout-dialog-title"
        aria-describedby="logout-dialog-body"
      >
        <h2 id="logout-dialog-title" className="settings-dialog-title">
          {SETTINGS_COPY.logoutDialog.title}
        </h2>
        <p id="logout-dialog-body" className="settings-dialog-body">
          {SETTINGS_COPY.logoutDialog.body}
        </p>

        <div className="settings-dialog-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn-secondary settings-dialog-btn"
            onClick={onCancel}
            disabled={isLoggingOut}
          >
            {SETTINGS_COPY.logoutDialog.cancelBtn}
          </button>
          <button
            type="button"
            className="btn-danger settings-dialog-btn"
            onClick={onConfirm}
            disabled={isLoggingOut}
          >
            {isLoggingOut
              ? SETTINGS_COPY.logoutDialog.confirmingBtn
              : SETTINGS_COPY.logoutDialog.confirmBtn}
          </button>
        </div>
      </div>
    </div>
  );
};

export default LogoutConfirmDialog;
