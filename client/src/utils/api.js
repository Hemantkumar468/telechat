import axios from 'axios';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from './errorMessages';

// All HTTP requests (/api/*, /auth/*, /health) use relative same-origin paths so they go through
// Netlify _redirects in production and Vite's dev proxy locally, avoiding third-party cookie issues.
export const API_URL = '';

// Socket.io connects directly to the backend because Netlify redirects do not proxy WebSockets.
const rawSocketUrl =
  import.meta.env.VITE_SOCKET_URL ||
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:5000' : '');

if (!rawSocketUrl && import.meta.env.PROD) {
  console.error(
    'VITE_SOCKET_URL is not set. Set it in your Netlify environment variables to enable live messaging.'
  );
}

export const SOCKET_URL = rawSocketUrl.replace(/\/+$/, '');

let redirectingForSessionEnd = false;

export const handleSessionEnded = () => {
  if (typeof window === 'undefined') return;
  if (window.location.pathname === '/login') return;
  if (redirectingForSessionEnd) return;

  redirectingForSessionEnd = true;
  window.location.assign('/login?reason=session_ended');
};

export const apiClient = axios.create({
  baseURL: '',
  withCredentials: true, // Essential for sending/receiving the same-origin httpOnly JWT cookie
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
});

apiClient.interceptors.request.use((config) => {
  if (typeof FormData !== 'undefined' && config.data instanceof FormData && config.headers) {
    delete config.headers['Content-Type'];
  }
  return config;
});

apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    const skipAuthRedirect = Boolean(error?.config?.skipAuthRedirect);

    if (status === 401 && !skipAuthRedirect) {
      handleSessionEnded();
    }

    const friendlyMessage = getFriendlyErrorMessage(
      error,
      status === 401 ? FRIENDLY_MESSAGES.SESSION_ENDED : FRIENDLY_MESSAGES.DEFAULT
    );

    const normalizedError = new Error(friendlyMessage);
    normalizedError.status = status;
    normalizedError.code = error?.response?.data?.code || error?.code;
    normalizedError.response = error?.response;
    normalizedError.isOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? true
        : error?.code === 'ERR_NETWORK';
    normalizedError.isTimeout = error?.code === 'ECONNABORTED';
    normalizedError.originalError = error;

    return Promise.reject(normalizedError);
  }
);

/**
 * Shared Axios-backed request helper with httpOnly JWT cookies and friendly errors.
 */
export const apiFetch = async (path, options = {}) => {
  const {
    method = 'GET',
    body,
    headers,
    skipAuthRedirect = false,
    timeout,
    signal,
  } = options;

  let data = body;
  if (
    typeof body === 'string' &&
    (!headers ||
      !headers['Content-Type'] ||
      headers['Content-Type'].includes('application/json'))
  ) {
    try {
      data = JSON.parse(body);
    } catch {
      data = body;
    }
  }

  const response = await apiClient.request({
    url: path,
    method,
    data,
    headers,
    skipAuthRedirect,
    timeout,
    signal,
  });

  return response.data;
};
