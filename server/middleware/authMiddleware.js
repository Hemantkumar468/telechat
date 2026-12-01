const jwt = require('jsonwebtoken');
const User = require('../models/User');

/**
 * Shared helper used by both Express routes and Socket.io handshake middleware.
 * Verifies a JWT string and loads the corresponding User document from MongoDB.
 * Throws an Error with statusCode = 401 if the token is missing, invalid, or expired.
 */
const verifyTokenAndGetUser = async (token) => {
  if (!token) {
    const error = new Error('Not authorized, no token provided');
    error.statusCode = 401;
    throw error;
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (jwtError) {
    const error = new Error('Not authorized, invalid or expired token');
    error.statusCode = 401;
    throw error;
  }

  const user = await User.findById(decoded.id).select('-__v');
  if (!user) {
    const error = new Error('Not authorized, user no longer exists');
    error.statusCode = 401;
    throw error;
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
        message: error.message,
      });
    }
    // Forward unexpected database or server errors to errorHandler
    next(error);
  }
};

module.exports = { protect, verifyTokenAndGetUser };
