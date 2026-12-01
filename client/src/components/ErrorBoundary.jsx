import React from 'react';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    // Log internally for debugging without exposing technical details to users
    console.error('UI ErrorBoundary caught an error:', error?.message, errorInfo?.componentStack);
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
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
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </div>
            <h1 className="full-page-error-title">
              {FRIENDLY_MESSAGES.PAGE_BROKEN_TITLE}
            </h1>
            <p className="full-page-error-message">
              {FRIENDLY_MESSAGES.PAGE_BROKEN_BODY}
            </p>
            <div className="full-page-error-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={this.handleReload}
              >
                Reload the page
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
