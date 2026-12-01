import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import Logo from './Logo';

/**
 * Wraps private pages (/ and /profile).
 * Waits for /api/me check to finish before redirecting unauthenticated visitors to /login.
 */
const ProtectedRoute = ({ children }) => {
  const { user, loading } = useAuth();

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
    return <Navigate to="/login" replace />;
  }

  return children;
};

export default ProtectedRoute;
