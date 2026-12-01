// Backend base URL for REST, uploads, OAuth and Socket.io.
// Set VITE_API_URL at build time (e.g. in the Netlify dashboard). The localhost
// fallback is only used during local development (`npm run dev`).
const rawApiUrl =
  import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:5000' : '');

if (!rawApiUrl && import.meta.env.PROD) {
  console.error('VITE_API_URL is not set. Set it in your Netlify environment variables and redeploy.');
}

export const API_URL = rawApiUrl.replace(/\/+$/, '');

/**
 * Shared fetch wrapper that always includes httpOnly cookies via credentials: 'include'.
 * Throws an Error with `status` attached if the server responds with a non-2xx status.
 */
export const apiFetch = async (path, options = {}) => {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    credentials: 'include', // Essential for sending/receiving the httpOnly JWT cookie
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.message || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }

  return data;
};
