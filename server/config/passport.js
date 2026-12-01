const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const User = require('../models/User');

passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: process.env.GOOGLE_CALLBACK_URL,
      scope: ['profile', 'email'],
      // Enables automatic CSRF "state" generation & verification via express-session
      state: true,
    },
    async (accessToken, refreshToken, profile, done) => {
      try {
        const googleId = profile.id;
        const email =
          profile.emails && profile.emails[0] ? profile.emails[0].value : null;
        const avatar =
          profile.photos && profile.photos[0] ? profile.photos[0].value : '';
        const name =
          profile.displayName || (email ? email.split('@')[0] : 'Google User');

        if (!email) {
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

        // Fallback: if a record with this email exists, link its googleId
        user = await User.findOne({ email });
        if (user) {
          user.googleId = googleId;
          if (!user.avatar && avatar) user.avatar = avatar;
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
        return done(error, null);
      }
    }
  )
);

module.exports = passport;
