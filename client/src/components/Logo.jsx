import React, { useId } from 'react';

const SIZE_MAP = {
  sm: 24,
  md: 34,
  lg: 48,
  xl: 68,
};

/**
 * Reusable TeleChat brand logo (original rounded speech bubble with geometric "T" monogram).
 * Supports crisp dark & light background contrast.
 */
const Logo = ({
  size = 'md',
  showText = true,
  variant = 'full', // 'full' | 'icon-only'
  layout = 'horizontal', // 'horizontal' | 'stacked'
  asHeading = false,
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const gradId = `telechat-logo-grad-${uid}`;
  const glossId = `telechat-logo-gloss-${uid}`;

  const iconPx = typeof size === 'number' ? size : SIZE_MAP[size] || SIZE_MAP.md;
  const displayText = variant !== 'icon-only' && showText;

  const textSizeClass =
    iconPx >= 60
      ? 'logo-text-xl'
      : iconPx >= 44
      ? 'logo-text-lg'
      : iconPx <= 28
      ? 'logo-text-sm'
      : 'logo-text-md';

  const WordmarkTag = asHeading ? 'h1' : 'span';

  return (
    <span
      className={`telechat-logo ${
        layout === 'stacked' ? 'telechat-logo-stacked' : 'telechat-logo-inline'
      } ${className}`.trim()}
      aria-label={displayText ? undefined : 'TeleChat'}
    >
      <svg
        width={iconPx}
        height={iconPx}
        viewBox="0 0 64 64"
        fill="none"
        className="telechat-logo-icon"
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id={gradId}
            x1="10"
            y1="6"
            x2="54"
            y2="58"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#2AABEE" />
            <stop offset="55%" stopColor="#229ED9" />
            <stop offset="100%" stopColor="#1A7CC7" />
          </linearGradient>
          <linearGradient
            id={glossId}
            x1="32"
            y1="7"
            x2="32"
            y2="34"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>
        </defs>

        <path
          d="M32 6C17.088 6 5 16.95 5 30.456c0 5.563 2.054 10.692 5.512 14.8-.52 4.19-2.253 8.057-4.104 10.815-.57.848.172 1.946 1.158 1.663 4.892-1.404 9.956-3.713 13.076-5.573C24.165 53.972 28.006 54.912 32 54.912 46.912 54.912 59 43.962 59 30.456 59 16.95 46.912 6 32 6Z"
          fill={`url(#${gradId})`}
        />
        <path
          d="M32 7.25C17.778 7.25 6.25 17.64 6.25 30.456c0 5.265 1.946 10.123 5.226 14.017l.378.448-.075.58c-.448 3.47-1.762 6.805-3.363 9.486 4.212-1.298 8.395-3.255 11.095-4.858l.554-.33.588.268C24.21 52.692 28.02 53.662 32 53.662c14.222 0 25.75-10.39 25.75-23.206C57.75 17.64 46.222 7.25 32 7.25Z"
          stroke={`url(#${glossId})`}
          strokeWidth="1.5"
        />
        <rect x="19" y="19.5" width="26" height="6.2" rx="3.1" fill="#FFFFFF" />
        <rect x="28.9" y="19.5" width="6.2" height="22.8" rx="3.1" fill="#FFFFFF" />
        <circle cx="42.5" cy="39" r="2.75" fill="#CFEFFF" />
      </svg>

      {displayText && (
        <WordmarkTag className={`telechat-wordmark ${textSizeClass}`}>
          <span className="telechat-wordmark-primary">Tele</span>
          <span className="telechat-wordmark-accent">Chat</span>
        </WordmarkTag>
      )}
    </span>
  );
};

export default Logo;
