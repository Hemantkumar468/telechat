const { AppError, ERROR_CODES, defaultCodeForStatus } = require('../utils/AppError');

/**
 * Handles requests to undefined API routes and forwards a friendly 404 AppError.
 */
const notFound = (req, res, next) => {
  next(
    new AppError(
      'We could not find what you are looking for.',
      404,
      ERROR_CODES.NOT_FOUND
    )
  );
};

/**
 * Central Express error-handling middleware.
 * Always returns { success: false, code, message } and never exposes
 * stack traces, MongoDB internals, file paths, or secrets to the client.
 */
const errorHandler = (err, req, res, next) => {
  // Log real error safely on the server only (never log cookies, bodies, or secrets)
  console.error('[Server Error]', {
    method: req.method,
    path: req.originalUrl,
    name: err?.name,
    code: err?.code,
    statusCode: err?.statusCode,
    message: err?.message,
  });

  let statusCode = 500;
  let code = ERROR_CODES.SERVER_ERROR;
  let message = 'Something went wrong on our side. Please try again in a moment.';

  if (err instanceof AppError || err?.isOperational) {
    statusCode = err.statusCode || 400;
    code = err.code || defaultCodeForStatus(statusCode);
    message = err.message;
  } else if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    statusCode = 400;
    code = ERROR_CODES.VALIDATION_ERROR;
    message = 'Something in your request looked broken. Please try again.';
  } else if (err?.name === 'CastError') {
    statusCode = 400;
    code = ERROR_CODES.VALIDATION_ERROR;
    message = 'That request looks invalid. Please refresh and try again.';
  } else if (err?.name === 'ValidationError') {
    statusCode = 400;
    code = ERROR_CODES.VALIDATION_ERROR;
    message = 'Please check what you entered and try again.';
  } else if (err?.code === 11000) {
    statusCode = 409;
    const isUsernameDup =
      (err.keyValue && Object.prototype.hasOwnProperty.call(err.keyValue, 'username')) ||
      (err.keyPattern && Object.prototype.hasOwnProperty.call(err.keyPattern, 'username'));
    if (isUsernameDup) {
      code = ERROR_CODES.USERNAME_TAKEN;
      message = 'That username is already taken. Please choose another one.';
    } else {
      code = ERROR_CODES.CONFLICT;
      message = 'This item already exists.';
    }
  } else if (err?.name === 'JsonWebTokenError' || err?.name === 'TokenExpiredError') {
    statusCode = 401;
    code = ERROR_CODES.AUTH_REQUIRED;
    message = 'Your session has ended. Please sign in again.';
  } else if (err?.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      statusCode = 413;
      code = ERROR_CODES.FILE_TOO_LARGE;
      message = 'This file is too large. Please pick a smaller file.';
    } else {
      statusCode = 400;
      code = ERROR_CODES.VALIDATION_ERROR;
      message = 'Could not read that file. Please try choosing it again.';
    }
  } else if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
    statusCode = err.statusCode;
    code = err.code || defaultCodeForStatus(statusCode);
    message = 'Please check your request and try again.';
  }

  res.status(statusCode).json({
    success: false,
    code,
    message,
  });
};

module.exports = { notFound, errorHandler };
