const crypto = require('crypto');

const STATE_COOKIE_NAME = 'oauth_state';
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const getStateSecret = () =>
  process.env.SESSION_SECRET || process.env.JWT_SECRET || 'dev_oauth_state_secret';

const signPayload = (nonce, issuedAt) =>
  crypto
    .createHmac('sha256', getStateSecret())
    .update(`${nonce}.${issuedAt}`)
    .digest('hex');

const safeEqual = (a, b) => {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Custom Passport OAuth2 state store using an HMAC-signed token + secure state cookie.
 * Works reliably behind Render's proxy and across restarts without MemoryStore loss.
 */
const oauthStateStore = {
  store(req, callback) {
    try {
      const nonce = crypto.randomBytes(24).toString('hex');
      const issuedAt = Date.now();
      const sig = signPayload(nonce, issuedAt);
      const state = `${nonce}.${issuedAt}.${sig}`;

      const isProduction = process.env.NODE_ENV === 'production';

      // Lax works locally; production uses None for the cross-site Google callback.
      if (req.res) {
        req.res.cookie(STATE_COOKIE_NAME, nonce, {
          httpOnly: true,
          secure: isProduction,
          sameSite: isProduction ? 'none' : 'lax',
          path: '/',
          maxAge: STATE_TTL_MS,
        });
      }

      if (req.session) {
        req.session.oauthNonce = nonce;
      }

      return callback(null, state);
    } catch (error) {
      return callback(error);
    }
  },

  verify(req, providedState, callback) {
    try {
      if (typeof providedState !== 'string' || !providedState) {
        return callback(null, false, { message: 'Missing authorization request state.' });
      }

      const parts = providedState.split('.');
      if (parts.length !== 3) {
        return callback(null, false, { message: 'Malformed authorization request state.' });
      }

      const [nonce, issuedAtStr, sig] = parts;
      const issuedAt = Number(issuedAtStr);
      if (!nonce || !Number.isFinite(issuedAt)) {
        return callback(null, false, { message: 'Invalid authorization request state.' });
      }

      if (Date.now() - issuedAt > STATE_TTL_MS) {
        return callback(null, false, { message: 'Authorization request state expired.' });
      }

      const expectedSig = signPayload(nonce, issuedAtStr);
      if (!safeEqual(sig, expectedSig)) {
        return callback(null, false, { message: 'Invalid authorization request state signature.' });
      }

      // Bind state to this browser via the cookie (or session fallback)
      const cookieNonce = req.cookies?.[STATE_COOKIE_NAME];
      const sessionNonce = req.session?.oauthNonce;

      if (req.res) {
        req.res.clearCookie(STATE_COOKIE_NAME, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
          path: '/',
        });
      }
      if (req.session?.oauthNonce) {
        delete req.session.oauthNonce;
      }

      if (cookieNonce && !safeEqual(cookieNonce, nonce)) {
        return callback(null, false, { message: 'OAuth state cookie mismatch.' });
      }

      if (!cookieNonce && sessionNonce && !safeEqual(sessionNonce, nonce)) {
        return callback(null, false, { message: 'OAuth state session mismatch.' });
      }

      if (!cookieNonce && !sessionNonce) {
        return callback(null, false, {
          message: 'Missing OAuth state cookie (cookies blocked or cleared during Google login).',
        });
      }

      return callback(null, true);
    } catch (error) {
      return callback(error);
    }
  },
};

module.exports = oauthStateStore;
