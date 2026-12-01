const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const User = require('../models/User');
const oauthStateStore = require('../utils/oauthStateStore');

passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: process.env.GOOGLE_CALLBACK_URL || '/auth/google/callback',
      scope: ['profile', 'email'],
      proxy: true, // Trust Render/Netlify reverse proxy headers
      // Use HMAC-signed + sameSite:'lax' state store for CSRF protection
      store: oauthStateStore,
    },
    async (accessToken, refreshToken, profile, done) => {
      try {
        const googleId = profile?.id;
        const rawEmail =
          profile?.emails && profile.emails[0] ? profile.emails[0].value : null;
        const email = rawEmail ? rawEmail.trim().toLowerCase() : null;
        const avatar =
          profile?.photos && profile.photos[0] ? profile.photos[0].value : '';
        const name =
          profile?.displayName || (email ? email.split('@')[0] : 'Google User');

        if (!email) {
          console.error('[Passport GoogleStrategy Error] Google profile returned no email', {
            googleId,
          });
          return done(
            new Error('Google account did not return an email address.'),
            null
          );
        }

        // 1. On later logins, find the existing user by googleId
        let user = await User.findOne({ googleId });

        if (user) {
          return done(null, user);
        }

        // Fallback: if a record with this normalized email exists, link its googleId
        user = await User.findOne({ email });
        if (user) {
          user.googleId = googleId;
          if (!user.avatar && !user.avatarKey && avatar) user.avatar = avatar;
          await user.save();
          return done(null, user);
        }

        // 2. On first login, create a new User
        user = await User.create({
          name,
          email,
          avatar,
          googleId,
        });

        return done(null, user);
      } catch (error) {
        console.error('[Passport GoogleStrategy Error]', {
          name: error?.name,
          code: error?.code,
          message: error?.message,
        });
        return done(error, null);
      }
    }
  )
);

module.exports = passport;
