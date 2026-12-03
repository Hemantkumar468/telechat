const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { AppError, ERROR_CODES } = require('../utils/AppError');

/**
 * Shared helper used by both Express routes and Socket.io handshake middleware.
 * Verifies a JWT string and loads the corresponding User document from MongoDB.
 */
const verifyTokenAndGetUser = async (token, { expectedPurpose = null } = {}) => {
  if (!token) {
    throw new AppError(
      'Please sign in to continue.',
      401,
      ERROR_CODES.AUTH_REQUIRED
    );
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (jwtError) {
    throw new AppError(
      'Your session has ended. Please sign in again.',
      401,
      ERROR_CODES.AUTH_REQUIRED
    );
  }

  // Enforce purpose separation so short-lived socket tokens cannot access HTTP routes
  if (expectedPurpose) {
    if (decoded.purpose !== expectedPurpose) {
      throw new AppError(
        'Your session has ended. Please sign in again.',
        401,
        ERROR_CODES.AUTH_REQUIRED
      );
    }
  } else if (decoded.purpose) {
    throw new AppError(
      'Your session has ended. Please sign in again.',
      401,
      ERROR_CODES.AUTH_REQUIRED
    );
  }

  const userQuery = User.findById(decoded.id).select('-__v');
  const user =
    typeof userQuery?.lean === 'function' ? await userQuery.lean() : await userQuery;
  if (!user) {
    throw new AppError(
      'Your session has ended. Please sign in again.',
      401,
      ERROR_CODES.AUTH_REQUIRED
    );
  }

  return user;
};

/**
 * Express middleware to protect private HTTP routes.
 * Reads the JWT from the httpOnly "token" cookie and attaches req.user.
 */
const protect = async (req, res, next) => {
  try {
    const token = req.cookies?.token;
    req.user = await verifyTokenAndGetUser(token);
    next();
  } catch (error) {
    if (error.statusCode === 401) {
      return res.status(401).json({
        success: false,
        code: ERROR_CODES.AUTH_REQUIRED,
        message: error.message,
      });
    }
    // Forward unexpected database or server errors to errorHandler
    next(error);
  }
};

/**
 * Optional auth middleware for semi-public preview routes (attaches req.user if signed in, or null).
 */
const optionalProtect = async (req, res, next) => {
  const token = req.cookies?.token;
  if (!token) {
    req.user = null;
    return next();
  }
  try {
    req.user = await verifyTokenAndGetUser(token);
  } catch {
    req.user = null;
  }
  return next();
};

module.exports = { protect, optionalProtect, verifyTokenAndGetUser };
