import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import Logo from '../components/Logo';
import { FRIENDLY_MESSAGES, getFriendlyLoginError } from '../utils/errorMessages';
import { copyTextWithFallback } from '../utils/shareLink';

const WAKEUP_MAX_WAIT_MS = 60000;
const WAKEUP_RETRY_DELAY_MS = 3000;
const HEALTH_REQUEST_TIMEOUT_MS = 10000;

/**
 * Detects embedded in-app browsers (WhatsApp, Instagram, Facebook, Telegram)
 * where Google Sign-In blocks login with disallowed_useragent.
 */
export const detectInAppBrowser = (userAgent) => {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  return /WhatsApp|Instagram|FBAN|FBAV|FB_IAB|FBIOS|FB4A|Telegram/i.test(ua);
};

const ALLOWED_CHAT_PARAMS = new Set(['channel', 'group', 'user', 'tab', 'callFrom']);

const sanitizeJoinNextPath = (rawNext) => {
  if (typeof rawNext !== 'string') return '';
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '';
  }
  if (/^\/(?:join|channel\/join)\/[A-Za-z0-9_-]{16,64}$/.test(trimmed)) {
    return trimmed;
  }
  if (trimmed === '/profile' || trimmed === '/blocked') {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.origin !== 'http://localhost' || parsed.pathname !== '/chat') {
      return '';
    }
    const cleanParams = new URLSearchParams();
    for (const [key, value] of parsed.searchParams.entries()) {
      if (!ALLOWED_CHAT_PARAMS.has(key)) continue;
      const val = String(value || '').trim();
      if (!val || !/^[a-zA-Z0-9_-]{1,64}$/.test(val)) continue;
      cleanParams.set(key, val);
    }
    const qs = cleanParams.toString();
    return qs ? `/chat?${qs}` : '/chat';
  } catch {
    return '';
  }
};

const Login = () => {
  const { user, loading } = useAuth();
  const { toast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const errorParam = searchParams.get('error');
  const reasonParam = searchParams.get('reason');
  const safeNextPath = sanitizeJoinNextPath(searchParams.get('next'));

  const isInAppBrowser = useMemo(
    () =>
      typeof navigator !== 'undefined'
        ? detectInAppBrowser(navigator.userAgent)
        : false,
    []
  );

  const [wakeStatus, setWakeStatus] = useState(
    isInAppBrowser ? 'blocked_webview' : 'waking'
  ); // 'waking' | 'ready' | 'failed' | 'blocked_webview'
  const [wakeError, setWakeError] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [retrySeed, setRetrySeed] = useState(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isInAppBrowser || (!loading && user)) {
      return undefined;
    }

    let cancelled = false;
    let retryTimer = null;
    let activeController = null;
    let inFlight = false;
    const startedAt = Date.now();

    setWakeStatus('waking');
    setWakeError('');

    const scheduleNextRetry = () => {
      if (retryTimer) clearTimeout(retryTimer);
      const remaining = WAKEUP_MAX_WAIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) {
        if (!cancelled && mountedRef.current) {
          setWakeStatus('failed');
          setWakeError(FRIENDLY_MESSAGES.SERVER_WAKEUP_FAILED);
        }
        return;
      }

      retryTimer = setTimeout(pingServerHealth, Math.min(WAKEUP_RETRY_DELAY_MS, remaining));
    };

    const pingServerHealth = async () => {
      if (cancelled || !mountedRef.current || inFlight) return;

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setWakeStatus('failed');
        setWakeError(FRIENDLY_MESSAGES.OFFLINE);
        return;
      }

      const remaining = WAKEUP_MAX_WAIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) {
        setWakeStatus('failed');
        setWakeError(FRIENDLY_MESSAGES.SERVER_WAKEUP_FAILED);
        return;
      }

      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const requestTimeout = setTimeout(
        () => controller.abort(),
        Math.min(HEALTH_REQUEST_TIMEOUT_MS, remaining)
      );

      try {
        const response = await fetch('/health', {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        });

        const contentType = response.headers.get('content-type') || '';
        if (response.ok && contentType.includes('application/json')) {
          const payload = await response.json();
          if (payload?.status === 'ok') {
            if (!cancelled && mountedRef.current) {
              setWakeStatus('ready');
              setWakeError('');
            }
            return;
          }
        }
      } catch {
        // Retry until 60s timeout is reached
      } finally {
        clearTimeout(requestTimeout);
        inFlight = false;
        if (activeController === controller) {
          activeController = null;
        }
      }

      if (!cancelled && mountedRef.current) {
        scheduleNextRetry();
      }
    };

    pingServerHealth();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (activeController) activeController.abort();
    };
  }, [isInAppBrowser, loading, user, retrySeed]);

  const queryErrorMessage = getFriendlyLoginError({
    errorCode: errorParam,
    reason: reasonParam,
  });

  const activeErrorMessage = queryErrorMessage || wakeError;

  const handleTryAgain = useCallback(() => {
    setCopiedLink(false);
    if (errorParam || reasonParam) {
      setSearchParams(safeNextPath ? { next: safeNextPath } : {}, { replace: true });
    }
    setRetrySeed((prev) => prev + 1);
  }, [errorParam, reasonParam, safeNextPath, setSearchParams]);

  useEffect(() => {
    if (!activeErrorMessage) return;
    toast.error(activeErrorMessage, {
      action: {
        label: 'Try again',
        onClick: handleTryAgain,
      },
    });
  }, [activeErrorMessage, toast, handleTryAgain]);

  const handleCopyLoginLink = useCallback(async () => {
    const loginUrl =
      typeof window !== 'undefined' ? `${window.location.origin}/login` : '/login';
    const result = await copyTextWithFallback(loginUrl);
    if (result.ok) {
      setCopiedLink(true);
      toast.success('Link copied.');
    } else {
      setCopiedLink(false);
      toast.error('Could not copy automatically. Copy the page link from the address bar.');
    }
  }, [toast]);

  // If the user already has a valid session cookie, redirect straight to invite or /chat
  if (!loading && user) {
    return <Navigate to={safeNextPath || '/chat'} replace />;
  }

  const handleGoogleLogin = () => {
    if (isInAppBrowser || wakeStatus !== 'ready') return;
    // Relative same-origin path goes through Vercel rewrites in production (or Vite proxy in dev)
    window.location.href = safeNextPath
      ? `/auth/google?next=${encodeURIComponent(safeNextPath)}`
      : '/auth/google';
  };

  return (
    <div className="screen-center">
      <div className="auth-card">
        <Logo
          size="xl"
          variant="full"
          layout="stacked"
          asHeading
          className="login-brand-logo"
        />

        <p className="auth-subtitle">
          Fast, real-time messaging powered by Google Sign-In. No passwords or phone numbers needed.
        </p>

        {isInAppBrowser && (
          <div className="auth-inapp-banner" role="alert">
            <p>{FRIENDLY_MESSAGES.IN_APP_BROWSER}</p>
            <button
              type="button"
              className="btn-auth-secondary"
              onClick={handleCopyLoginLink}
            >
              {copiedLink ? 'Link copied!' : 'Copy link'}
            </button>
          </div>
        )}

        {!isInAppBrowser && wakeStatus === 'waking' && !activeErrorMessage && (
          <div className="auth-status-banner" role="status" aria-live="polite">
            <span className="auth-spinner" aria-hidden="true" />
            <div className="auth-status-copy">
              <div>{FRIENDLY_MESSAGES.SERVER_WAKING}</div>
              <div className="auth-status-hint">
                This can take up to a minute on the first visit
              </div>
            </div>
          </div>
        )}

        {wakeStatus === 'failed' && !isInAppBrowser ? (
          <button
            type="button"
            className="btn-auth-secondary"
            onClick={handleTryAgain}
          >
            Try again
          </button>
        ) : (
          <button
            type="button"
            className="btn-google"
            onClick={handleGoogleLogin}
            disabled={isInAppBrowser || wakeStatus !== 'ready'}
          >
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
            {wakeStatus === 'waking' && !isInAppBrowser
              ? 'Getting ready...'
              : 'Continue with Google'}
          </button>
        )}
      </div>
    </div>
  );
};

export default Login;
