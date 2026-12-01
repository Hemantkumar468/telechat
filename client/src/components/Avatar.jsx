import React, { useState, useEffect } from 'react';

const AVATAR_COLORS = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#faa774'];

const getFallbackColor = (name = '') => {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
};

const getInitials = (name = '') => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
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

  return (
    <div className="avatar-wrap" style={{ width: size, height: size }}>
      {showImage ? (
        <img
          src={user.avatar}
          alt={user.name || 'User avatar'}
          className="avatar-img"
          style={{ width: size, height: size }}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <div
          className="avatar-fallback"
          style={{
            width: size,
            height: size,
            fontSize: Math.max(13, Math.round(size * 0.38)),
            backgroundColor: getFallbackColor(user?.name),
          }}
        >
          {getInitials(user?.name)}
        </div>
      )}

      {isOnline && <span className="online-dot" title="Online" />}
    </div>
  );
};

export default Avatar;
