const express = require('express');
const passport = require('passport');
const jwt = require('jsonwebtoken');

const router = express.Router();

const getClientUrl = () => process.env.CLIENT_URL || 'http://localhost:5173';

/**
 * Shared cookie configuration used when setting AND clearing the JWT cookie.
 * Browsers require matching path, sameSite, and secure flags to clear a cookie.
 */
const getTokenCookieOptions = () => {
  const isProduction = process.env.NODE_ENV === 'production';

  return {
    httpOnly: true, // Prevents JavaScript (XSS) from reading the JWT
    secure: isProduction, // Must be true over HTTPS in production
    // 'none' allows cross-domain cookies in production; 'lax' works on localhost
    sameSite: isProduction ? process.env.COOKIE_SAMESITE || 'none' : 'lax',
    path: '/',
  };
};

// @route   GET /auth/google
// @desc    Redirects the user to Google's OAuth 2.0 consent screen
router.get(
  '/google',
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    session: false,
  })
);

// @route   GET /auth/google/callback
// @desc    Handles Google's redirect, verifies CSRF state, issues JWT in httpOnly cookie
router.get(
  '/google/callback',
  passport.authenticate('google', {
    session: false,
    failureRedirect: `${getClientUrl()}/login?error=oauth_failed`,
  }),
  (req, res) => {
    // Sign a JWT containing only the user's MongoDB ID
    const token = jwt.sign({ id: req.user._id }, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    });

    // Store JWT strictly in an httpOnly cookie (never in URL query params or localStorage)
    res.cookie('token', token, {
      ...getTokenCookieOptions(),
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });

    // Clean up the temporary express-session used only for OAuth CSRF state check
    if (req.session) {
      const isProduction = process.env.NODE_ENV === 'production';
      req.session.destroy(() => {
        res.clearCookie('connect.sid', {
          path: '/',
          httpOnly: true,
          secure: isProduction,
          sameSite: 'lax',
        });
        res.redirect(`${getClientUrl()}/chat`);
      });
    } else {
      res.redirect(`${getClientUrl()}/chat`);
    }
  }
);

// @route   POST /auth/logout
// @desc    Clears the JWT httpOnly cookie to log the user out
router.post('/logout', (req, res) => {
  res.clearCookie('token', getTokenCookieOptions());
  res.status(200).json({
    success: true,
    message: 'Logged out successfully',
  });
});

module.exports = router;
