/**
 * Safe user display-name and avatar-initial helpers so users with missing/null names
 * always show an email prefix, username, or "Unknown user" instead of "?" or crashing.
 */

export const getUserDisplayName = (entity, emptyFallback = 'Unknown user') => {
  if (!entity || typeof entity !== 'object') return emptyFallback;

  const rawName = typeof entity.name === 'string' ? entity.name.trim() : '';
  if (rawName) return rawName;

  const rawEmail = typeof entity.email === 'string' ? entity.email.trim() : '';
  if (rawEmail && rawEmail.includes('@')) {
    const prefix = rawEmail.split('@')[0].trim();
    if (prefix) return prefix;
  }

  const rawUsername =
    typeof entity.username === 'string' ? entity.username.trim() : '';
  if (rawUsername) return `@${rawUsername}`;

  return emptyFallback;
};

export const getSafeInitials = (entityOrName) => {
  const displayName =
    entityOrName && typeof entityOrName === 'object'
      ? getUserDisplayName(entityOrName, 'Unknown user')
      : typeof entityOrName === 'string' && entityOrName.trim()
      ? entityOrName.trim()
      : 'Unknown user';

  const parts = displayName
    .replace(/^@+/, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (parts.length === 0) return 'U';
  if (parts.length === 1) {
    const chars = Array.from(parts[0]);
    return (chars[0] || 'U').toUpperCase();
  }
  const firstChars = Array.from(parts[0]);
  const lastChars = Array.from(parts[parts.length - 1]);
  return `${firstChars[0] || ''}${lastChars[0] || ''}`.toUpperCase() || 'U';
};
