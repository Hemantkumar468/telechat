require('dotenv').config({ path: `${__dirname}/.env` });

const REQUIRED_ENV_VARS = [
  'MONGO_URI',
  'JWT_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
];

const missingEnvVars = REQUIRED_ENV_VARS.filter(
  (name) => !String(process.env[name] || '').trim()
);
if (missingEnvVars.length > 0) {
  console.error(
    `Startup error — missing required environment variable(s): ${missingEnvVars.join(', ')}`
  );
  process.exit(1);
}

const http = require('http');
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

const connectDB = require('./config/db');
const { logS3StartupStatus } = require('./config/s3');
const { logCallStartupStatus } = require('./config/callConfig');
const { logPushStartupStatus } = require('./utils/webPush');
const passport = require('./config/passport');
const authRoutes = require('./routes/auth');
const apiRoutes = require('./routes/api');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const { requestTiming } = require('./middleware/requestTiming');
const initializeSocket = require('./socket/socketHandler');
const { startStatusCleanupJob } = require('./jobs/statusCleanupJob');

const app = express();
const server = http.createServer(app);

const isProduction = process.env.NODE_ENV === 'production';
const clientUrl = (process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, '');

if (isProduction) {
  const missingProdConfig = ['CLIENT_URL', 'GOOGLE_CALLBACK_URL'].filter(
    (name) => !String(process.env[name] || '').trim()
  );
  if (missingProdConfig.length > 0) {
    console.warn(
      `Startup warning — missing recommended production environment variable(s): ${missingProdConfig.join(', ')}`
    );
  }
}

// Trust the first reverse proxy (required on Render for secure cookies & rate limiting)
app.set('trust proxy', 1);

// 1. CORS configuration (credentials: true is required for httpOnly cookies)
app.use(
  cors({
    origin: clientUrl,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })
);

// 2. Response Compression, Body/Cookie Parsers & Timing Instrumentation
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: '16kb' }));
app.use(cookieParser());
app.use(requestTiming());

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
      // OAuth state/session cookies must survive the cross-site Google callback in production.
      sameSite: isProduction ? 'none' : 'lax',
      maxAge: 10 * 60 * 1000, // 10 minutes
    },
  })
);

// 4. Initialize Passport (without passport.session())
app.use(passport.initialize());

// 5. Public root & health routes (placed BEFORE auth/API routes, no auth middleware)
app.get('/', (req, res) => {
  res.status(200).send('Server is running');
});

app.get(['/health', '/api/health'], (req, res) => {
  res.status(200).json({
    status: 'ok',
    message: 'Server is running',
    time: new Date().toISOString(),
  });
});

// 6. Basic rate limiting to protect auth and API endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many sign-in attempts. Please wait a few minutes and try again.',
  },
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProduction ? 300 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'You are sending requests too quickly. Please wait a moment and try again.',
  },
});

app.use('/auth', authLimiter);
app.use('/api', apiLimiter);

// 7. Attach Socket.io to the same HTTP server with cookie-compatible CORS
const io = new Server(server, {
  cors: {
    origin: clientUrl,
    credentials: true,
  },
});

// Store io on app so REST routes can emit real-time events
app.set('io', io);
initializeSocket(io);

// 8. Auth & API Routes
app.use('/auth', authRoutes);
app.use('/api', apiRoutes);

// 9. 404 & Central Error Handler (must be registered after all routes)
app.use(notFound);
app.use(errorHandler);

// 10. Connect to MongoDB first, then start the HTTP + Socket.io server
const PORT = process.env.PORT || 5000;

const startServer = async () => {
  logS3StartupStatus();
  logCallStartupStatus();
  logPushStartupStatus();

  try {
    await connectDB();
    console.log('MongoDB connected');
    startStatusCleanupJob();

    server.listen(PORT, () => {
      console.log(`Server is running on port ${PORT}`);
    });
  } catch (error) {
    console.error('MongoDB connection error:', error.message);
    process.exit(1);
  }
};

startServer();
