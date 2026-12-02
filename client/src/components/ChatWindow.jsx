import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { apiFetch } from '../utils/api';
import {
  audioExtensionFromMime,
  CLIENT_MEDIA_RULES,
  compressImageFile,
  downloadMediaFile,
  formatDuration,
  formatFileSize,
  getDocExtensionBadge,
  getFriendlyMicError,
  getSupportedAudioMimeType,
  MAX_VOICE_SECONDS,
  refreshMessageFileUrl,
  uploadMediaWithProgress,
  validateClientMediaSelection,
} from '../utils/media';
import ChatHeader from './ChatHeader';
import AudioMessagePlayer from './AudioMessagePlayer';
import { UserProfileSheet, GroupMembersSheet } from './UserProfileSheet';
import { useToast } from '../context/ToastContext';
import { useCall } from '../context/CallContext';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';

const MESSAGES_PER_PAGE = 30;

const formatMessageTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
};

const formatCallCardTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
};

const formatCallCardDuration = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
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
  selectedGroup = null,
  onBack,
  isPartnerTyping,
  blockedHint,
  onBlockUser,
  onUnblockUser,
  onOpenDirectChat,
  otherUnreadCount = 0,
}) => {
  const { user } = useAuth();
  const { socket, isConnected, onlineUserIds } = useSocket();
  const { toast } = useToast();
  const { startCall, callState } = useCall();

  const isGroup = Boolean(selectedGroup?._id);
  const activeChatId = isGroup ? selectedGroup._id : selectedUser?._id;
  const activeTarget = isGroup ? selectedGroup : selectedUser;

  const [messages, setMessages] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [apiBlockedHint, setApiBlockedHint] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileSheetState, setProfileSheetState] = useState(null); // { userId, fromGroup }
  const [groupSheetOpen, setGroupSheetOpen] = useState(false);

  // Media attachment state
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [pendingMedia, setPendingMedia] = useState(null);
  const [preparingMedia, setPreparingMedia] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [lightboxMedia, setLightboxMedia] = useState(null);
  const [failedMediaIds, setFailedMediaIds] = useState({});

  // Voice recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [voiceUploadProgress, setVoiceUploadProgress] = useState(null);

  const messagesContainerRef = useRef(null);
  const messagesEndRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const isTypingSentRef = useRef(false);
  const menuRef = useRef(null);
  const attachMenuRef = useRef(null);
  const headerProfileTriggerRef = useRef(null);
  const uploadAbortRef = useRef(null);
  const voiceUploadAbortRef = useRef(null);
  const activeChatIdRef = useRef(null);
  const activeSendToastIdRef = useRef(null);
  const refreshedMediaIdsRef = useRef(new Set());

  const markMediaUnavailable = useCallback((messageId) => {
    if (!messageId) return;
    setFailedMediaIds((prev) => ({ ...prev, [messageId]: true }));
    setLightboxMedia((prev) =>
      prev?.messageId === messageId ? null : prev
    );
  }, []);

  const applyRefreshedMediaUrl = useCallback(
    (messageId, data) => {
      if (!messageId) return;
      if (!data?.url || data?.unavailable) {
        markMediaUnavailable(messageId);
        return;
      }

      setMessages((prev) =>
        prev.map((m) =>
          m._id === messageId
            ? {
                ...m,
                file: {
                  ...m.file,
                  url: data.url,
                  expiresAt: data.expiresAt || m.file?.expiresAt,
                  unavailable: false,
                },
              }
            : m
        )
      );
      setLightboxMedia((prev) =>
        prev?.messageId === messageId
          ? {
              ...prev,
              url: data.url,
              expiresAt: data.expiresAt || prev.expiresAt,
            }
          : prev
      );
    },
    [markMediaUnavailable]
  );

  const handleRefreshExpiredFile = useCallback(
    async (messageId) => {
      if (!messageId) return '';
      if (refreshedMediaIdsRef.current.has(messageId)) {
        markMediaUnavailable(messageId);
        return '';
      }

      refreshedMediaIdsRef.current.add(messageId);
      try {
        const refreshed = await refreshMessageFileUrl(messageId);
        if (refreshed.unavailable || !refreshed.url) {
          markMediaUnavailable(messageId);
          return '';
        }
        applyRefreshedMediaUrl(messageId, refreshed);
        return refreshed.url;
      } catch {
        markMediaUnavailable(messageId);
        return '';
      }
    },
    [applyRefreshedMediaUrl, markMediaUnavailable]
  );

  const clearSendError = useCallback(() => {
    if (activeSendToastIdRef.current) {
      toast.dismiss(activeSendToastIdRef.current);
      activeSendToastIdRef.current = null;
    }
  }, [toast]);

  const setRetryableSendError = useCallback(
    (message, retryFn) => {
      const options =
        typeof retryFn === 'function'
          ? { action: { label: 'Retry', onClick: retryFn } }
          : {};
      activeSendToastIdRef.current = toast.error(message, options);
    },
    [toast]
  );

  const showSendToastError = useCallback(
    (message) => {
      activeSendToastIdRef.current = toast.error(message);
    },
    [toast]
  );

  const emitMessageWithTimeout = useCallback(
    (eventName, payload, onComplete) => {
      if (!socket || !socket.connected) {
        onComplete({
          success: false,
          code: 'OFFLINE',
          message: FRIENDLY_MESSAGES.MESSAGE_NOT_SENT,
        });
        return;
      }

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        onComplete({
          success: false,
          code: 'TIMEOUT',
          message: FRIENDLY_MESSAGES.MESSAGE_NOT_SENT,
        });
      }, 8000);

      socket.emit(eventName, payload, (ack) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onComplete(ack);
      });
    },
    [socket]
  );

  const mediaRecorderRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recordingTimerRef = useRef(null);
  const recordingStartedAtRef = useRef(0);
  const recordingActionRef = useRef(null);

  const photoInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const docInputRef = useRef(null);

  const disabledReason = blockedHint || apiBlockedHint;
  const chatAllowed = !disabledReason;
  const isUploading = uploadProgress !== null;
  const isUploadingVoice = voiceUploadProgress !== null;
  const showSendButton = text.trim().length > 0 || Boolean(pendingMedia);

  useEffect(() => {
    activeChatIdRef.current = activeChatId || null;
  }, [activeChatId]);

  const scrollToBottom = useCallback((behavior = 'auto') => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior });
    });
  }, []);

  const stopTypingNow = useCallback(
    (targetId, groupMode = isGroup) => {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (isTypingSentRef.current && socket && targetId) {
        if (groupMode) {
          socket.emit('group:typing', { groupId: targetId, isTyping: false });
        } else {
          socket.emit('typing:stop', { receiverId: targetId });
        }
        isTypingSentRef.current = false;
      }
    },
    [socket, isGroup]
  );

  // Always stop all MediaStream audio tracks so browser mic indicator turns off
  const stopMicTracksAndTimer = useCallback(() => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
  }, []);

  const cancelActiveRecording = useCallback(() => {
    recordingActionRef.current = 'cancel';
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors if stream already ended
      }
    }
    mediaRecorderRef.current = null;
    audioChunksRef.current = [];
    stopMicTracksAndTimer();
    setIsRecording(false);
    setRecordingSeconds(0);
  }, [stopMicTracksAndTimer]);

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

  const cancelVoiceUpload = useCallback(() => {
    if (voiceUploadAbortRef.current) {
      voiceUploadAbortRef.current();
      voiceUploadAbortRef.current = null;
    }
    setVoiceUploadProgress(null);
    setSending(false);
  }, []);

  // Revoke object URL if pendingMedia is replaced or unmounted
  useEffect(() => {
    const currentUrl = pendingMedia?.previewUrl;
    return () => {
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [pendingMedia]);

  // Ensure mic tracks and uploads are always cleaned up on component unmount
  useEffect(
    () => () => {
      cancelActiveRecording();
      cancelVoiceUpload();
    },
    [cancelActiveRecording, cancelVoiceUpload]
  );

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

  const fetchInitialChat = useCallback(
    async (targetId, groupMode, isIgnored) => {
      setHistoryError('');
      setLoadingHistory(true);
      try {
        const endpoint = groupMode
          ? `/api/groups/${targetId}/messages?page=1&limit=${MESSAGES_PER_PAGE}`
          : `/api/messages/${targetId}?page=1&limit=${MESSAGES_PER_PAGE}`;

        const data = await apiFetch(endpoint);

        if (isIgnored?.()) return;
        setMessages(data.messages || []);
        setHasMore(Boolean(data.pagination?.hasMore));
        scrollToBottom('auto');

        if (!groupMode) {
          await apiFetch(`/api/messages/seen/${targetId}`, { method: 'PATCH' }).catch(() => {});
        }
      } catch (error) {
        if (isIgnored?.()) return;
        if (error.status === 403 || error.code === 'NOT_ALLOWED') {
          setApiBlockedHint(getFriendlyErrorMessage(error));
        } else {
          const friendlyMsg = getFriendlyErrorMessage(
            error,
            FRIENDLY_MESSAGES.LOAD_MESSAGES_FAILED
          );
          setHistoryError(friendlyMsg);
          toast.error(friendlyMsg, {
            action: {
              label: 'Try again',
              onClick: () => {
                if (activeChatIdRef.current === targetId) {
                  fetchInitialChat(
                    targetId,
                    groupMode,
                    () => activeChatIdRef.current !== targetId
                  );
                }
              },
            },
          });
          console.error('Failed to load chat history:', error.message);
        }
      } finally {
        if (!isIgnored?.()) {
          setLoadingHistory(false);
        }
      }
    },
    [scrollToBottom, toast]
  );

  // 1. Load initial chat history from MongoDB when a chat/group is opened
  useEffect(() => {
    if (!activeChatId) {
      setMessages([]);
      setHistoryError('');
      setApiBlockedHint('');
      setFailedMediaIds({});
      refreshedMediaIdsRef.current = new Set();
      clearSendError();
      setMenuOpen(false);
      setProfileSheetState(null);
      setGroupSheetOpen(false);
      setAttachMenuOpen(false);
      cancelActiveRecording();
      cancelVoiceUpload();
      clearPendingMedia();
      return undefined;
    }

    let ignore = false;
    const targetId = activeChatId;
    const groupMode = isGroup;

    setMessages([]);
    setPage(1);
    setHasMore(false);
    setText('');
    clearSendError();
    setHistoryError('');
    setApiBlockedHint('');
    setFailedMediaIds({});
    refreshedMediaIdsRef.current = new Set();
    setMenuOpen(false);
    setProfileSheetState(null);
    setGroupSheetOpen(false);
    setAttachMenuOpen(false);
    setLightboxMedia(null);
    cancelActiveRecording();
    cancelVoiceUpload();
    clearPendingMedia();

    fetchInitialChat(targetId, groupMode, () => ignore);

    return () => {
      ignore = true;
      stopTypingNow(targetId, groupMode);
      cancelActiveRecording();
      cancelVoiceUpload();
      clearPendingMedia();
    };
  }, [
    activeChatId,
    isGroup,
    fetchInitialChat,
    clearSendError,
    stopTypingNow,
    cancelActiveRecording,
    cancelVoiceUpload,
    clearPendingMedia,
  ]);

  const handleRetryHistory = () => {
    if (!activeChatId) return;
    const targetId = activeChatId;
    fetchInitialChat(
      targetId,
      isGroup,
      () => activeChatIdRef.current !== targetId
    );
  };

  // 2. Load older paginated messages
  const handleLoadOlder = async () => {
    if (!activeChatId || loadingOlder || !hasMore || !chatAllowed) return;

    const nextPage = page + 1;
    const container = messagesContainerRef.current;
    const prevScrollHeight = container ? container.scrollHeight : 0;

    setLoadingOlder(true);
    try {
      const endpoint = isGroup
        ? `/api/groups/${activeChatId}/messages?page=${nextPage}&limit=${MESSAGES_PER_PAGE}`
        : `/api/messages/${activeChatId}?page=${nextPage}&limit=${MESSAGES_PER_PAGE}`;

      const data = await apiFetch(endpoint);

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
      if (error.status === 403 || error.code === 'NOT_ALLOWED') {
        setApiBlockedHint(getFriendlyErrorMessage(error));
      } else {
        toast.error(error, {
          fallback: FRIENDLY_MESSAGES.LOAD_MESSAGES_FAILED,
        });
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  // 3. Real-time Socket.io listeners for the open chat or group
  useEffect(() => {
    if (!socket || !activeChatId || !user?._id) return undefined;

    const targetId = activeChatId;
    const myId = user._id;

    const handleReceiveMessage = (msg) => {
      if (isGroup) return;
      const belongsToOpenChat =
        (msg.sender === targetId && msg.receiver === myId) ||
        (msg.sender === myId && msg.receiver === targetId);

      if (!belongsToOpenChat) return;

      setMessages((prev) => {
        if (prev.some((existing) => existing._id === msg._id)) {
          return prev;
        }
        return [...prev, msg];
      });

      scrollToBottom('smooth');

      if (msg.sender === targetId) {
        socket.emit('message:seen', { senderId: targetId });
      }
    };

    const handleReceiveGroupMessage = (msg) => {
      if (!isGroup || msg.group !== targetId) return;

      setMessages((prev) => {
        if (prev.some((existing) => existing._id === msg._id)) {
          return prev;
        }
        return [...prev, msg];
      });

      scrollToBottom('smooth');
    };

    const handleMessagesSeen = ({ byUserId }) => {
      if (isGroup || byUserId !== targetId) return;

      setMessages((prev) =>
        prev.map((msg) =>
          msg.sender === myId && !msg.seen ? { ...msg, seen: true } : msg
        )
      );
    };

    socket.on('message:receive', handleReceiveMessage);
    socket.on('group:message:receive', handleReceiveGroupMessage);
    socket.on('message:seen', handleMessagesSeen);

    return () => {
      socket.off('message:receive', handleReceiveMessage);
      socket.off('group:message:receive', handleReceiveGroupMessage);
      socket.off('message:seen', handleMessagesSeen);
    };
  }, [socket, activeChatId, isGroup, user?._id, scrollToBottom]);

  // 4. Typing indicators
  const handleInputChange = (e) => {
    const value = e.target.value;
    setText(value);

    if (!socket || !activeChatId || !chatAllowed) return;

    if (value.trim().length > 0) {
      if (!isTypingSentRef.current) {
        if (isGroup) {
          socket.emit('group:typing', { groupId: activeChatId, isTyping: true });
        } else {
          socket.emit('typing:start', { receiverId: activeChatId });
        }
        isTypingSentRef.current = true;
      }

      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }

      typingTimeoutRef.current = setTimeout(() => {
        stopTypingNow(activeChatId, isGroup);
      }, 2000);
    } else {
      stopTypingNow(activeChatId, isGroup);
    }
  };

  // 5. File selection, validation & client-side image compression
  const handleFilePicked = async (e, category) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    setAttachMenuOpen(false);

    if (!rawFile) return;
    clearSendError();

    const validationError = validateClientMediaSelection(rawFile, category);
    if (validationError) {
      showSendToastError(validationError);
      return;
    }

    clearPendingMedia();

    if (category === 'image') {
      setPreparingMedia(true);
      try {
        const { file: compressedFile, compressed, originalSize } =
          await compressImageFile(rawFile);

        if (compressedFile.size > CLIENT_MEDIA_RULES.image.maxBytes) {
          showSendToastError(FRIENDLY_MESSAGES.FILE_TOO_LARGE);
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

  // 6. Voice message upload + socket send
  const sendVoiceSocketPayload = useCallback(
    (socketPayload, eventName) => {
      setSending(true);
      clearSendError();

      emitMessageWithTimeout(eventName, socketPayload, (ack) => {
        setSending(false);
        setVoiceUploadProgress(null);

        if (ack?.success && ack?.message) {
          clearSendError();
          setMessages((prev) => {
            if (prev.some((m) => m._id === ack.message._id)) return prev;
            return [...prev, ack.message];
          });
          scrollToBottom('smooth');
        } else if (ack?.code === 'NOT_ALLOWED' || ack?.statusCode === 403) {
          setApiBlockedHint(getFriendlyErrorMessage(ack));
        } else {
          setRetryableSendError(
            getFriendlyErrorMessage(ack, FRIENDLY_MESSAGES.MESSAGE_NOT_SENT),
            () => sendVoiceSocketPayload(socketPayload, eventName)
          );
        }
      });
    },
    [clearSendError, emitMessageWithTimeout, scrollToBottom, setRetryableSendError]
  );

  const uploadAndSendVoiceMessage = useCallback(
    async (voiceFile, durationSeconds, targetChatId, groupMode) => {
      if (!targetChatId) return;

      setSending(true);
      setVoiceUploadProgress(0);
      clearSendError();

      const { promise, abort } = uploadMediaWithProgress({
        file: voiceFile,
        ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
        duration: durationSeconds,
        onProgress: setVoiceUploadProgress,
      });
      voiceUploadAbortRef.current = abort;

      let uploaded;
      try {
        uploaded = await promise;
        voiceUploadAbortRef.current = null;
      } catch (err) {
        voiceUploadAbortRef.current = null;
        setVoiceUploadProgress(null);
        setSending(false);

        if (err.aborted) return;
        if (err.status === 403 || err.code === 'NOT_ALLOWED') {
          setApiBlockedHint(getFriendlyErrorMessage(err));
          return;
        }
        setRetryableSendError(
          getFriendlyErrorMessage(err, FRIENDLY_MESSAGES.UPLOAD_FAILED),
          () => uploadAndSendVoiceMessage(voiceFile, durationSeconds, targetChatId, groupMode)
        );
        return;
      }

      const eventName = groupMode ? 'group:message:send' : 'message:send';
      const socketPayload = {
        ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
        type: 'audio',
        duration: uploaded.duration || durationSeconds,
        file: uploaded.file,
      };

      sendVoiceSocketPayload(socketPayload, eventName);
    },
    [clearSendError, sendVoiceSocketPayload, setRetryableSendError]
  );

  // 7. Start voice recording with getUserMedia + MediaRecorder
  const handleStartRecording = async () => {
    if (
      !chatAllowed ||
      !activeChatId ||
      isRecording ||
      sending ||
      preparingMedia ||
      isUploading ||
      isUploadingVoice
    ) {
      return;
    }

    clearSendError();
    setAttachMenuOpen(false);
    stopTypingNow(activeChatId, isGroup);

    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof window.MediaRecorder === 'undefined'
    ) {
      showSendToastError(FRIENDLY_MESSAGES.MIC_UNSUPPORTED);
      return;
    }

    const recordingChatId = activeChatId;
    const recordingGroupMode = isGroup;

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      showSendToastError(getFriendlyMicError(err));
      return;
    }

    // If user switched chats or left while permission dialog was open, immediately release mic
    if (activeChatIdRef.current !== recordingChatId) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    const preferredMime = getSupportedAudioMimeType();
    let recorder;
    try {
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
    } catch (err) {
      stream.getTracks().forEach((track) => track.stop());
      showSendToastError(FRIENDLY_MESSAGES.RECORDING_FAILED);
      return;
    }

    mediaStreamRef.current = stream;
    mediaRecorderRef.current = recorder;
    audioChunksRef.current = [];
    recordingActionRef.current = null;
    recordingStartedAtRef.current = Date.now();

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        audioChunksRef.current.push(event.data);
      }
    };

    recorder.onerror = () => {
      stopMicTracksAndTimer();
      mediaRecorderRef.current = null;
      audioChunksRef.current = [];
      setIsRecording(false);
      setRecordingSeconds(0);
      showSendToastError(FRIENDLY_MESSAGES.RECORDING_FAILED);
    };

    recorder.onstop = () => {
      stopMicTracksAndTimer();
      mediaRecorderRef.current = null;

      const action = recordingActionRef.current;
      recordingActionRef.current = null;

      const elapsedSeconds = (Date.now() - recordingStartedAtRef.current) / 1000;
      const chunks = audioChunksRef.current;
      audioChunksRef.current = [];

      setIsRecording(false);
      setRecordingSeconds(0);

      if (action === 'cancel' || activeChatIdRef.current !== recordingChatId) {
        return;
      }

      const finalMime = (recorder.mimeType || preferredMime || 'audio/webm')
        .split(';')[0]
        .trim();
      const blob = new Blob(chunks, { type: finalMime });

      if (elapsedSeconds < 0.8 || blob.size < 200) {
        showSendToastError(FRIENDLY_MESSAGES.RECORDING_EMPTY);
        return;
      }

      const finalDuration = Math.min(
        MAX_VOICE_SECONDS,
        Math.max(1, Math.round(elapsedSeconds))
      );
      const voiceFile = new File(
        [blob],
        `voice-${Date.now()}${audioExtensionFromMime(finalMime)}`,
        { type: finalMime }
      );

      uploadAndSendVoiceMessage(
        voiceFile,
        finalDuration,
        recordingChatId,
        recordingGroupMode
      );
    };

    setIsRecording(true);
    setRecordingSeconds(0);

    recordingTimerRef.current = setInterval(() => {
      const elapsed = Math.floor((Date.now() - recordingStartedAtRef.current) / 1000);
      setRecordingSeconds(Math.min(MAX_VOICE_SECONDS, elapsed));

      // Auto-stop and send when reaching the 5-minute (300s) limit
      if (elapsed >= MAX_VOICE_SECONDS && mediaRecorderRef.current?.state === 'recording') {
        recordingActionRef.current = 'send';
        mediaRecorderRef.current.stop();
      }
    }, 250);

    recorder.start(250);
  };

  const handleStopAndSendRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    recordingActionRef.current = 'send';
    recorder.stop();
  };

  // 8. Send text or non-voice media + emit Socket.io message
  const emitOutgoingPayload = useCallback(
    (eventName, messagePayload, hasUploadedMedia, targetChatId) => {
      setSending(true);
      clearSendError();

      emitMessageWithTimeout(eventName, messagePayload, (ack) => {
        setSending(false);
        setUploadProgress(null);

        if (ack?.success && ack?.message) {
          clearSendError();
          if (activeChatIdRef.current === targetChatId) {
            setText('');
            if (hasUploadedMedia) clearPendingMedia();
            setMessages((prev) => {
              if (prev.some((m) => m._id === ack.message._id)) return prev;
              return [...prev, ack.message];
            });
            scrollToBottom('smooth');
          }
        } else if (ack?.code === 'NOT_ALLOWED' || ack?.statusCode === 403) {
          if (activeChatIdRef.current === targetChatId) {
            setApiBlockedHint(getFriendlyErrorMessage(ack));
          }
        } else {
          setRetryableSendError(
            getFriendlyErrorMessage(ack, FRIENDLY_MESSAGES.MESSAGE_NOT_SENT),
            () =>
              emitOutgoingPayload(
                eventName,
                messagePayload,
                hasUploadedMedia,
                targetChatId
              )
          );
        }
      });
    },
    [
      clearPendingMedia,
      clearSendError,
      emitMessageWithTimeout,
      scrollToBottom,
      setRetryableSendError,
    ]
  );

  const sendMediaOrText = useCallback(
    async ({ targetChatId, groupMode, mediaItem, messageText }) => {
      if (!targetChatId) return;

      setSending(true);
      clearSendError();

      let messagePayload = {
        ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
        type: 'text',
        text: messageText,
      };

      const hadMedia = Boolean(mediaItem);

      if (mediaItem) {
        setUploadProgress(0);
        const { promise, abort } = uploadMediaWithProgress({
          file: mediaItem.file,
          ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
          onProgress: setUploadProgress,
        });
        uploadAbortRef.current = abort;

        try {
          const uploaded = await promise;
          uploadAbortRef.current = null;
          messagePayload = {
            ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
            type: uploaded.type,
            text: messageText,
            file: uploaded.file,
          };
        } catch (err) {
          uploadAbortRef.current = null;
          setUploadProgress(null);
          setSending(false);

          if (err.aborted) return;
          if (err.status === 403 || err.code === 'NOT_ALLOWED') {
            if (activeChatIdRef.current === targetChatId) {
              setApiBlockedHint(getFriendlyErrorMessage(err));
              clearPendingMedia();
            }
            return;
          }
          setRetryableSendError(
            getFriendlyErrorMessage(err, FRIENDLY_MESSAGES.UPLOAD_FAILED),
            () =>
              sendMediaOrText({
                targetChatId,
                groupMode,
                mediaItem,
                messageText,
              })
          );
          return;
        }
      }

      const eventName = groupMode ? 'group:message:send' : 'message:send';
      emitOutgoingPayload(eventName, messagePayload, hadMedia, targetChatId);
    },
    [
      clearPendingMedia,
      clearSendError,
      emitOutgoingPayload,
      setRetryableSendError,
    ]
  );

  const handleSend = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    const trimmed = text.trim();
    if (!activeChatId || sending || preparingMedia || !chatAllowed) {
      return;
    }

    if (!pendingMedia && !trimmed) return;

    stopTypingNow(activeChatId, isGroup);
    await sendMediaOrText({
      targetChatId: activeChatId,
      groupMode: isGroup,
      mediaItem: pendingMedia,
      messageText: trimmed,
    });
  };

  const handleBlockClick = async () => {
    if (!selectedUser?._id || isGroup) return;
    setMenuOpen(false);
    stopTypingNow(selectedUser._id, false);
    cancelActiveRecording();
    cancelVoiceUpload();
    clearPendingMedia();
    await onBlockUser(selectedUser._id);
  };

  const handleOpenImageLightbox = async (msg) => {
    if (!msg?.file) return;
    let url = msg.file.url;
    if (
      msg.file.expiresAt &&
      Date.now() >= msg.file.expiresAt - 30000 &&
      !refreshedMediaIdsRef.current.has(msg._id)
    ) {
      const freshUrl = await handleRefreshExpiredFile(msg._id);
      if (!freshUrl) return;
      url = freshUrl;
    }
    setLightboxMedia({ ...msg.file, url, messageId: msg._id });
  };

  const renderMessageContent = (msg) => {
    const msgType = msg.type || 'text';
    const senderId = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
    const isMine = senderId === user._id;
    const isMediaType = ['image', 'video', 'audio', 'document'].includes(msgType);
    const isUnavailable =
      isMediaType &&
      (Boolean(msg.file?.unavailable) ||
        Boolean(failedMediaIds[msg._id]) ||
        !msg.file?.url);

    return (
      <>
        {isUnavailable && (
          <div className="msg-file-unavailable" role="status">
            <span className="msg-unavailable-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
              </svg>
            </span>
            <div className="msg-unavailable-copy">
              <div className="msg-unavailable-title">
                {FRIENDLY_MESSAGES.FILE_UNAVAILABLE}
              </div>
              {msg.file?.name && (
                <div className="msg-unavailable-name" title={msg.file.name}>
                  {msg.file.name}
                </div>
              )}
            </div>
          </div>
        )}

        {!isUnavailable && msgType === 'image' && (
          <button
            type="button"
            className="msg-image-btn"
            onClick={() => handleOpenImageLightbox(msg)}
            aria-label={`Preview ${msg.file.name || 'image'}`}
          >
            <img
              src={msg.file.url}
              alt={msg.file.name || 'Shared photo'}
              className="msg-image"
              loading="lazy"
              decoding="async"
              onError={() => handleRefreshExpiredFile(msg._id)}
            />
          </button>
        )}

        {!isUnavailable && msgType === 'video' && (
          <video
            src={msg.file.url}
            className="msg-video"
            controls
            preload="none"
            playsInline
            onError={() => handleRefreshExpiredFile(msg._id)}
          />
        )}

        {!isUnavailable && msgType === 'audio' && (
          <AudioMessagePlayer
            src={msg.file.url}
            duration={msg.file?.duration || msg.duration || 0}
            isMine={isMine}
            messageId={msg._id}
            unavailable={isUnavailable}
            onRefreshUrl={handleRefreshExpiredFile}
          />
        )}

        {!isUnavailable && msgType === 'document' && (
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
              onClick={() =>
                downloadMediaFile(msg.file.url, msg.file.name, {
                  messageId: msg._id,
                  expiresAt: msg.file.expiresAt,
                  onUrlRefreshed: applyRefreshedMediaUrl,
                  onUnavailable: markMediaUnavailable,
                })
              }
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

  if (!activeTarget) {
    return (
      <main className="chat-window">
        <div className="chat-empty">
          <div className="chat-empty-pill">Select an accepted contact to start chatting</div>
        </div>
      </main>
    );
  }

  const isOnline = !isGroup && chatAllowed && onlineUserIds.has(selectedUser._id);

  return (
    <main className="chat-window">
      {/* Chat header */}
      <ChatHeader
        activeTarget={activeTarget}
        isGroup={isGroup}
        memberCount={selectedGroup?.members?.length || 0}
        isOnline={isOnline}
        chatAllowed={chatAllowed}
        isPartnerTyping={isPartnerTyping}
        onBack={onBack}
        otherUnreadCount={otherUnreadCount}
        menuRef={menuRef}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((prev) => !prev)}
        onBlockClick={handleBlockClick}
        profileTriggerRef={headerProfileTriggerRef}
        onOpenProfile={() => {
          if (isGroup && selectedGroup) {
            setGroupSheetOpen(true);
          } else if (selectedUser?._id) {
            setProfileSheetState({ userId: selectedUser._id, fromGroup: false });
          }
        }}
      />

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
        ) : historyError && messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-history-error">
              <div className="chat-empty-pill">{historyError}</div>
              <button
                type="button"
                className="retry-inline-btn"
                onClick={handleRetryHistory}
              >
                Try again
              </button>
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-pill">
              {chatAllowed
                ? `No messages yet. Say hello to ${activeTarget.name}!`
                : 'Messages cannot be loaded for this conversation.'}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const senderId = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
            const isMine = senderId === user._id;
            const currentDateStr = new Date(msg.createdAt).toDateString();
            const prevDateStr =
              idx > 0 ? new Date(messages[idx - 1].createdAt).toDateString() : null;
            const showDivider = currentDateStr !== prevDateStr;

            return (
              <React.Fragment key={msg._id}>
                {showDivider && (
                  <div className="date-divider">{formatDateDivider(msg.createdAt)}</div>
                )}

                {msg.type === 'system' ? (
                  msg.callMeta ? (
                    (() => {
                      const meta = msg.callMeta;
                      const isVideo = meta.callType === 'video';
                      const isOutgoing = String(meta.callerId || senderId) === user._id;
                      const status = meta.status;
                      const isMissed = status === 'missed' || status === 'busy';
                      const isAnswered = status === 'answered' || status === 'completed';

                      let titleText = msg.text;
                      if (isMissed) {
                        titleText = `Missed ${isVideo ? 'video' : 'voice'} call`;
                      } else if (isAnswered) {
                        titleText = `${isVideo ? 'Video' : 'Voice'} call, ${formatCallCardDuration(
                          meta.duration
                        )}`;
                      } else if (status === 'declined' || status === 'rejected') {
                        titleText = `Declined ${isVideo ? 'video' : 'voice'} call`;
                      } else if (status === 'cancelled') {
                        titleText = `Cancelled ${isVideo ? 'video' : 'voice'} call`;
                      }

                      return (
                        <div className={`call-chat-card ${isMissed ? 'is-missed' : ''}`}>
                          <div className="call-chat-card-left">
                            <span
                              className={`call-chat-icon ${
                                isMissed ? 'missed' : isOutgoing ? 'outgoing' : 'incoming'
                              }`}
                              aria-hidden="true"
                            >
                              {isVideo ? (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <polygon points="23 7 16 12 23 17 23 7" />
                                  <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
                                </svg>
                              ) : (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                                </svg>
                              )}
                            </span>

                            <div className="call-chat-info">
                              <div className={`call-chat-title ${isMissed ? 'missed' : ''}`}>
                                <span
                                  className={`call-dir-icon ${
                                    isMissed ? 'missed' : isOutgoing ? 'outgoing' : 'incoming'
                                  }`}
                                  aria-label={isOutgoing ? 'Outgoing call' : 'Incoming call'}
                                >
                                  {isOutgoing ? '↗' : '↙'}
                                </span>{' '}
                                {titleText}
                              </div>
                              <div className="call-chat-time">
                                {isOutgoing ? 'Outgoing' : 'Incoming'} ·{' '}
                                {formatCallCardTime(msg.createdAt)}
                              </div>
                            </div>
                          </div>

                          {!isGroup && chatAllowed && (
                            <button
                              type="button"
                              className="call-chat-back-btn"
                              disabled={!isConnected || callState !== 'idle'}
                              onClick={() => startCall(selectedUser, isVideo ? 'video' : 'audio')}
                            >
                              Call back
                            </button>
                          )}
                        </div>
                      );
                    })()
                  ) : (
                    <div className="date-divider">{msg.text}</div>
                  )
                ) : (
                  <div className={`message-row ${isMine ? 'mine' : 'theirs'}`}>
                    <div className="message-bubble">
                      {isGroup && !isMine && msg.sender?.name && (
                        msg.sender?._id ? (
                          <button
                            type="button"
                            className="msg-group-sender msg-group-sender-btn"
                            onClick={() =>
                              setProfileSheetState({
                                userId: msg.sender._id,
                                fromGroup: false,
                              })
                            }
                          >
                            {msg.sender.name}
                          </button>
                        ) : (
                          <div className="msg-group-sender">{msg.sender.name}</div>
                        )
                      )}
                      {renderMessageContent(msg)}
                      <div className="message-meta">
                        <span>{formatMessageTime(msg.createdAt)}</span>
                        {!isGroup && isMine && (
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
                )}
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

      {/* Bottom Bar: Recording Bar OR Voice Upload Progress OR Standard Input Bar */}
      {isRecording ? (
        <div className="chat-input-bar recording-bar" role="region" aria-label="Voice recording">
          <div className="recording-status">
            <span className="rec-dot" aria-hidden="true" />
            <span className="rec-timer">{formatDuration(recordingSeconds)}</span>
            <span className="rec-limit">/ 05:00</span>
          </div>

          <button
            type="button"
            className="icon-btn rec-cancel-btn"
            onClick={cancelActiveRecording}
            aria-label="Cancel voice recording"
            title="Cancel recording"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6" />
              <path d="M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
          </button>

          <button
            type="button"
            className="send-btn"
            onClick={handleStopAndSendRecording}
            aria-label="Send voice message"
            title="Send voice message"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
            </svg>
          </button>
        </div>
      ) : isUploadingVoice ? (
        <div className="chat-input-bar voice-upload-bar">
          <div className="media-preview-info">
            <div className="user-name">Uploading voice message...</div>
            <div className="upload-progress-wrap">
              <div className="upload-progress-track">
                <div
                  className="upload-progress-fill"
                  style={{ width: `${voiceUploadProgress}%` }}
                />
              </div>
              <span className="upload-progress-label">{voiceUploadProgress}%</span>
            </div>
          </div>
          <button
            type="button"
            className="action-btn action-danger"
            onClick={cancelVoiceUpload}
          >
            Cancel
          </button>
        </div>
      ) : (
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
                : `Message ${activeTarget.name}...`
            }
            value={text}
            onChange={handleInputChange}
            maxLength={pendingMedia ? 1000 : 4000}
            disabled={!chatAllowed || isUploading}
          />

          {showSendButton ? (
            <button
              type="submit"
              className="send-btn"
              disabled={sending || preparingMedia || !isConnected || !chatAllowed}
              aria-label="Send message"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="send-btn mic-btn"
              disabled={sending || preparingMedia || !isConnected || !chatAllowed}
              onClick={handleStartRecording}
              aria-label="Record voice message"
              title="Record voice message"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" y1="19" x2="12" y2="23" />
                <line x1="8" y1="23" x2="16" y2="23" />
              </svg>
            </button>
          )}
        </form>
      )}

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
                  downloadMediaFile(lightboxMedia.url, lightboxMedia.name || 'photo', {
                    messageId: lightboxMedia.messageId,
                    expiresAt: lightboxMedia.expiresAt,
                    onUrlRefreshed: applyRefreshedMediaUrl,
                    onUnavailable: markMediaUnavailable,
                  })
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
              onError={() =>
                lightboxMedia.messageId && handleRefreshExpiredFile(lightboxMedia.messageId)
              }
            />
          </div>
        </div>
      )}

      <GroupMembersSheet
        group={selectedGroup}
        isOpen={Boolean(isGroup && groupSheetOpen)}
        onClose={() => setGroupSheetOpen(false)}
        returnFocusRef={headerProfileTriggerRef}
        onSelectMember={(memberId) => {
          setGroupSheetOpen(false);
          setProfileSheetState({ userId: memberId, fromGroup: true });
        }}
      />

      <UserProfileSheet
        userId={profileSheetState?.userId}
        isOpen={Boolean(profileSheetState?.userId)}
        onClose={() => setProfileSheetState(null)}
        onBack={
          profileSheetState?.fromGroup
            ? () => {
                setProfileSheetState(null);
                setGroupSheetOpen(true);
              }
            : null
        }
        returnFocusRef={headerProfileTriggerRef}
        onMessageUser={onOpenDirectChat}
        onBlockUser={onBlockUser}
        onUnblockUser={onUnblockUser}
      />
    </main>
  );
};

export default ChatWindow;
