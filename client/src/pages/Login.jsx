import React from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { API_URL } from '../utils/api';
import FormError from '../components/FormError';
import { getFriendlyLoginError } from '../utils/errorMessages';

const Login = () => {
  const { user, loading } = useAuth();
  const [searchParams] = useSearchParams();
  const errorParam = searchParams.get('error');
  const reasonParam = searchParams.get('reason');
  const loginMessage = getFriendlyLoginError({
    errorCode: errorParam,
    reason: reasonParam,
  });

  // If the user already has a valid session cookie, redirect straight to /chat
  if (!loading && user) {
    return <Navigate to="/chat" replace />;
  }

  const handleGoogleLogin = () => {
    // Full browser redirect to initiate Google OAuth 2.0 Authorization Code Flow
    window.location.href = `${API_URL}/auth/google`;
  };

  return (
    <div className="screen-center">
      <div className="auth-card">
        <div className="brand-icon" aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none">
            <path
              d="M21.94 3.47a1 1 0 0 0-1.08-.17L2.63 10.6a1 1 0 0 0 .06 1.88l4.7 1.65 1.79 5.5a1 1 0 0 0 1.66.4l2.63-2.66 4.46 3.31a1 1 0 0 0 1.57-.61l2.7-15.48a1 1 0 0 0-.26-.88ZM9.65 14.37l-.74 3.1-1.08-3.32 9.45-6.66-7.63 6.88Z"
              fill="#ffffff"
            />
          </svg>
        </div>

        <h1 className="auth-title">TeleChat</h1>
        <p className="auth-subtitle">
          Fast, real-time messaging powered by Google Sign-In. No passwords or phone numbers needed.
        </p>

        <FormError message={loginMessage} className="auth-inline-error" />

        <button type="button" className="btn-google" onClick={handleGoogleLogin}>
          <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="#EA4335"
              d="M12 5c1.6 0 3 .6 4.1 1.7l3.1-3.1C17.3 1.8 14.8 1 12 1 7.5 1 3.7 3.6 1.9 7.3l3.7 2.9C6.5 7.4 9 5 12 5z"
            />
            <path
              fill="#4285F4"
              d="M23.5 12.3c0-.8-.1-1.7-.2-2.3H12v4.6h6.5c-.3 1.5-1.1 2.8-2.4 3.7l3.7 2.9c2.2-2 3.7-5 3.7-8.9z"
            />
            <path
              fill="#FBBC05"
              d="M5.6 14.8c-.2-.7-.4-1.5-.4-2.3s.2-1.6.4-2.3L1.9 7.3C.7 9.7 0 12.3 0 15.2s.7 5.5 1.9 7.9l3.7-2.9z"
            />
            <path
              fill="#34A853"
              d="M12 23.5c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3 0-5.5-2.4-6.4-5.2L1.9 16.5C3.7 20.2 7.5 23.5 12 23.5z"
            />
          </svg>
          Continue with Google
        </button>
      </div>
    </div>
  );
};

export default Login;
