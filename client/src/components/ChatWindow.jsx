import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { apiFetch } from '../utils/api';
import {
  CLIENT_MEDIA_RULES,
  compressImageFile,
  downloadMediaFile,
  formatFileSize,
  getDocExtensionBadge,
  uploadMediaWithProgress,
  validateClientMediaSelection,
} from '../utils/media';
import Avatar from './Avatar';

const MESSAGES_PER_PAGE = 30;

const formatMessageTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
};

const formatDateDivider = (isoDate) => {
  const date = new Date(isoDate);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

const ChatWindow = ({
  selectedUser,
  onBack,
  isPartnerTyping,
  blockedHint,
  onBlockUser,
}) => {
  const { user } = useAuth();
  const { socket, isConnected, onlineUserIds } = useSocket();

  const [messages, setMessages] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [apiBlockedHint, setApiBlockedHint] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);

  // Media attachment state
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [pendingMedia, setPendingMedia] = useState(null);
  const [preparingMedia, setPreparingMedia] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [lightboxMedia, setLightboxMedia] = useState(null);

  const messagesContainerRef = useRef(null);
  const messagesEndRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const isTypingSentRef = useRef(false);
  const menuRef = useRef(null);
  const attachMenuRef = useRef(null);
  const uploadAbortRef = useRef(null);

  const photoInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const docInputRef = useRef(null);

  const disabledReason = blockedHint || apiBlockedHint;
  const chatAllowed = !disabledReason;
  const isUploading = uploadProgress !== null;

  const scrollToBottom = useCallback((behavior = 'auto') => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior });
    });
  }, []);

  const stopTypingNow = useCallback(
    (targetUserId) => {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (isTypingSentRef.current && socket && targetUserId) {
        socket.emit('typing:stop', { receiverId: targetUserId });
        isTypingSentRef.current = false;
      }
    },
    [socket]
  );

  const clearPendingMedia = useCallback(() => {
    if (uploadAbortRef.current) {
      uploadAbortRef.current();
      uploadAbortRef.current = null;
    }
    setUploadProgress(null);
    setPendingMedia((prev) => {
      if (prev?.previewUrl) {
        URL.revokeObjectURL(prev.previewUrl);
      }
      return null;
    });
  }, []);

  // Revoke object URL if pendingMedia is replaced or unmounted
  useEffect(() => {
    const currentUrl = pendingMedia?.previewUrl;
    return () => {
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [pendingMedia]);

  // Close header menu or attach menu when clicking outside
  useEffect(() => {
    if (!menuOpen && !attachMenuOpen) return undefined;

    const handleOutsideClick = (e) => {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
      if (
        attachMenuOpen &&
        attachMenuRef.current &&
        !attachMenuRef.current.contains(e.target)
      ) {
        setAttachMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [menuOpen, attachMenuOpen]);

  // Close image lightbox on Escape key
  useEffect(() => {
    if (!lightboxMedia) return undefined;
    const handleEsc = (e) => {
      if (e.key === 'Escape') setLightboxMedia(null);
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [lightboxMedia]);

  // 1. Load initial chat history from MongoDB when a chat is opened
  useEffect(() => {
    if (!selectedUser?._id) {
      setMessages([]);
      setApiBlockedHint('');
      setMenuOpen(false);
      setAttachMenuOpen(false);
      clearPendingMedia();
      return undefined;
    }

    let ignore = false;
    const partnerId = selectedUser._id;

    setMessages([]);
    setPage(1);
    setHasMore(false);
    setText('');
    setSendError('');
    setApiBlockedHint('');
    setMenuOpen(false);
    setAttachMenuOpen(false);
    setLightboxMedia(null);
    clearPendingMedia();
    setLoadingHistory(true);

    const loadChat = async () => {
      try {
        const data = await apiFetch(
          `/api/messages/${partnerId}?page=1&limit=${MESSAGES_PER_PAGE}`
        );

        if (ignore) return;
        setMessages(data.messages || []);
        setHasMore(Boolean(data.pagination?.hasMore));
        scrollToBottom('auto');

        await apiFetch(`/api/messages/seen/${partnerId}`, { method: 'PATCH' });
      } catch (error) {
        if (!ignore) {
          if (error.status === 403) {
            setApiBlockedHint(
              error.message || 'You can only message accepted contacts.'
            );
          } else {
            console.error('Failed to load chat history:', error.message);
          }
        }
      } finally {
        if (!ignore) {
          setLoadingHistory(false);
        }
      }
    };

    loadChat();

    return () => {
      ignore = true;
      stopTypingNow(partnerId);
      clearPendingMedia();
    };
  }, [selectedUser?._id, scrollToBottom, stopTypingNow, clearPendingMedia]);

  // 2. Load older paginated messages
  const handleLoadOlder = async () => {
    if (!selectedUser?._id || loadingOlder || !hasMore || !chatAllowed) return;

    const nextPage = page + 1;
    const container = messagesContainerRef.current;
    const prevScrollHeight = container ? container.scrollHeight : 0;

    setLoadingOlder(true);
    try {
      const data = await apiFetch(
        `/api/messages/${selectedUser._id}?page=${nextPage}&limit=${MESSAGES_PER_PAGE}`
      );

      const older = data.messages || [];
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m._id));
        const uniqueOlder = older.filter((m) => !existingIds.has(m._id));
        return [...uniqueOlder, ...prev];
      });
      setPage(nextPage);
      setHasMore(Boolean(data.pagination?.hasMore));

      requestAnimationFrame(() => {
        if (container) {
          container.scrollTop = container.scrollHeight - prevScrollHeight;
        }
      });
    } catch (error) {
      if (error.status === 403) {
        setApiBlockedHint(error.message || 'Messaging is not allowed.');
      } else {
        console.error('Failed to load older messages:', error.message);
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  // 3. Real-time Socket.io message & seen listeners for the open chat
  useEffect(() => {
    if (!socket || !selectedUser?._id || !user?._id) return undefined;

    const partnerId = selectedUser._id;
    const myId = user._id;

    const handleReceiveMessage = (msg) => {
      const belongsToOpenChat =
        (msg.sender === partnerId && msg.receiver === myId) ||
        (msg.sender === myId && msg.receiver === partnerId);

      if (!belongsToOpenChat) return;

      setMessages((prev) => {
        if (prev.some((existing) => existing._id === msg._id)) {
          return prev;
        }
        return [...prev, msg];
      });

      scrollToBottom('smooth');

      if (msg.sender === partnerId) {
        socket.emit('message:seen', { senderId: partnerId });
      }
    };

    const handleMessagesSeen = ({ byUserId }) => {
      if (byUserId !== partnerId) return;

      setMessages((prev) =>
        prev.map((msg) =>
          msg.sender === myId && !msg.seen ? { ...msg, seen: true } : msg
        )
      );
    };

    socket.on('message:receive', handleReceiveMessage);
    socket.on('message:seen', handleMessagesSeen);

    return () => {
      socket.off('message:receive', handleReceiveMessage);
      socket.off('message:seen', handleMessagesSeen);
    };
  }, [socket, selectedUser?._id, user?._id, scrollToBottom]);

  // 4. Typing indicators
  const handleInputChange = (e) => {
    const value = e.target.value;
    setText(value);
    if (sendError) setSendError('');

    if (!socket || !selectedUser?._id || !chatAllowed) return;

    if (value.trim().length > 0) {
      if (!isTypingSentRef.current) {
        socket.emit('typing:start', { receiverId: selectedUser._id });
        isTypingSentRef.current = true;
      }

      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }

      typingTimeoutRef.current = setTimeout(() => {
        stopTypingNow(selectedUser._id);
      }, 2000);
    } else {
      stopTypingNow(selectedUser._id);
    }
  };

  // 5. File selection, validation & client-side image compression
  const handleFilePicked = async (e, category) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    setAttachMenuOpen(false);

    if (!rawFile) return;
    setSendError('');

    const validationError = validateClientMediaSelection(rawFile, category);
    if (validationError) {
      setSendError(validationError);
      return;
    }

    clearPendingMedia();

    if (category === 'image') {
      setPreparingMedia(true);
      try {
        const { file: compressedFile, compressed, originalSize } =
          await compressImageFile(rawFile);

        if (compressedFile.size > CLIENT_MEDIA_RULES.image.maxBytes) {
          setSendError('Image is still over 10 MB after compression.');
          return;
        }

        setPendingMedia({
          file: compressedFile,
          category: 'image',
          previewUrl: URL.createObjectURL(compressedFile),
          compressed,
          originalSize,
        });
      } finally {
        setPreparingMedia(false);
      }
      return;
    }

    setPendingMedia({
      file: rawFile,
      category,
      previewUrl: category === 'video' ? URL.createObjectURL(rawFile) : '',
      compressed: false,
      originalSize: rawFile.size,
    });
  };

  const handleCancelUpload = () => {
    if (uploadAbortRef.current) {
      uploadAbortRef.current();
      uploadAbortRef.current = null;
    }
    setUploadProgress(null);
    setSending(false);
  };

  // 6. Send text or upload media + emit Socket.io message:send
  const handleSend = async (e) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!socket || !selectedUser?._id || sending || preparingMedia || !chatAllowed) {
      return;
    }

    if (!pendingMedia && !trimmed) return;

    stopTypingNow(selectedUser._id);
    setSending(true);
    setSendError('');

    let messagePayload = {
      receiverId: selectedUser._id,
      type: 'text',
      text: trimmed,
    };

    if (pendingMedia) {
      setUploadProgress(0);
      const { promise, abort } = uploadMediaWithProgress({
        file: pendingMedia.file,
        receiverId: selectedUser._id,
        onProgress: setUploadProgress,
      });
      uploadAbortRef.current = abort;

      try {
        const uploaded = await promise;
        uploadAbortRef.current = null;
        messagePayload = {
          receiverId: selectedUser._id,
          type: uploaded.type,
          text: trimmed,
          file: uploaded.file,
        };
      } catch (err) {
        uploadAbortRef.current = null;
        setUploadProgress(null);
        setSending(false);

        if (err.aborted) return;
        if (err.status === 403) {
          setApiBlockedHint(err.message || 'You cannot send files to this user.');
          clearPendingMedia();
          return;
        }
        setSendError(err.message || 'File upload failed');
        return;
      }
    }

    socket.emit('message:send', messagePayload, (ack) => {
      setSending(false);
      setUploadProgress(null);

      if (ack?.success && ack?.message) {
        setText('');
        if (pendingMedia) clearPendingMedia();
        setMessages((prev) => {
          if (prev.some((m) => m._id === ack.message._id)) return prev;
          return [...prev, ack.message];
        });
        scrollToBottom('smooth');
      } else if (ack?.statusCode === 403) {
        setApiBlockedHint(ack.message || 'You can no longer message this user.');
      } else {
        setSendError(ack?.message || 'Failed to send message');
      }
    });
  };

  const handleBlockClick = async () => {
    if (!selectedUser?._id) return;
    setMenuOpen(false);
    stopTypingNow(selectedUser._id);
    clearPendingMedia();
    await onBlockUser(selectedUser._id);
  };

  const renderMessageContent = (msg) => {
    const msgType = msg.type || 'text';

    return (
      <>
        {msgType === 'image' && msg.file?.url && (
          <button
            type="button"
            className="msg-image-btn"
            onClick={() => setLightboxMedia(msg.file)}
            aria-label={`Preview ${msg.file.name || 'image'}`}
          >
            <img
              src={msg.file.url}
              alt={msg.file.name || 'Shared photo'}
              className="msg-image"
              loading="lazy"
              decoding="async"
            />
          </button>
        )}

        {msgType === 'video' && msg.file?.url && (
          <video
            src={msg.file.url}
            className="msg-video"
            controls
            preload="none"
            playsInline
          />
        )}

        {msgType === 'document' && msg.file?.url && (
          <div className="msg-doc-card">
            <span className="msg-doc-badge">
              {getDocExtensionBadge(msg.file.name, msg.file.mimeType)}
            </span>
            <div className="msg-doc-info">
              <div className="msg-doc-name" title={msg.file.name}>
                {msg.file.name || 'Document'}
              </div>
              <div className="msg-doc-size">{formatFileSize(msg.file.size)}</div>
            </div>
            <button
              type="button"
              className="msg-doc-download"
              onClick={() => downloadMediaFile(msg.file.url, msg.file.name)}
              aria-label={`Download ${msg.file.name || 'document'}`}
              title="Download"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </button>
          </div>
        )}

        {msg.text && <div className="msg-text">{msg.text}</div>}
      </>
    );
  };

  if (!selectedUser) {
    return (
      <main className="chat-window">
        <div className="chat-empty">
          <div className="chat-empty-pill">Select an accepted contact to start chatting</div>
        </div>
      </main>
    );
  }

  const isOnline = chatAllowed && onlineUserIds.has(selectedUser._id);

  return (
    <main className="chat-window">
      {/* Chat header */}
      <header className="chat-header">
        <button
          type="button"
          className="mobile-back-btn"
          onClick={onBack}
          aria-label="Back to chats"
        >
          &larr;
        </button>

        <Avatar user={selectedUser} size={42} isOnline={isOnline} />

        <div className="chat-header-info">
          <div className="chat-header-name">{selectedUser.name}</div>
          <div
            className={`chat-header-status ${
              !chatAllowed
                ? ''
                : isPartnerTyping
                ? 'typing'
                : isOnline
                ? 'online'
                : ''
            }`}
          >
            {!chatAllowed
              ? 'unavailable'
              : isPartnerTyping
              ? 'typing...'
              : isOnline
              ? 'online'
              : 'offline'}
          </div>
        </div>

        {/* Header overflow menu with "Block user" */}
        {chatAllowed && (
          <div className="chat-header-menu-wrap" ref={menuRef}>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-label="Chat options"
              aria-expanded={menuOpen}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="5" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="12" cy="19" r="2" />
              </svg>
            </button>

            {menuOpen && (
              <div className="chat-menu-dropdown" role="menu">
                <button
                  type="button"
                  className="chat-menu-item danger"
                  role="menuitem"
                  onClick={handleBlockClick}
                >
                  Block user
                </button>
              </div>
            )}
          </div>
        )}
      </header>

      {/* Messages area */}
      <div className="messages-area" ref={messagesContainerRef}>
        {hasMore && chatAllowed && (
          <div className="load-more-wrap">
            <button
              type="button"
              className="load-more-btn"
              onClick={handleLoadOlder}
              disabled={loadingOlder}
            >
              {loadingOlder ? 'Loading...' : 'Load older messages'}
            </button>
          </div>
        )}

        {loadingHistory ? (
          <div className="chat-empty">
            <div className="spinner" />
            <span style={{ fontSize: '0.88rem' }}>Loading messages...</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-pill">
              {chatAllowed
                ? `No messages yet. Say hello to ${selectedUser.name}!`
                : 'Messages cannot be loaded for this conversation.'}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isMine = msg.sender === user._id;
            const currentDateStr = new Date(msg.createdAt).toDateString();
            const prevDateStr =
              idx > 0 ? new Date(messages[idx - 1].createdAt).toDateString() : null;
            const showDivider = currentDateStr !== prevDateStr;

            return (
              <React.Fragment key={msg._id}>
                {showDivider && (
                  <div className="date-divider">{formatDateDivider(msg.createdAt)}</div>
                )}

                <div className={`message-row ${isMine ? 'mine' : 'theirs'}`}>
                  <div className="message-bubble">
                    {renderMessageContent(msg)}
                    <div className="message-meta">
                      <span>{formatMessageTime(msg.createdAt)}</span>
                      {isMine && (
                        <span
                          className={`ticks ${msg.seen ? 'seen' : ''}`}
                          title={msg.seen ? 'Seen' : 'Sent'}
                        >
                          {msg.seen ? '✓✓' : '✓'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          })
        )}

        <div ref={messagesEndRef} />
      </div>

      {disabledReason && (
        <div className="chat-disabled-hint" role="status">
          {disabledReason}
        </div>
      )}

      {sendError && !disabledReason && (
        <div className="error-banner chat-send-error" role="alert">
          {sendError}
        </div>
      )}

      {/* Preparing / Compression indicator */}
      {preparingMedia && (
        <div className="media-preview-bar">
          <div className="media-preview-info">
            <div className="user-name">Optimizing image before upload...</div>
          </div>
        </div>
      )}

      {/* Media Preview + Upload Progress + Cancel before sending */}
      {pendingMedia && !preparingMedia && (
        <div className="media-preview-bar">
          <div className="media-preview-content">
            {pendingMedia.category === 'image' && (
              <img
                src={pendingMedia.previewUrl}
                alt="Attachment preview"
                className="media-preview-thumb"
              />
            )}

            {pendingMedia.category === 'video' && (
              <video
                src={pendingMedia.previewUrl}
                className="media-preview-video"
                controls
                preload="metadata"
                playsInline
              />
            )}

            {pendingMedia.category === 'document' && (
              <span className="msg-doc-badge">
                {getDocExtensionBadge(pendingMedia.file.name, pendingMedia.file.type)}
              </span>
            )}

            <div className="media-preview-info">
              <div className="user-name">{pendingMedia.file.name}</div>
              <div className="user-status">
                {formatFileSize(pendingMedia.file.size)}
                {pendingMedia.compressed &&
                  ` (compressed from ${formatFileSize(pendingMedia.originalSize)})`}
              </div>

              {isUploading && (
                <div className="upload-progress-wrap">
                  <div className="upload-progress-track">
                    <div
                      className="upload-progress-fill"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                  <span className="upload-progress-label">{uploadProgress}%</span>
                </div>
              )}
            </div>

            {isUploading ? (
              <button
                type="button"
                className="action-btn action-danger"
                onClick={handleCancelUpload}
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn"
                onClick={clearPendingMedia}
                aria-label="Remove attachment"
                title="Remove attachment"
              >
                &times;
              </button>
            )}
          </div>
        </div>
      )}

      {/* Hidden file inputs */}
      <input
        ref={photoInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={(e) => handleFilePicked(e, 'image')}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept="video/mp4,video/webm"
        hidden
        onChange={(e) => handleFilePicked(e, 'video')}
      />
      <input
        ref={docInputRef}
        type="file"
        accept=".pdf,.docx,.xlsx,.zip,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/zip,application/x-zip-compressed"
        hidden
        onChange={(e) => handleFilePicked(e, 'document')}
      />

      {/* Input form */}
      <form className="chat-input-bar" onSubmit={handleSend}>
        <div className="attach-wrap" ref={attachMenuRef}>
          <button
            type="button"
            className="icon-btn attach-btn"
            disabled={!chatAllowed || isUploading || preparingMedia}
            onClick={() => setAttachMenuOpen((prev) => !prev)}
            aria-label="Attach file"
            aria-expanded={attachMenuOpen}
            title="Attach Photo, Video, or File"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>

          {attachMenuOpen && (
            <div className="attach-menu" role="menu">
              <button
                type="button"
                className="attach-menu-item"
                role="menuitem"
                onClick={() => photoInputRef.current?.click()}
              >
                Photo
              </button>
              <button
                type="button"
                className="attach-menu-item"
                role="menuitem"
                onClick={() => videoInputRef.current?.click()}
              >
                Video
              </button>
              <button
                type="button"
                className="attach-menu-item"
                role="menuitem"
                onClick={() => docInputRef.current?.click()}
              >
                File
              </button>
            </div>
          )}
        </div>

        <input
          type="text"
          className="chat-input"
          placeholder={
            !chatAllowed
              ? 'Messaging is unavailable'
              : pendingMedia
              ? 'Add a caption (optional)...'
              : `Message ${selectedUser.name}...`
          }
          value={text}
          onChange={handleInputChange}
          maxLength={pendingMedia ? 1000 : 4000}
          disabled={!chatAllowed || isUploading}
        />

        <button
          type="submit"
          className="send-btn"
          disabled={
            (!text.trim() && !pendingMedia) ||
            sending ||
            preparingMedia ||
            !isConnected ||
            !chatAllowed
          }
          aria-label="Send message"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
          </svg>
        </button>
      </form>

      {/* Fullscreen Image Lightbox */}
      {lightboxMedia && (
        <div
          className="lightbox-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
          onClick={() => setLightboxMedia(null)}
        >
          <div className="lightbox-header" onClick={(e) => e.stopPropagation()}>
            <span className="lightbox-title">{lightboxMedia.name || 'Photo'}</span>
            <div className="lightbox-actions">
              <button
                type="button"
                className="action-btn action-secondary"
                onClick={() =>
                  downloadMediaFile(lightboxMedia.url, lightboxMedia.name || 'photo')
                }
              >
                Download
              </button>
              <button
                type="button"
                className="icon-btn lightbox-close"
                onClick={() => setLightboxMedia(null)}
                aria-label="Close image preview"
              >
                &times;
              </button>
            </div>
          </div>
          <div className="lightbox-body" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightboxMedia.url}
              alt={lightboxMedia.name || 'Full size preview'}
              className="lightbox-img"
            />
          </div>
        </div>
      )}
    </main>
  );
};

export default ChatWindow;
