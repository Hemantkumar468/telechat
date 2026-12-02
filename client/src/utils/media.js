import { apiFetch, handleSessionEnded } from './api';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from './errorMessages';

const MB = 1024 * 1024;

export const MAX_VOICE_SECONDS = 300; // 5 minutes
export const MAX_STATUS_VIDEO_SECONDS = 30;

export const CLIENT_MEDIA_RULES = {
  image: {
    maxBytes: 10 * MB,
    mimeTypes: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'],
    extensions: ['.jpg', '.jpeg', '.png', '.webp'],
    label: 'photo (JPG, PNG, WEBP, max 10 MB)',
  },
  video: {
    maxBytes: 50 * MB,
    mimeTypes: ['video/mp4', 'video/webm'],
    extensions: ['.mp4', '.webm'],
    label: 'video (MP4, WEBM, max 50 MB)',
  },
  audio: {
    maxBytes: 15 * MB,
    mimeTypes: ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/mpeg'],
    extensions: ['.webm', '.ogg', '.mp4', '.m4a', '.mp3'],
    label: 'audio (WEBM, OGG, MP4, MP3, max 15 MB)',
  },
  document: {
    maxBytes: 25 * MB,
    mimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'application/x-zip-compressed',
    ],
    extensions: ['.pdf', '.docx', '.xlsx', '.zip'],
    label: 'document (PDF, DOCX, XLSX, ZIP, max 25 MB)',
  },
};

export const formatFileSize = (bytes = 0) => {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
};

export const formatDuration = (totalSeconds = 0) => {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

export const getDocExtensionBadge = (name = '', mimeType = '') => {
  const match = String(name).toLowerCase().match(/\.([a-z0-9]+)$/);
  if (match) return match[1].toUpperCase();
  if (mimeType.includes('pdf')) return 'PDF';
  if (mimeType.includes('wordprocessingml')) return 'DOCX';
  if (mimeType.includes('spreadsheetml')) return 'XLSX';
  if (mimeType.includes('zip')) return 'ZIP';
  return 'FILE';
};

/**
 * Picks the best supported MediaRecorder audio MIME type across Chrome, Firefox, and Safari.
 */
export const getSupportedAudioMimeType = () => {
  if (typeof window === 'undefined' || typeof window.MediaRecorder === 'undefined') {
    return '';
  }
  if (typeof window.MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }

  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4',
  ];

  for (const mime of candidates) {
    if (window.MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
};

export const audioExtensionFromMime = (mimeType = '') => {
  const normalized = String(mimeType).toLowerCase().split(';')[0].trim();
  if (normalized === 'audio/mp4' || normalized === 'audio/x-m4a') return '.m4a';
  if (normalized === 'audio/ogg') return '.ogg';
  if (normalized === 'audio/mpeg') return '.mp3';
  return '.webm';
};

export const getFriendlyMicError = (error) => {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return FRIENDLY_MESSAGES.MIC_PERMISSION_DENIED;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return FRIENDLY_MESSAGES.MIC_NOT_FOUND;
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return FRIENDLY_MESSAGES.RECORDING_FAILED;
  }
  if (name === 'SecurityError') {
    return FRIENDLY_MESSAGES.MIC_UNSUPPORTED;
  }
  return getFriendlyErrorMessage(error, FRIENDLY_MESSAGES.RECORDING_FAILED);
};

/**
 * Validates file type and size before image compression or upload.
 * Returns null if valid, or a user-friendly error message if invalid.
 */
export const validateClientMediaSelection = (file, category) => {
  const rule = CLIENT_MEDIA_RULES[category];
  if (!file || !rule) return FRIENDLY_MESSAGES.FILE_TYPE_NOT_ALLOWED;

  if (file.size <= 0) return 'This file looks empty. Please pick another file.';

  const lowerName = (file.name || '').toLowerCase();
  const hasValidExt = rule.extensions.some((ext) => lowerName.endsWith(ext));
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const hasValidMime = mime ? rule.mimeTypes.includes(mime) : hasValidExt;

  if (!hasValidMime || !hasValidExt) {
    return `Please choose a supported ${rule.label}.`;
  }

  const preCheckMax = category === 'image' ? 25 * MB : rule.maxBytes;
  if (file.size > preCheckMax) {
    const maxMb = Math.round(preCheckMax / MB);
    return `This file is too large. Please keep it under ${maxMb} MB.`;
  }

  return null;
};

/**
 * Compresses an image client-side on a <canvas> before upload.
 * Scales dimensions down to max 1920px and reduces JPEG/WEBP quality to ~0.82.
 */
export const compressImageFile = (file, maxDimension = 1920, quality = 0.82) =>
  new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      try {
        let { width, height } = img;
        const needsResize = width > maxDimension || height > maxDimension;

        if (needsResize) {
          if (width >= height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          return resolve({ file, compressed: false, originalSize: file.size });
        }

        ctx.drawImage(img, 0, 0, width, height);

        const inputMime = (file.type || 'image/jpeg').toLowerCase();
        const outputMime = inputMime === 'image/png' ? 'image/webp' : inputMime;

        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objectUrl);

            if (!blob || (!needsResize && blob.size >= file.size)) {
              return resolve({ file, compressed: false, originalSize: file.size });
            }

            const ext =
              outputMime === 'image/webp'
                ? '.webp'
                : outputMime === 'image/png'
                ? '.png'
                : '.jpg';
            const stem = file.name.replace(/\.[^.]+$/, '') || 'photo';
            const compressedFile = new File([blob], `${stem}${ext}`, {
              type: outputMime,
              lastModified: Date.now(),
            });

            return resolve({
              file: compressedFile,
              compressed: true,
              originalSize: file.size,
            });
          },
          outputMime,
          quality
        );
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        resolve({ file, compressed: false, originalSize: file.size });
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ file, compressed: false, originalSize: file.size });
    };

    img.src = objectUrl;
  });

/**
 * Shared XHR multipart FormData uploader with real-time progress and cancellation.
 */
const sendXhrFormData = ({ url, formData, onProgress, timeoutMs = 120000 }) => {
  const xhr = new XMLHttpRequest();

  const promise = new Promise((resolve, reject) => {
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.timeout = timeoutMs;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        if (xhr.status === 401) {
          handleSessionEnded();
        }
        const message = getFriendlyErrorMessage(
          { response: { status: xhr.status, data } },
          FRIENDLY_MESSAGES.UPLOAD_FAILED
        );
        const error = new Error(message);
        error.status = xhr.status;
        error.code = data.code;
        reject(error);
      }
    };

    xhr.ontimeout = () => {
      reject(new Error(FRIENDLY_MESSAGES.TIMEOUT));
    };

    xhr.onerror = () => {
      reject(
        new Error(
          getFriendlyErrorMessage(
            { code: 'ERR_NETWORK' },
            FRIENDLY_MESSAGES.UPLOAD_FAILED
          )
        )
      );
    };

    xhr.onabort = () => {
      const error = new Error(FRIENDLY_MESSAGES.UPLOAD_CANCELLED);
      error.aborted = true;
      reject(error);
    };

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => xhr.abort(),
  };
};

/**
 * Uploads a file (media or voice audio) to POST /api/upload with XHR so real-time
 * upload progress and mid-flight cancellation are supported while sending httpOnly cookies.
 */
export const uploadMediaWithProgress = ({
  file,
  receiverId,
  groupId,
  duration,
  onProgress,
}) => {
  const formData = new FormData();
  formData.append('file', file);
  if (typeof duration === 'number' && duration > 0) {
    formData.append('duration', String(Math.round(duration)));
  }

  const queryParam = groupId
    ? `groupId=${encodeURIComponent(groupId)}`
    : `receiverId=${encodeURIComponent(receiverId)}`;

  return sendXhrFormData({
    url: `/api/upload?${queryParam}`,
    formData,
    onProgress,
  });
};

/**
 * Uploads a photo/video status to POST /api/status with upload progress & cancel support.
 */
export const uploadStatusWithProgress = ({ formData, onProgress }) =>
  sendXhrFormData({
    url: '/api/status',
    formData,
    onProgress,
  });

/**
 * Uploads a photo/video/file channel post to POST /api/channels/:id/posts with progress & cancel.
 */
export const uploadChannelPostWithProgress = ({ channelId, formData, onProgress }) =>
  sendXhrFormData({
    url: `/api/channels/${encodeURIComponent(channelId)}/posts`,
    formData,
    onProgress,
  });

/**
 * Inspects local video duration in seconds via an offscreen HTMLVideoElement.
 */
export const readVideoDurationSeconds = (file) =>
  new Promise((resolve) => {
    if (!file || typeof document === 'undefined') {
      resolve(0);
      return;
    }
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';

    const cleanup = (seconds) => {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(seconds);
    };

    video.onloadedmetadata = () => {
      const raw = Number(video.duration);
      cleanup(Number.isFinite(raw) && raw > 0 ? raw : 0);
    };

    video.onerror = () => cleanup(0);
    video.src = url;
  });

/**
 * Requests a fresh 1-hour presigned GET URL for an existing message attachment.
 */
export const refreshMessageFileUrl = async (messageId) => {
  if (!messageId) return { unavailable: true, url: '', expiresAt: 0 };
  const data = await apiFetch(`/api/messages/${messageId}/file-url`);
  return {
    unavailable: Boolean(data.unavailable || !data.url),
    url: data.url || '',
    expiresAt: data.expiresAt || 0,
  };
};

/**
 * Downloads a remote file cleanly with its original filename,
 * automatically refreshing expired presigned S3 URLs when possible.
 */
export const downloadMediaFile = async (url, filename = 'download', options = {}) => {
  const { messageId, expiresAt, onUrlRefreshed, onUnavailable } = options;
  let targetUrl = url;

  try {
    if (
      messageId &&
      (!targetUrl || (expiresAt && Date.now() >= expiresAt - 30000))
    ) {
      const refreshed = await refreshMessageFileUrl(messageId);
      if (refreshed.unavailable || !refreshed.url) {
        if (typeof onUnavailable === 'function') onUnavailable(messageId);
        return false;
      }
      targetUrl = refreshed.url;
      if (typeof onUrlRefreshed === 'function') onUrlRefreshed(messageId, refreshed);
    }

    if (!targetUrl) {
      if (typeof onUnavailable === 'function') onUnavailable(messageId);
      return false;
    }

    let res = await fetch(targetUrl);
    if (!res.ok && messageId) {
      const refreshed = await refreshMessageFileUrl(messageId);
      if (refreshed.unavailable || !refreshed.url) {
        if (typeof onUnavailable === 'function') onUnavailable(messageId);
        return false;
      }
      targetUrl = refreshed.url;
      if (typeof onUrlRefreshed === 'function') onUrlRefreshed(messageId, refreshed);
      res = await fetch(targetUrl);
    }

    if (!res.ok) throw new Error('Download failed');
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    return true;
  } catch (err) {
    if (targetUrl) {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } else if (typeof onUnavailable === 'function') {
      onUnavailable(messageId);
    }
    return false;
  }
};
