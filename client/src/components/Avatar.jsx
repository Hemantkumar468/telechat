import React, { useState, useEffect } from 'react';
import { getSafeInitials, getUserDisplayName } from '../utils/userDisplay';

const AVATAR_COLORS = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#faa774'];

const getFallbackColor = (name = '') => {
  const safe = typeof name === 'string' ? name : '';
  let hash = 0;
  for (let i = 0; i < safe.length; i += 1) {
    hash = safe.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
};

/**
 * Displays a user's Google profile image with no-referrer policy
 * and automatically falls back to colored initials if the image is missing or fails to load.
 */
const Avatar = ({ user, size = 44, isOnline = false }) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [user?.avatar]);

  const showImage = Boolean(user?.avatar) && !imgFailed;
  const resolvedName = getUserDisplayName(user, 'Unknown user');
  const initials = getSafeInitials(user);

  return (
    <div className="avatar-wrap" style={{ width: size, height: size }}>
      {showImage ? (
        <img
          src={user.avatar}
          alt={resolvedName}
          className="avatar-img"
          style={{ width: size, height: size }}
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <div
          className="avatar-fallback"
          style={{
            width: size,
            height: size,
            fontSize: Math.max(13, Math.round(size * 0.38)),
            backgroundColor: getFallbackColor(resolvedName),
          }}
        >
          {initials}
        </div>
      )}

      {isOnline && <span className="online-dot" title="Online" />}
    </div>
  );
};

export default Avatar;
