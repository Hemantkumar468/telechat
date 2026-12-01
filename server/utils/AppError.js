const ERROR_CODES = {
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  NOT_ALLOWED: 'NOT_ALLOWED',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_TYPE_NOT_ALLOWED: 'FILE_TYPE_NOT_ALLOWED',
  UPLOAD_FAILED: 'UPLOAD_FAILED',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  SERVER_ERROR: 'SERVER_ERROR',
};

const defaultCodeForStatus = (statusCode) => {
  switch (statusCode) {
    case 401:
      return ERROR_CODES.AUTH_REQUIRED;
    case 403:
      return ERROR_CODES.NOT_ALLOWED;
    case 404:
      return ERROR_CODES.NOT_FOUND;
    case 409:
      return ERROR_CODES.CONFLICT;
    case 413:
      return ERROR_CODES.FILE_TOO_LARGE;
    case 429:
      return ERROR_CODES.RATE_LIMITED;
    case 400:
      return ERROR_CODES.VALIDATION_ERROR;
    default:
      return ERROR_CODES.SERVER_ERROR;
  }
};

/**
 * Operational application error with a stable error code and user-friendly message.
 */
class AppError extends Error {
  constructor(message, statusCode = 500, code = defaultCodeForStatus(statusCode)) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = {
  AppError,
  ERROR_CODES,
  defaultCodeForStatus,
};
