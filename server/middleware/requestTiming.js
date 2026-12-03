const SLOW_REQUEST_MS = Math.max(
  1,
  Number.parseInt(process.env.SLOW_REQUEST_MS || '200', 10) || 200
);

/**
 * Replaces raw ObjectIds and invite/share tokens in fallback paths with safe placeholders
 * so timing logs never expose tokens, user IDs, query params, bodies, or secrets.
 */
const sanitizeTimingPath = (rawPath = '/') => {
  const pathOnly = String(rawPath || '/').split('?')[0];
  return pathOnly
    .replace(/\/[a-f0-9]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/invite\/[A-Za-z0-9_-]{12,80}(?=\/|$)/g, '/invite/:token')
    .replace(/\/[A-Za-z0-9_-]{20,80}(?=\/|$)/g, '/:token');
};

const resolveRouteLabel = (req) => {
  const base = req.baseUrl || '';
  if (req.route?.path) {
    const routePath = Array.isArray(req.route.path)
      ? req.route.path[0]
      : req.route.path;
    return `${base}${routePath === '/' && base ? '' : routePath}` || '/';
  }
  return sanitizeTimingPath(`${base}${req.path || '/'}`);
};

/**
 * Lightweight request timing middleware that logs only method, normalized route,
 * HTTP status code, and elapsed milliseconds (never headers, cookies, bodies, or tokens).
 */
const requestTiming = (options = {}) => {
  const slowMs = Number.isFinite(options.slowMs) ? options.slowMs : SLOW_REQUEST_MS;
  const logAll =
    options.logAll ??
    (process.env.REQUEST_TIMING === 'true' || process.env.NODE_ENV !== 'production');
  const logger = options.logger || console.log;

  return (req, res, next) => {
    const startedAtNs = process.hrtime.bigint();
    let logged = false;

    const recordTiming = () => {
      if (logged) return;
      logged = true;

      const elapsedMs = Number(process.hrtime.bigint() - startedAtNs) / 1e6;
      const roundedMs = Math.round(elapsedMs * 10) / 10;

      if (!logAll && roundedMs < slowMs) {
        return;
      }

      const routeLabel = resolveRouteLabel(req);
      const level = roundedMs >= slowMs ? 'slow' : 'ok';
      logger(
        `[timing] level=${level} method=${req.method} route=${routeLabel} status=${res.statusCode} durationMs=${roundedMs}`
      );
    };

    res.on('finish', recordTiming);
    res.on('close', recordTiming);
    next();
  };
};

module.exports = {
  requestTiming,
  sanitizeTimingPath,
  resolveRouteLabel,
};
