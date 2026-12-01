import { API_URL } from './api';

const MB = 1024 * 1024;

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
 * Validates file type and size before image compression or upload.
 * Returns null if valid, or a user-friendly error message if invalid.
 */
export const validateClientMediaSelection = (file, category) => {
  const rule = CLIENT_MEDIA_RULES[category];
  if (!file || !rule) return 'Unsupported file selection.';

  if (file.size <= 0) return 'Selected file is empty.';

  const lowerName = (file.name || '').toLowerCase();
  const hasValidExt = rule.extensions.some((ext) => lowerName.endsWith(ext));
  const mime = (file.type || '').toLowerCase();
  const hasValidMime = mime ? rule.mimeTypes.includes(mime) : hasValidExt;

  if (!hasValidMime || !hasValidExt) {
    return `Please select a valid ${rule.label}.`;
  }

  // Allow larger raw images through to canvas compression (still cap raw reads at 25 MB)
  const preCheckMax = category === 'image' ? 25 * MB : rule.maxBytes;
  if (file.size > preCheckMax) {
    const maxMb = Math.round(preCheckMax / MB);
    return `File is too large. Maximum size is ${maxMb} MB.`;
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

        // Preserve PNG transparency via webp when compressing PNGs; keep JPEG/WEBP directly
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
 * Uploads a file to POST /api/upload with XHR so real-time upload progress
 * and mid-flight cancellation are supported while sending httpOnly cookies.
 */
export const uploadMediaWithProgress = ({ file, receiverId, onProgress }) => {
  const xhr = new XMLHttpRequest();

  const promise = new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file);

    xhr.open(
      'POST',
      `${API_URL}/api/upload?receiverId=${encodeURIComponent(receiverId)}`
    );
    xhr.withCredentials = true;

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
      } catch (e) {
        data = {};
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const error = new Error(data.message || `Upload failed (${xhr.status})`);
        error.status = xhr.status;
        reject(error);
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error while uploading file'));
    };

    xhr.onabort = () => {
      const error = new Error('Upload cancelled');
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
 * Downloads a remote file cleanly with its original filename.
 */
export const downloadMediaFile = async (url, filename = 'download') => {
  try {
    const res = await fetch(url);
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
  } catch (err) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
};
