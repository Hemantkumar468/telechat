require('dotenv').config({ path: `${__dirname}/.env` });
const http = require('http');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

const connectDB = require('./config/db');
const passport = require('./config/passport');
const authRoutes = require('./routes/auth');
const apiRoutes = require('./routes/api');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const initializeSocket = require('./socket/socketHandler');

const app = express();
const httpServer = http.createServer(app);

const isProduction = process.env.NODE_ENV === 'production';
const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';

// Trust the first reverse proxy in production so secure cookies work properly
if (isProduction) {
  app.set('trust proxy', 1);
}

// 1. CORS configuration (credentials: true is required for httpOnly cookies)
app.use(
  cors({
    origin: clientUrl,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })
);

// 2. Body & Cookie Parsers
app.use(express.json({ limit: '16kb' }));
app.use(cookieParser());

// 3. Temporary session middleware used ONLY by Passport to store & verify
//    the OAuth 2.0 CSRF "state" parameter between /auth/google and /auth/google/callback.
//    Logged-in user authentication uses stateless JWT cookies, not Express sessions.
app.use(
  session({
    secret: process.env.SESSION_SECRET || process.env.JWT_SECRET || 'dev_oauth_state_secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax', // Required for top-level OAuth redirect back from Google
      maxAge: 10 * 60 * 1000, // 10 minutes
    },
  })
);

// 4. Initialize Passport (without passport.session())
app.use(passport.initialize());

// 5. Basic rate limiting to protect auth and API endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many auth requests, please try again later.' },
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProduction ? 300 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many API requests, please slow down.' },
});

app.use('/auth', authLimiter);
app.use('/api', apiLimiter);

// 6. Attach Socket.io to the same HTTP server with cookie-compatible CORS
const io = new Server(httpServer, {
  cors: {
    origin: clientUrl,
    credentials: true,
  },
});

// Store io on app so REST routes (e.g., PATCH /api/messages/seen/:userId) can emit events
app.set('io', io);
initializeSocket(io);

// 7. Routes
app.get('/health', (req, res) => {
  res.status(200).json({ success: true, status: 'ok' });
});

app.use('/auth', authRoutes);
app.use('/api', apiRoutes);

// 8. 404 & Central Error Handler (must be registered after all routes)
app.use(notFound);
app.use(errorHandler);

// 9. Connect to MongoDB and start the shared HTTP + Socket.io server
const PORT = process.env.PORT || 5000;

const startServer = async () => {
  if (!process.env.JWT_SECRET) {
    console.error('Missing JWT_SECRET in .env file.');
    process.exit(1);
  }
  if (!process.env.MONGO_URI) {
    console.error('Missing MONGO_URI in .env file.');
    process.exit(1);
  }

  await connectDB();

  httpServer.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT} (${process.env.NODE_ENV || 'development'})`);
  });
};

startServer();
