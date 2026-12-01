/**
 * Single translation-ready dictionary for all user-facing error and status messages.
 * Keeping every friendly string here makes future translations (e.g., Hindi) simple.
 */

export const ERROR_CODES = {
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  NOT_ALLOWED: 'NOT_ALLOWED',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_TYPE_NOT_ALLOWED: 'FILE_TYPE_NOT_ALLOWED',
  UPLOAD_FAILED: 'UPLOAD_FAILED',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  SERVER_ERROR: 'SERVER_ERROR',
};

export const FRIENDLY_MESSAGES = {
  DEFAULT: 'Something went wrong. Please try again.',

  // Backend error codes
  AUTH_REQUIRED: 'Your session has ended. Please sign in again.',
  NOT_ALLOWED: 'You cannot do this action.',
  USER_NOT_FOUND: 'This person could not be found.',
  NOT_FOUND: 'We could not find what you are looking for.',
  FILE_TOO_LARGE: 'This file is too large. Please pick a smaller one.',
  FILE_TYPE_NOT_ALLOWED: 'This file type is not supported.',
  USERNAME_TAKEN: 'That username is already taken. Try another one.',
  CONFLICT: 'This already exists. Please refresh and check.',
  RATE_LIMITED: 'You are going too fast. Please wait a moment and try again.',
  VALIDATION_ERROR: 'Please check what you entered and try again.',
  SERVER_ERROR: 'Something went wrong on our side. Please try again soon.',

  // Connectivity and timeouts
  OFFLINE: 'You are offline. Check your internet connection.',
  NETWORK_ERROR: 'Cannot reach the server right now. Please try again.',
  TIMEOUT: 'This is taking too long. Check your connection and try again.',
  SOCKET_RECONNECTING: 'Reconnecting...',
  SOCKET_DISCONNECTED: 'Connection lost. Trying to reconnect...',

  // Auth / login states
  OAUTH_FAILED: 'Could not sign you in with Google. Please try again.',
  OAUTH_CANCELLED: 'Sign-in was cancelled. Tap Try again to restart.',
  SESSION_ENDED: 'Your session has ended. Please sign in again.',
  SERVER_WAKING: 'Waking up the server, please wait...',
  SERVER_WAKEUP_FAILED: 'Could not connect right now. Please check your internet and tap Try again.',
  IN_APP_BROWSER: 'Please open this link in Chrome or Safari to sign in with Google.',

  // Messaging, uploads & voice recording
  MESSAGE_NOT_SENT: 'Message not sent. Tap Retry to send it again.',
  UPLOAD_FAILED: 'Could not upload this file. Please try again.',
  UPLOAD_CANCELLED: 'Upload cancelled.',
  FILE_UNAVAILABLE: 'File unavailable',
  MIC_PERMISSION_DENIED:
    'Microphone permission is off. Allow mic access in your browser settings.',
  MIC_NOT_FOUND: 'No microphone was found on this device.',
  MIC_UNSUPPORTED: 'Voice recording is not supported in this browser.',
  RECORDING_FAILED: 'Could not start recording. Please close other mic apps and try again.',
  RECORDING_EMPTY: 'The recording was too short. Hold and speak a little longer.',
  AUDIO_PLAYBACK_FAILED: 'This voice message could not be played.',

  // Full-page / fallback UI
  PAGE_BROKEN_TITLE: 'Oops! Something broke.',
  PAGE_BROKEN_BODY: 'Please reload the page to get back to your chats.',
  PAGE_NOT_FOUND_TITLE: 'Page not found',
  PAGE_NOT_FOUND_BODY: 'This page does not exist or may have moved.',
  LOAD_CHATS_FAILED: 'Could not load your chats. Check your internet and try again.',
  LOAD_MESSAGES_FAILED: 'Could not load earlier messages. Please try again.',
};

const HTTP_STATUS_MAP = {
  400: FRIENDLY_MESSAGES.VALIDATION_ERROR,
  401: FRIENDLY_MESSAGES.AUTH_REQUIRED,
  403: FRIENDLY_MESSAGES.NOT_ALLOWED,
  404: FRIENDLY_MESSAGES.NOT_FOUND,
  409: FRIENDLY_MESSAGES.CONFLICT,
  413: FRIENDLY_MESSAGES.FILE_TOO_LARGE,
  429: FRIENDLY_MESSAGES.RATE_LIMITED,
  500: FRIENDLY_MESSAGES.SERVER_ERROR,
  502: FRIENDLY_MESSAGES.SERVER_ERROR,
  503: FRIENDLY_MESSAGES.SERVER_ERROR,
  504: FRIENDLY_MESSAGES.TIMEOUT,
};

const TECHNICAL_PATTERNS = [
  /error\s*\d{3}/i,
  /\bhttp\s*\d{3}\b/i,
  /\boauth\b/i,
  /\bjwt\b/i,
  /\bcookie\b/i,
  /\bcors\b/i,
  /\bundefined\b/i,
  /\bnull\b/i,
  /\beconnrefused\b|\benotfound\b|\beconnaborted\b|\berr_network\b/i,
  /network error/i,
  /timeout of \d+ms/i,
  /failed to fetch/i,
  /unexpected token/i,
  /cast to objectid/i,
  /mongo|mongoose|cloudinary|\.env|accessdenied|nosuchkey|signaturedoesnotmatch|s3client/i,
  /at\s+\S+\s*\(/i, // stack frame lines
  /\/routes\/|\/middleware\/|\\server\\/i,
];

/**
 * Guards against leaking raw stack traces or technical jargon to non-technical users.
 */
export const isTechnicalMessage = (text) => {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 220) return true;
  return TECHNICAL_PATTERNS.some((pattern) => pattern.test(trimmed));
};

/**
 * Resolves a friendly user-facing message from an Axios error, server payload,
 * Socket.io ack object, or raw Error object.
 */
export const getFriendlyErrorMessage = (
  error,
  fallback = FRIENDLY_MESSAGES.DEFAULT
) => {
  if (!error) return fallback;

  if (typeof error === 'string') {
    if (FRIENDLY_MESSAGES[error]) return FRIENDLY_MESSAGES[error];
    return isTechnicalMessage(error) ? fallback : error.trim();
  }

  // Offline check first when browser reports no internet
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return FRIENDLY_MESSAGES.OFFLINE;
  }

  // Axios timeout / network failure
  if (error.code === 'ECONNABORTED' || error.isTimeout) {
    return FRIENDLY_MESSAGES.TIMEOUT;
  }
  if (error.code === 'ERR_NETWORK' || error.isOffline) {
    return FRIENDLY_MESSAGES.OFFLINE;
  }

  const responseData = error.response?.data || error.data || error;
  const serverCode = responseData?.code || error.code;
  const serverMessage = responseData?.message;
  const status = error.response?.status || error.status || error.statusCode;

  if (serverMessage && !isTechnicalMessage(serverMessage)) {
    return serverMessage.trim();
  }

  if (serverCode && FRIENDLY_MESSAGES[serverCode]) {
    return FRIENDLY_MESSAGES[serverCode];
  }

  if (status && HTTP_STATUS_MAP[status]) {
    return HTTP_STATUS_MAP[status];
  }

  if (error.message && !isTechnicalMessage(error.message)) {
    return error.message.trim();
  }

  return fallback;
};

/**
 * Maps OAuth query string codes on /login?error=... or /login?reason=...
 */
export const getFriendlyLoginError = ({ errorCode, reason }) => {
  if (reason === 'session_ended') {
    return FRIENDLY_MESSAGES.SESSION_ENDED;
  }
  if (!errorCode && reason) {
    return FRIENDLY_MESSAGES.OAUTH_FAILED;
  }
  if (!errorCode) return '';
  if (errorCode === 'access_denied' || errorCode === 'oauth_cancelled') {
    return FRIENDLY_MESSAGES.OAUTH_CANCELLED;
  }
  if (errorCode === 'session_ended' || errorCode === 'unauthorized') {
    return FRIENDLY_MESSAGES.SESSION_ENDED;
  }
  if (errorCode === 'offline') {
    return FRIENDLY_MESSAGES.OFFLINE;
  }
  return FRIENDLY_MESSAGES.OAUTH_FAILED;
};
