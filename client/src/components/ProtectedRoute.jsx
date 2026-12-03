import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import Logo from './Logo';

/**
 * Wraps private pages (/chat, /profile, /blocked).
 * Waits for /api/me check to finish before redirecting unauthenticated visitors to /login
 * while preserving the shared target path in ?next= so login returns them right back.
 */
const ProtectedRoute = ({ children }) => {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="screen-center loading-screen">
        <Logo size="lg" variant="full" layout="stacked" className="loading-screen-logo" />
        <div className="spinner" aria-hidden="true" />
        <p className="loading-screen-text">Checking session...</p>
      </div>
    );
  }

  if (!user) {
    const requestedPath = `${location.pathname || ''}${location.search || ''}`;
    const hasMeaningfulNext =
      requestedPath &&
      requestedPath !== '/' &&
      requestedPath !== '/chat' &&
      requestedPath !== '/login';
    const target = hasMeaningfulNext
      ? `/login?next=${encodeURIComponent(requestedPath)}`
      : '/login';
    return <Navigate to={target} replace />;
  }

  return children;
};

export default ProtectedRoute;
