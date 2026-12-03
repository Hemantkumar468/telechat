const isMobileShareContext = () => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const coarsePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(
    navigator.userAgent || ''
  );
  return coarsePointer || mobileUa;
};

/**
 * Copies text via modern Clipboard API with an automatic offscreen textarea +
 * execCommand('copy') fallback for HTTP LAN origins, iOS Safari, or restricted contexts.
 */
export const fallbackCopyText = (text) => {
  if (typeof document === 'undefined' || !text) return false;
  const textarea = document.createElement('textarea');
  const prevFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  try {
    textarea.value = String(text);
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    return Boolean(document.execCommand && document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
  }
};

export const copyTextWithFallback = async (text) => {
  const value = typeof text === 'string' ? text : String(text || '');
  if (!value) return { ok: false, method: 'none' };

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(value);
      return { ok: true, method: 'clipboard' };
    } catch {
      // Fall through to execCommand fallback
    }
  }

  const copied = fallbackCopyText(value);
  return { ok: copied, method: copied ? 'execCommand' : 'none' };
};

/**
 * Uses the native Web Share API (navigator.share) on mobile when available,
 * falling back to clipboard copy + textarea fallback everywhere else.
 */
export const shareOrCopyLink = async ({
  url = '',
  title = 'TeleChat',
  text = '',
  onToast,
  copiedMessage = 'Link copied.',
  errorMessage = 'Could not share or copy automatically. Please copy the link manually.',
  preferNativeShare = true,
} = {}) => {
  const targetUrl = String(url || '').trim();
  const shareText = String(text || '').trim();
  const copyValue = targetUrl || shareText;
  if (!copyValue) {
    onToast?.('Nothing available to share yet.', { type: 'info' });
    return { ok: false, method: 'none' };
  }

  const canTryWebShare =
    preferNativeShare &&
    isMobileShareContext() &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function';

  if (canTryWebShare) {
    try {
      const payload = targetUrl
        ? { title, ...(shareText ? { text: shareText } : {}), url: targetUrl }
        : { title, text: shareText };

      if (typeof navigator.canShare !== 'function' || navigator.canShare(payload)) {
        await navigator.share(payload);
        return { ok: true, shared: true, method: 'web-share' };
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        return { ok: false, aborted: true, method: 'web-share' };
      }
      // Fall back cleanly to clipboard copy on permission/unsupported errors
    }
  }

  const res = await copyTextWithFallback(copyValue);
  if (res.ok) {
    onToast?.(copiedMessage, { type: 'success' });
    return { ...res, shared: false };
  }

  onToast?.(errorMessage, { type: 'error' });
  return { ok: false, shared: false, method: 'none' };
};

export const getProfileShareUrl = (userId) => {
  if (!userId || typeof window === 'undefined') return '';
  return `${window.location.origin}/chat?user=${encodeURIComponent(userId)}`;
};
