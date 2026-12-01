// Backend base URL (falls back to localhost:5000 if VITE_API_URL is unset)
export const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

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
