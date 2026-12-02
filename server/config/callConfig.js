const crypto = require('crypto');

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

const DEFAULT_TURN_TTL_SECONDS = 3600; // 1 hour temporary lifetime

const getTrimmedEnv = (name) => String(process.env[name] || '').trim();

/**
 * Splits TURN_URL cleanly (supports a single URL or comma-separated list of turn:/turns: URLs).
 */
const parseTurnUrls = () => {
  const raw = getTrimmedEnv('TURN_URL');
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
};

const getTurnTtlSeconds = () => {
  const parsed = Number.parseInt(getTrimmedEnv('TURN_TTL_SECONDS'), 10);
  if (!Number.isFinite(parsed) || parsed < 60 || parsed > 86400) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  return parsed;
};

/**
 * Supports either:
 * 1) Coturn time-limited shared secret (`TURN_SECRET` or `TURN_STATIC_SECRET`) -> HMAC-SHA1 per-user temporary creds
 * 2) Direct TURN credentials (`TURN_USERNAME` + `TURN_CREDENTIAL`) fetched dynamically per call via JWT-protected endpoint
 */
const getTurnConfigState = () => {
  const turnUrls = parseTurnUrls();
  const secret = getTrimmedEnv('TURN_SECRET') || getTrimmedEnv('TURN_STATIC_SECRET');
  const username = getTrimmedEnv('TURN_USERNAME');
  const credential = getTrimmedEnv('TURN_CREDENTIAL');

  const hasUrls = turnUrls.length > 0;
  const hasSecret = Boolean(secret);
  const hasStaticCreds = Boolean(username && credential);

  return {
    turnUrls,
    hasUrls,
    hasSecret,
    hasStaticCreds,
    isConfigured: hasUrls && (hasSecret || hasStaticCreds),
  };
};

const isTurnConfigured = () => getTurnConfigState().isConfigured;

/**
 * Logs TURN readiness at server startup without ever printing URLs, usernames, or credentials.
 */
const logCallStartupStatus = () => {
  const state = getTurnConfigState();
  if (!state.hasUrls) {
    console.warn(
      'WebRTC TURN disabled — missing TURN_URL (calls will fall back to STUN only and may fail across strict mobile/corporate NATs).'
    );
    return;
  }

  if (state.hasSecret) {
    console.log('WebRTC TURN enabled with ephemeral HMAC credentials per call');
    return;
  }

  if (state.hasStaticCreds) {
    console.log('WebRTC TURN enabled with configured TURN_USERNAME / TURN_CREDENTIAL');
    return;
  }

  console.warn(
    'WebRTC TURN incomplete — TURN_URL is set, but both TURN_SECRET and TURN_USERNAME/TURN_CREDENTIAL are missing.'
  );
};

/**
 * Builds the RTCIceServer list for an authenticated caller/callee right before creating a peer connection.
 */
const getIceServersForUser = (userId) => {
  const state = getTurnConfigState();
  const ttlSeconds = getTurnTtlSeconds();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = (nowSeconds + ttlSeconds) * 1000;

  const iceServers = [{ urls: [...DEFAULT_STUN_URLS] }];

  if (!state.isConfigured) {
    return {
      iceServers,
      hasTurn: false,
      credentialType: 'none',
      ttlSeconds,
      expiresAt,
    };
  }

  if (state.hasSecret) {
    const secret = getTrimmedEnv('TURN_SECRET') || getTrimmedEnv('TURN_STATIC_SECRET');
    const expiry = nowSeconds + ttlSeconds;
    const tempUsername = `${expiry}:${userId ? String(userId) : 'telechat'}`;
    const tempCredential = crypto
      .createHmac('sha1', secret)
      .update(tempUsername)
      .digest('base64');

    iceServers.push({
      urls: state.turnUrls,
      username: tempUsername,
      credential: tempCredential,
    });

    return {
      iceServers,
      hasTurn: true,
      credentialType: 'ephemeral',
      ttlSeconds,
      expiresAt,
    };
  }

  iceServers.push({
    urls: state.turnUrls,
    username: getTrimmedEnv('TURN_USERNAME'),
    credential: getTrimmedEnv('TURN_CREDENTIAL'),
  });

  return {
    iceServers,
    hasTurn: true,
    credentialType: 'configured',
    ttlSeconds,
    expiresAt,
  };
};

module.exports = {
  DEFAULT_STUN_URLS,
  isTurnConfigured,
  logCallStartupStatus,
  getIceServersForUser,
};
