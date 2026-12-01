import React from 'react';

const FormError = ({ message, id, className = '' }) => {
  if (!message) return null;

  return (
    <div
      id={id}
      role="alert"
      className={`form-error-inline ${className}`.trim()}
    >
      <svg
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        aria-hidden="true"
        className="form-error-icon"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <span>{message}</span>
    </div>
  );
};

export default FormError;
