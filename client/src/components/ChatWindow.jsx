import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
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
import Avatar from './Avatar';
import { UserProfileSheet } from './UserProfileSheet';
import GroupInfoSheet from './GroupInfoSheet';
import CallLogBubble from './CallLogBubble';
import MessageInfoSheet from './MessageInfoSheet';
import ForwardMessageModal from './ForwardMessageModal';
import { MessageActionSheet, DeleteConfirmModal } from './MessageDialogs';
import { useToast } from '../context/ToastContext';
import { useCall } from '../context/CallContext';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';

const MESSAGES_PER_PAGE = 30;
const DELETE_EVERYONE_WINDOW_MS = 48 * 60 * 60 * 1000;

const getMessageSnippet = (msg) => {
  if (!msg) return '';
  if (msg.deletedForEveryone) return 'This message was deleted';
  if (msg.text) return msg.text;
  if (msg.type === 'image') return 'Photo';
  if (msg.type === 'video') return 'Video';
  if (msg.type === 'audio') return 'Voice message';
  if (msg.type === 'document') return msg.fileName || msg.file?.name || 'Document';
  return 'Message';
};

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
  selectedGroup = null,
  contacts = [],
  groups = [],
  onBack,
  isPartnerTyping,
  partnerTypingText = '',
  blockedHint,
  onBlockUser,
  onUnblockUser,
  onOpenDirectChat,
  onGroupUpdated,
  onGroupRemoved,
  otherUnreadCount = 0,
}) => {
  const { user } = useAuth();
  const { socket, isConnected, onlineUserIds } = useSocket();
  const { toast } = useToast();
  const {
    startCall,
    startGroupCall,
    joinGroupCall,
    checkActiveGroupCall,
    activeGroupCalls,
    callState,
    activeCall,
  } = useCall();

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

  // Phase C interactive messaging state (reply, @mention, forward, info, pins, select/delete)
  const [replyingTo, setReplyingTo] = useState(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState('');
  const [activePinIndex, setActivePinIndex] = useState(0);
  const [mentionQuery, setMentionQuery] = useState(null); // { start, end, query }
  const [pickedMentions, setPickedMentions] = useState([]); // [{ _id, name, username, token }]
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [actionMenuMsg, setActionMenuMsg] = useState(null);
  const [infoModalMsg, setInfoModalMsg] = useState(null);
  const [forwardModalMsg, setForwardModalMsg] = useState(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedMsgIds, setSelectedMsgIds] = useState([]);
  const [deleteModalState, setDeleteModalState] = useState(null); // { ids, canDeleteForEveryone }
  const [deletingMessages, setDeletingMessages] = useState(false);

  const messagesContainerRef = useRef(null);
  const messagesEndRef = useRef(null);
  const composerInputRef = useRef(null);
  const messageNodeRefs = useRef(new Map());
  const longPressTimerRef = useRef(null);
  const highlightTimerRef = useRef(null);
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

  const myGroupEntry = isGroup
    ? (selectedGroup?.members || []).find(
        (m) => (m.user?._id || m.user) === user?._id
      )
    : null;
  const isGroupAdmin = myGroupEntry?.role === 'admin';
  const groupAdminOnlyMessage =
    isGroup &&
    Boolean(selectedGroup?.settings?.onlyAdminsCanMessage) &&
    !isGroupAdmin;
  const canPinInGroup =
    isGroup &&
    (isGroupAdmin || !selectedGroup?.settings?.onlyAdminsCanPin);
  const pinnedItems = useMemo(
    () => (isGroup ? selectedGroup?.pinnedMessages || [] : []),
    [isGroup, selectedGroup?.pinnedMessages]
  );
  const pinnedMessageIdSet = useMemo(
    () => new Set(pinnedItems.map((p) => p?.message?._id).filter(Boolean)),
    [pinnedItems]
  );

  const mentionCandidates = useMemo(() => {
    if (!isGroup || !mentionQuery) return [];
    const q = mentionQuery.query.toLowerCase();
    return (selectedGroup?.members || [])
      .map((m) => m.user)
      .filter((u) => {
        if (!u?._id || u._id === user?._id) return false;
        if (!q) return true;
        return (
          (u.name || '').toLowerCase().includes(q) ||
          (u.username || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 6);
  }, [isGroup, mentionQuery, selectedGroup?.members, user?._id]);

  const disabledReason = blockedHint || apiBlockedHint;
  const chatAllowed = !disabledReason;
  const canSendInChat = chatAllowed && !groupAdminOnlyMessage;
  const isUploading = uploadProgress !== null;
  const isUploadingVoice = voiceUploadProgress !== null;
  const showSendButton = text.trim().length > 0 || Boolean(pendingMedia);

  useEffect(() => {
    setApiBlockedHint('');
  }, [selectedGroup?.settings?.onlyAdminsCanMessage, myGroupEntry?.role]);

  useEffect(() => {
    activeChatIdRef.current = activeChatId || null;
  }, [activeChatId]);

  useEffect(() => {
    if (isGroup && chatAllowed && isConnected && activeChatId) {
      checkActiveGroupCall(activeChatId);
    }
  }, [isGroup, chatAllowed, isConnected, activeChatId, checkActiveGroupCall]);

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

  // Ensure mic tracks, timers, and uploads are always cleaned up on component unmount
  useEffect(
    () => () => {
      cancelActiveRecording();
      cancelVoiceUpload();
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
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

        if (groupMode) {
          if (socket?.connected) {
            socket.emit('group:message:seen', { groupId: targetId });
          } else {
            await apiFetch(`/api/groups/${targetId}/messages/seen`, { method: 'PATCH' }).catch(() => {});
          }
        } else {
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
    [scrollToBottom, socket, toast]
  );

  // 1. Load initial chat history from MongoDB when a chat/group is opened
  useEffect(() => {
    setReplyingTo(null);
    setHighlightedMsgId('');
    setActivePinIndex(0);
    setMentionQuery(null);
    setPickedMentions([]);
    setActionMenuMsg(null);
    setInfoModalMsg(null);
    setForwardModalMsg(null);
    setSelectionMode(false);
    setSelectedMsgIds([]);
    setDeleteModalState(null);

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
        const existingCallIds = new Set(
          prev.map((m) => m.callMeta?.callId).filter(Boolean).map(String)
        );
        const uniqueOlder = older.filter(
          (m) =>
            !existingIds.has(m._id) &&
            !(m.callMeta?.callId && existingCallIds.has(String(m.callMeta.callId)))
        );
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
        const incomingCallId = msg.callMeta?.callId ? String(msg.callMeta.callId) : '';
        if (
          prev.some(
            (existing) =>
              existing._id === msg._id ||
              (incomingCallId && String(existing.callMeta?.callId || '') === incomingCallId)
          )
        ) {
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
        const incomingCallId = msg.callMeta?.callId ? String(msg.callMeta.callId) : '';
        if (
          prev.some(
            (existing) =>
              existing._id === msg._id ||
              (incomingCallId && String(existing.callMeta?.callId || '') === incomingCallId)
          )
        ) {
          return prev;
        }
        return [...prev, msg];
      });

      scrollToBottom('smooth');

      const incomingSenderId = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
      if (incomingSenderId !== myId && msg.type !== 'system') {
        socket.emit('group:message:seen', { groupId: targetId });
      }
    };

    const handleMessagesSeen = ({ byUserId }) => {
      if (isGroup || byUserId !== targetId) return;

      setMessages((prev) =>
        prev.map((msg) =>
          msg.sender === myId && !msg.seen ? { ...msg, seen: true } : msg
        )
      );
    };

    const handleGroupMessageReceipt = ({ groupId, userId: readerId, messageIds }) => {
      if (!isGroup || groupId !== targetId || readerId === myId || !Array.isArray(messageIds)) {
        return;
      }
      const seenSet = new Set(messageIds);
      setMessages((prev) =>
        prev.map((msg) => {
          if (!seenSet.has(msg._id)) return msg;
          return {
            ...msg,
            seenCount: Math.max(msg.seenCount || 0, 1),
            deliveredCount: Math.max(msg.deliveredCount || 0, 1),
          };
        })
      );
    };

    const handleMessageDeleted = ({
      messageId,
      scope,
      conversationType,
      groupId,
      senderId,
      receiverId,
      partnerId,
      text: deletedText,
    }) => {
      if (!messageId) return;
      const matchesGroup = isGroup && conversationType === 'group' && groupId === targetId;
      const matchesDm =
        !isGroup &&
        conversationType === 'direct' &&
        ((senderId === targetId && receiverId === myId) ||
          (senderId === myId && receiverId === targetId) ||
          partnerId === targetId);
      if (!matchesGroup && !matchesDm) return;

      setSelectedMsgIds((prev) => prev.filter((id) => id !== messageId));
      if (scope === 'everyone') {
        setReplyingTo((prev) => (prev?._id === messageId ? null : prev));
      }

      if (scope === 'me') {
        setMessages((prev) => prev.filter((m) => m._id !== messageId));
        setLightboxMedia((prev) => (prev?.messageId === messageId ? null : prev));
        return;
      }

      if (scope === 'everyone') {
        const placeholder = deletedText || 'This message was deleted';
        setLightboxMedia((prev) => (prev?.messageId === messageId ? null : prev));
        setMessages((prev) =>
          prev.map((m) => {
            let updated = m;
            if (m._id === messageId) {
              updated = {
                ...m,
                type: 'text',
                text: placeholder,
                file: undefined,
                duration: 0,
                mentions: [],
                forwarded: false,
                deletedForEveryone: true,
              };
            }
            if (updated.replyTo?._id === messageId) {
              updated = {
                ...updated,
                replyTo: {
                  ...updated.replyTo,
                  type: 'text',
                  text: placeholder,
                  fileName: '',
                  deletedForEveryone: true,
                },
              };
            }
            return updated;
          })
        );
      }
    };

    socket.on('message:receive', handleReceiveMessage);
    socket.on('group:message:receive', handleReceiveGroupMessage);
    socket.on('message:seen', handleMessagesSeen);
    socket.on('group:message:receipt', handleGroupMessageReceipt);
    socket.on('message:deleted', handleMessageDeleted);

    return () => {
      socket.off('message:receive', handleReceiveMessage);
      socket.off('group:message:receive', handleReceiveGroupMessage);
      socket.off('message:seen', handleMessagesSeen);
      socket.off('group:message:receipt', handleGroupMessageReceipt);
      socket.off('message:deleted', handleMessageDeleted);
    };
  }, [socket, activeChatId, isGroup, user?._id, scrollToBottom]);

  // 4. Typing indicators & @mention detection
  const updateMentionAutocomplete = useCallback(
    (nextText, cursorPos) => {
      if (!isGroup) {
        setMentionQuery(null);
        return;
      }
      const pos = typeof cursorPos === 'number' ? cursorPos : nextText.length;
      const beforeCursor = nextText.slice(0, pos);
      const match = /(?:^|[\s(])@([a-zA-Z0-9_\s]{0,24})$/.exec(beforeCursor);
      if (match) {
        const atIdx = beforeCursor.lastIndexOf('@');
        setMentionQuery({ start: atIdx, end: pos, query: match[1] });
        setMentionActiveIdx(0);
      } else {
        setMentionQuery(null);
      }
    },
    [isGroup]
  );

  const insertMention = useCallback(
    (memberUser) => {
      if (!memberUser?._id || !mentionQuery) return;
      const tokenHandle = memberUser.username
        ? `@${memberUser.username}`
        : `@${(memberUser.name || 'member').split(/\s+/)[0]}`;
      const before = text.slice(0, mentionQuery.start);
      const after = text.slice(mentionQuery.end);
      const nextText = `${before}${tokenHandle} ${after}`;
      const nextCursorPos = before.length + tokenHandle.length + 1;

      setText(nextText);
      setPickedMentions((prev) => {
        if (prev.some((m) => m._id === memberUser._id)) return prev;
        return [
          ...prev,
          {
            _id: memberUser._id,
            name: memberUser.name,
            username: memberUser.username || '',
            token: tokenHandle,
          },
        ];
      });
      setMentionQuery(null);
      setMentionActiveIdx(0);

      requestAnimationFrame(() => {
        if (composerInputRef.current) {
          composerInputRef.current.focus();
          composerInputRef.current.setSelectionRange?.(nextCursorPos, nextCursorPos);
        }
      });
    },
    [mentionQuery, text]
  );

  const handleComposerKeyDown = (e) => {
    if (!mentionQuery || mentionCandidates.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setMentionActiveIdx((prev) => (prev + 1) % mentionCandidates.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setMentionActiveIdx((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const chosen = mentionCandidates[mentionActiveIdx] || mentionCandidates[0];
      if (chosen) insertMention(chosen);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setMentionQuery(null);
    }
  };

  const handleInputChange = (e) => {
    const value = e.target.value;
    setText(value);
    updateMentionAutocomplete(value, e.target.selectionStart);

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
        ...(replyingTo?._id ? { replyTo: replyingTo._id } : {}),
      };

      setReplyingTo(null);
      sendVoiceSocketPayload(socketPayload, eventName);
    },
    [clearSendError, replyingTo?._id, sendVoiceSocketPayload, setRetryableSendError]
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
            setReplyingTo(null);
            setPickedMentions([]);
            setMentionQuery(null);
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
    async ({
      targetChatId,
      groupMode,
      mediaItem,
      messageText,
      replyToId = null,
      mentionIds = [],
    }) => {
      if (!targetChatId) return;

      setSending(true);
      clearSendError();

      let messagePayload = {
        ...(groupMode ? { groupId: targetChatId } : { receiverId: targetChatId }),
        type: 'text',
        text: messageText,
        ...(replyToId ? { replyTo: replyToId } : {}),
        ...(groupMode && mentionIds.length > 0 ? { mentions: mentionIds } : {}),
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
            ...(replyToId ? { replyTo: replyToId } : {}),
            ...(groupMode && mentionIds.length > 0 ? { mentions: mentionIds } : {}),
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
                replyToId,
                mentionIds,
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

    const activeMentionIds = isGroup
      ? pickedMentions
          .filter((m) => trimmed.toLowerCase().includes(m.token.toLowerCase()))
          .map((m) => m._id)
      : [];

    stopTypingNow(activeChatId, isGroup);
    await sendMediaOrText({
      targetChatId: activeChatId,
      groupMode: isGroup,
      mediaItem: pendingMedia,
      messageText: trimmed,
      replyToId: replyingTo?._id || null,
      mentionIds: activeMentionIds,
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

  const getSenderDisplayName = useCallback(
    (msg) => {
      if (!msg) return '';
      const sid = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
      if (sid === user?._id) return 'You';
      if (typeof msg.sender === 'object' && msg.sender?.name) return msg.sender.name;
      if (!isGroup && selectedUser?.name) return selectedUser.name;
      return 'Member';
    },
    [isGroup, selectedUser?.name, user?._id]
  );

  const triggerMessageHighlight = useCallback((targetId) => {
    setHighlightedMsgId(targetId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMsgId('');
    }, 1800);
  }, []);

  const jumpToMessage = useCallback(
    async (targetMsgId) => {
      if (!targetMsgId || !activeChatId) return;
      const existingNode = messageNodeRefs.current.get(targetMsgId);
      if (existingNode) {
        existingNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
        triggerMessageHighlight(targetMsgId);
        return;
      }

      if (!hasMore) {
        toast.info('Original message is not in this chat history.');
        return;
      }

      try {
        const aroundEndpoint = isGroup
          ? `/api/groups/${activeChatId}/messages?around=${encodeURIComponent(targetMsgId)}&limit=${MESSAGES_PER_PAGE}`
          : `/api/messages/${activeChatId}?around=${encodeURIComponent(targetMsgId)}&limit=${MESSAGES_PER_PAGE}`;
        const aroundRes = await apiFetch(aroundEndpoint);
        const targetPage = aroundRes?.pagination?.page || 1;
        const maxSteps = Math.min(targetPage, page + 6);

        let merged = [...messages];
        let nextPageToLoad = page + 1;
        let lastHasMore = Boolean(aroundRes?.pagination?.hasMore);

        while (nextPageToLoad <= maxSteps) {
          const ep = isGroup
            ? `/api/groups/${activeChatId}/messages?page=${nextPageToLoad}&limit=${MESSAGES_PER_PAGE}`
            : `/api/messages/${activeChatId}?page=${nextPageToLoad}&limit=${MESSAGES_PER_PAGE}`;
          const pageData = await apiFetch(ep);
          const batch = pageData?.messages || [];
          const seenIds = new Set(merged.map((m) => m._id));
          merged = [...batch.filter((m) => !seenIds.has(m._id)), ...merged];
          lastHasMore = Boolean(pageData?.pagination?.hasMore);
          if (merged.some((m) => m._id === targetMsgId) || !lastHasMore) break;
          nextPageToLoad += 1;
        }

        const finalPage = nextPageToLoad > page ? nextPageToLoad : page;
        if (merged.length > messages.length) {
          setMessages(merged);
          setPage(finalPage);
          setHasMore(lastHasMore);
        }

        if (merged.some((m) => m._id === targetMsgId)) {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const node = messageNodeRefs.current.get(targetMsgId);
              if (node) {
                node.scrollIntoView({ behavior: 'smooth', block: 'center' });
                triggerMessageHighlight(targetMsgId);
              }
            });
          });
        } else {
          toast.info('Scroll up to view that older message.');
        }
      } catch {
        toast.info('Could not jump to that message right now.');
      }
    },
    [activeChatId, hasMore, isGroup, messages, page, toast, triggerMessageHighlight]
  );

  const canDeleteMsgForEveryone = useCallback(
    (msg) => {
      if (!msg || msg.type === 'system' || msg.deletedForEveryone) return false;
      const senderId = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
      if (isGroup && isGroupAdmin) return true;
      if (senderId !== user?._id) return false;
      const ageMs = Date.now() - new Date(msg.createdAt).getTime();
      return ageMs <= DELETE_EVERYONE_WINDOW_MS;
    },
    [isGroup, isGroupAdmin, user?._id]
  );

  const openDeleteModalForIds = useCallback(
    (ids = []) => {
      const targetMsgs = ids
        .map((id) => messages.find((m) => m._id === id))
        .filter(Boolean);
      if (targetMsgs.length === 0) return;
      const allEligibleForEveryone = targetMsgs.every((m) => canDeleteMsgForEveryone(m));
      setDeleteModalState({
        ids: targetMsgs.map((m) => m._id),
        canDeleteForEveryone: allEligibleForEveryone,
      });
    },
    [canDeleteMsgForEveryone, messages]
  );

  const executeDelete = useCallback(
    async (ids, scope) => {
      if (!Array.isArray(ids) || ids.length === 0 || deletingMessages) return;
      setDeletingMessages(true);
      try {
        if (ids.length === 1) {
          await apiFetch(`/api/messages/${ids[0]}?scope=${scope}`, {
            method: 'DELETE',
          });
        } else {
          await apiFetch('/api/messages/bulk-delete', {
            method: 'POST',
            body: { messageIds: ids, scope },
          });
        }

        const deletedSet = new Set(ids);
        if (scope === 'me') {
          setMessages((prev) => prev.filter((m) => !deletedSet.has(m._id)));
          setLightboxMedia((prev) => (prev && deletedSet.has(prev.messageId) ? null : prev));
        } else {
          setLightboxMedia((prev) => (prev && deletedSet.has(prev.messageId) ? null : prev));
          setMessages((prev) =>
            prev.map((m) => {
              let next = m;
              if (deletedSet.has(m._id)) {
                next = {
                  ...m,
                  type: 'text',
                  text: 'This message was deleted',
                  file: undefined,
                  duration: 0,
                  mentions: [],
                  forwarded: false,
                  deletedForEveryone: true,
                };
              }
              if (next.replyTo && deletedSet.has(next.replyTo._id)) {
                next = {
                  ...next,
                  replyTo: {
                    ...next.replyTo,
                    type: 'text',
                    text: 'This message was deleted',
                    fileName: '',
                    deletedForEveryone: true,
                  },
                };
              }
              return next;
            })
          );
        }

        setDeleteModalState(null);
        setSelectionMode(false);
        setSelectedMsgIds([]);
        toast.info(scope === 'everyone' ? 'Deleted for everyone.' : 'Deleted for you.');
      } catch (err) {
        toast.error(getFriendlyErrorMessage(err, 'Could not delete right now.'), {
          action: {
            label: 'Retry',
            onClick: () => executeDelete(ids, scope),
          },
        });
      } finally {
        setDeletingMessages(false);
      }
    },
    [deletingMessages, toast]
  );

  const handleTogglePin = useCallback(
    async (msg, currentlyPinned) => {
      if (!isGroup || !selectedGroup?._id || !msg?._id) return;
      try {
        const data = await apiFetch(
          `/api/groups/${selectedGroup._id}/pins/${msg._id}`,
          { method: currentlyPinned ? 'DELETE' : 'POST' }
        );
        if (data?.group) onGroupUpdated?.(data.group);
        toast.success(currentlyPinned ? 'Message unpinned.' : 'Message pinned.');
      } catch (err) {
        toast.error(getFriendlyErrorMessage(err, 'Could not update pinned message.'));
      }
    },
    [isGroup, onGroupUpdated, selectedGroup?._id, toast]
  );

  const handleCopyText = useCallback(
    async (textValue) => {
      if (!textValue) return;
      try {
        await navigator.clipboard.writeText(textValue);
        toast.success('Copied text.');
      } catch {
        toast.error('Could not copy automatically.');
      }
    },
    [toast]
  );

  const startBubbleLongPress = (msg) => {
    if (selectionMode || msg.type === 'system') return;
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      setActionMenuMsg(msg);
    }, 450);
  };

  const cancelBubbleLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const toggleMessageSelection = (msgId) => {
    setSelectedMsgIds((prev) =>
      prev.includes(msgId) ? prev.filter((id) => id !== msgId) : [...prev, msgId]
    );
  };

  const renderTextWithMentions = (msg) => {
    const rawText = msg.text || '';
    if (!rawText) return null;

    const mentionHandleSet = new Set();
    const myHandle = user?.username ? `@${user.username.toLowerCase()}` : '';
    const myFirstToken = user?.name ? `@${user.name.split(/\s+/)[0].toLowerCase()}` : '';
    let mentionsMe = false;

    (msg.mentions || []).forEach((m) => {
      if (m?._id === user?._id) mentionsMe = true;
      if (m?.username) mentionHandleSet.add(`@${m.username.toLowerCase()}`);
      if (m?.name) mentionHandleSet.add(`@${m.name.split(/\s+/)[0].toLowerCase()}`);
    });

    if (mentionHandleSet.size === 0 && !rawText.includes('@')) {
      return rawText;
    }

    const parts = rawText.split(/(@[a-zA-Z0-9_]{2,32})/g);
    return parts.map((part, idx) => {
      if (!part.startsWith('@')) return part;
      const lower = part.toLowerCase();
      const isMe = (myHandle && lower === myHandle) || (mentionsMe && lower === myFirstToken);
      const isMention = isMe || mentionHandleSet.has(lower);
      if (!isMention) return part;
      return (
        <span key={idx} className={`mention-token ${isMe ? 'me' : ''}`}>
          {part}
        </span>
      );
    });
  };

  const renderMessageContent = (msg) => {
    if (msg.deletedForEveryone) {
      return (
        <div className="msg-text msg-deleted-text">
          This message was deleted
        </div>
      );
    }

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
        {msg.forwarded && <div className="msg-forwarded-tag">Forwarded</div>}

        {msg.replyTo?._id && (
          <button
            type="button"
            className="msg-reply-quote"
            onClick={() => jumpToMessage(msg.replyTo._id)}
          >
            <div className="msg-reply-author">{getSenderDisplayName(msg.replyTo)}</div>
            <div className="msg-reply-snippet">{getMessageSnippet(msg.replyTo)}</div>
          </button>
        )}

        {msg.statusReply && (
          <div
            className="msg-status-reply-card"
            style={
              msg.statusReply.type === 'text' && msg.statusReply.backgroundColor
                ? { borderLeftColor: msg.statusReply.backgroundColor }
                : undefined
            }
            aria-label="Reply to status update"
          >
            <div className="msg-status-reply-copy">
              <div className="msg-reply-author">
                {msg.statusReply.owner === user?._id
                  ? 'Your status'
                  : `${msg.statusReply.ownerName || 'Contact'} · Status`}
              </div>
              <div className="msg-reply-snippet">
                {msg.statusReply.type === 'text'
                  ? msg.statusReply.text || 'Text status'
                  : msg.statusReply.caption ||
                    (msg.statusReply.type === 'video'
                      ? 'Video status'
                      : 'Photo status')}
              </div>
            </div>

            {msg.statusReply.type === 'text' ? (
              <span
                className="msg-status-reply-swatch"
                style={{
                  backgroundColor: msg.statusReply.backgroundColor || '#0f766e',
                }}
                aria-hidden="true"
              >
                Aa
              </span>
            ) : msg.statusReply.type === 'image' &&
              msg.statusReply.mediaUrl &&
              !failedMediaIds[`sr-${msg._id}`] ? (
              <img
                src={msg.statusReply.mediaUrl}
                alt="Status thumbnail"
                className="msg-status-reply-thumb"
                loading="lazy"
                onError={() =>
                  setFailedMediaIds((prev) => ({
                    ...prev,
                    [`sr-${msg._id}`]: true,
                  }))
                }
              />
            ) : (
              <span className="msg-status-reply-badge" aria-hidden="true">
                {msg.statusReply.type === 'video' ? '▶' : '📷'}
              </span>
            )}
          </div>
        )}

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

        {msg.text && <div className="msg-text">{renderTextWithMentions(msg)}</div>}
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
  const safePinIdx = pinnedItems.length > 0 ? activePinIndex % pinnedItems.length : 0;
  const activePin = pinnedItems[safePinIdx] || null;
  const mentionsMeFilter = (msg) =>
    Boolean((msg.mentions || []).some((m) => m?._id === user?._id));

  const ongoingGroupCall = isGroup ? activeGroupCalls.get(activeChatId) : null;
  const showJoinGroupCallBanner = Boolean(
    ongoingGroupCall &&
      (!activeCall?.isGroup || String(activeCall.groupId || '') !== String(activeChatId || ''))
  );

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
        partnerTypingText={partnerTypingText}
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

      {/* Active ongoing group call banner (tap Join to enter mid-call) */}
      {showJoinGroupCallBanner && (
        <div className="group-call-banner" role="region" aria-label="Ongoing group call">
          <div className="group-call-banner-info">
            <span className="group-call-live-dot" aria-hidden="true" />
            <div className="group-call-banner-text">
              <strong>
                {ongoingGroupCall.type === 'video' ? 'Video call' : 'Voice call'} in progress
              </strong>
              <span>
                {ongoingGroupCall.participantCount || 1}{' '}
                {(ongoingGroupCall.participantCount || 1) === 1 ? 'person' : 'people'} in call
              </span>
            </div>
          </div>
          <button
            type="button"
            className="group-call-join-btn"
            disabled={!isConnected || callState !== 'idle'}
            onClick={() => joinGroupCall(ongoingGroupCall)}
          >
            Join
          </button>
        </div>
      )}

      {/* Multi-select delete toolbar */}
      {selectionMode && (
        <div className="multi-select-bar" role="region" aria-label="Selected messages">
          <span className="multi-select-count">
            {selectedMsgIds.length} selected
          </span>
          <div className="multi-select-actions">
            <button
              type="button"
              className="action-btn action-muted"
              onClick={() => {
                setSelectionMode(false);
                setSelectedMsgIds([]);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="action-btn action-danger"
              disabled={selectedMsgIds.length === 0}
              onClick={() => openDeleteModalForIds(selectedMsgIds)}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      {/* Pinned messages banner (groups, up to 3) */}
      {!selectionMode && isGroup && activePin?.message?._id && (
        <div className="pinned-banner" role="region" aria-label="Pinned messages">
          <button
            type="button"
            className="pinned-banner-jump"
            onClick={() => {
              jumpToMessage(activePin.message._id);
              if (pinnedItems.length > 1) {
                setActivePinIndex((prev) => (prev + 1) % pinnedItems.length);
              }
            }}
          >
            <span className="pinned-banner-icon" aria-hidden="true">📌</span>
            <div className="pinned-banner-copy">
              <div className="pinned-banner-label">
                Pinned{pinnedItems.length > 1 ? ` (${safePinIdx + 1}/${pinnedItems.length})` : ''}
              </div>
              <div className="pinned-banner-text">
                {getMessageSnippet(activePin.message)}
              </div>
            </div>
          </button>

          {canPinInGroup && (
            <button
              type="button"
              className="icon-btn pinned-unpin-btn"
              onClick={() => handleTogglePin(activePin.message, true)}
              aria-label="Unpin message"
              title="Unpin message"
            >
              &times;
            </button>
          )}
        </div>
      )}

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
                    <CallLogBubble
                      message={msg}
                      viewerId={user._id}
                      canCallBack={chatAllowed}
                      callBackDisabled={!isConnected || callState !== 'idle'}
                      onCallBack={(callType) =>
                        isGroup
                          ? startGroupCall(selectedGroup, callType)
                          : startCall(selectedUser, callType)
                      }
                    />
                  ) : (
                    <div className="date-divider">{msg.text}</div>
                  )
                ) : (
                  <div
                    ref={(el) => {
                      if (el) messageNodeRefs.current.set(msg._id, el);
                      else messageNodeRefs.current.delete(msg._id);
                    }}
                    className={`message-row ${isMine ? 'mine' : 'theirs'} ${
                      highlightedMsgId === msg._id ? 'msg-highlighted' : ''
                    } ${selectionMode && selectedMsgIds.includes(msg._id) ? 'msg-selected' : ''}`}
                    onClick={
                      selectionMode ? () => toggleMessageSelection(msg._id) : undefined
                    }
                  >
                    {selectionMode && (
                      <input
                        type="checkbox"
                        className="msg-select-checkbox"
                        checked={selectedMsgIds.includes(msg._id)}
                        onChange={() => toggleMessageSelection(msg._id)}
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Select message"
                      />
                    )}
                    <div
                      className={`message-bubble ${
                        mentionsMeFilter(msg) && !msg.deletedForEveryone ? 'mentions-me' : ''
                      }`}
                      onTouchStart={() => startBubbleLongPress(msg)}
                      onTouchMove={cancelBubbleLongPress}
                      onTouchEnd={cancelBubbleLongPress}
                      onTouchCancel={cancelBubbleLongPress}
                    >
                      {!selectionMode && (
                        <button
                          type="button"
                          className="msg-menu-trigger"
                          aria-label="Message options"
                          onClick={(e) => {
                            e.stopPropagation();
                            setActionMenuMsg(msg);
                          }}
                        >
                          &#8942;
                        </button>
                      )}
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
                        {isGroup && pinnedMessageIdSet.has(msg._id) && !msg.deletedForEveryone && (
                          <span className="msg-pin-tag" title="Pinned">
                            📌
                          </span>
                        )}
                        <span>{formatMessageTime(msg.createdAt)}</span>
                        {!isGroup && isMine && !msg.deletedForEveryone && (
                          <span
                            className={`ticks ${msg.seen ? 'seen' : ''}`}
                            title={msg.seen ? 'Seen' : 'Sent'}
                          >
                            {msg.seen ? '✓✓' : '✓'}
                          </span>
                        )}
                        {isGroup && isMine && !msg.deletedForEveryone && (
                          <span
                            className={`ticks ${(msg.seenCount || 0) > 0 ? 'seen' : ''}`}
                            title={
                              (msg.seenCount || 0) > 0
                                ? `Seen by ${msg.seenCount}`
                                : (msg.deliveredCount || 0) > 0
                                ? 'Delivered'
                                : 'Sent'
                            }
                          >
                            {(msg.seenCount || 0) > 0 || (msg.deliveredCount || 0) > 0 ? '✓✓' : '✓'}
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
      ) : groupAdminOnlyMessage ? (
        <div className="chat-disabled-hint" role="status">
          Only admins can send messages
        </div>
      ) : (
        <div className="composer-shell">
          {/* @mention suggestions list (group chats) */}
          {isGroup && mentionQuery && mentionCandidates.length > 0 && !groupAdminOnlyMessage && (
            <div className="mention-picker" role="listbox" aria-label="Mention group member">
              {mentionCandidates.map((memberUser, idx) => (
                <button
                  key={memberUser._id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionActiveIdx}
                  className={`mention-option ${idx === mentionActiveIdx ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(memberUser);
                  }}
                >
                  <Avatar user={memberUser} size={30} />
                  <span className="mention-option-name">{memberUser.name}</span>
                  {memberUser.username && (
                    <span className="mention-option-handle">@{memberUser.username}</span>
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Quoted Reply Bar */}
          {replyingTo && (
            <div className="composer-reply-bar" role="region" aria-label="Replying to message">
              <div className="composer-reply-copy">
                <div className="msg-reply-author">
                  Replying to {getSenderDisplayName(replyingTo)}
                </div>
                <div className="msg-reply-snippet">{getMessageSnippet(replyingTo)}</div>
              </div>
              <button
                type="button"
                className="icon-btn composer-reply-close"
                onClick={() => setReplyingTo(null)}
                aria-label="Cancel reply"
              >
                &times;
              </button>
            </div>
          )}

          <form className="chat-input-bar" onSubmit={handleSend}>
          <div className="attach-wrap" ref={attachMenuRef}>
            <button
              type="button"
              className="icon-btn attach-btn"
              disabled={!canSendInChat || isUploading || preparingMedia}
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
            ref={composerInputRef}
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
            onKeyDown={handleComposerKeyDown}
            maxLength={pendingMedia ? 1000 : 4000}
            disabled={!canSendInChat || isUploading}
          />

          {showSendButton ? (
            <button
              type="submit"
              className="send-btn"
              disabled={sending || preparingMedia || !isConnected || !canSendInChat}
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
              disabled={sending || preparingMedia || !isConnected || !canSendInChat}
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
        </div>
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

      <MessageActionSheet
        message={actionMenuMsg}
        isOpen={Boolean(actionMenuMsg)}
        isGroup={isGroup}
        isMine={
          Boolean(
            actionMenuMsg &&
              ((typeof actionMenuMsg.sender === 'object'
                ? actionMenuMsg.sender?._id
                : actionMenuMsg.sender) === user?._id)
          )
        }
        canPin={canPinInGroup}
        isPinned={Boolean(actionMenuMsg && pinnedMessageIdSet.has(actionMenuMsg._id))}
        canViewInfo={Boolean(
          actionMenuMsg &&
            (((typeof actionMenuMsg.sender === 'object'
              ? actionMenuMsg.sender?._id
              : actionMenuMsg.sender) === user?._id) ||
              (isGroup && isGroupAdmin))
        )}
        onClose={() => setActionMenuMsg(null)}
        onReply={(msg) => {
          setReplyingTo(msg);
          requestAnimationFrame(() => composerInputRef.current?.focus());
        }}
        onCopy={handleCopyText}
        onForward={(msg) => setForwardModalMsg(msg)}
        onTogglePin={handleTogglePin}
        onInfo={(msg) => setInfoModalMsg(msg)}
        onSelectMultiple={(firstMsgId) => {
          setSelectionMode(true);
          setSelectedMsgIds([firstMsgId]);
        }}
        onDelete={(msg) => openDeleteModalForIds([msg._id])}
      />

      <DeleteConfirmModal
        isOpen={Boolean(deleteModalState)}
        count={deleteModalState?.ids?.length || 1}
        canDeleteForEveryone={Boolean(deleteModalState?.canDeleteForEveryone)}
        deleting={deletingMessages}
        onCancel={() => !deletingMessages && setDeleteModalState(null)}
        onDeleteForMe={() =>
          deleteModalState?.ids && executeDelete(deleteModalState.ids, 'me')
        }
        onDeleteForEveryone={() =>
          deleteModalState?.ids && executeDelete(deleteModalState.ids, 'everyone')
        }
      />

      <MessageInfoSheet
        message={infoModalMsg}
        isOpen={Boolean(infoModalMsg)}
        onClose={() => setInfoModalMsg(null)}
      />

      <ForwardMessageModal
        message={forwardModalMsg}
        contacts={contacts}
        groups={groups}
        isOpen={Boolean(forwardModalMsg)}
        onClose={() => setForwardModalMsg(null)}
      />

      <GroupInfoSheet
        group={selectedGroup}
        contacts={contacts}
        isOpen={Boolean(isGroup && groupSheetOpen)}
        onClose={() => setGroupSheetOpen(false)}
        returnFocusRef={headerProfileTriggerRef}
        onGroupUpdated={onGroupUpdated}
        onGroupLeft={(leftGroupId) => {
          setGroupSheetOpen(false);
          onGroupRemoved?.(leftGroupId);
        }}
        onGroupDeleted={(deletedGroupId) => {
          setGroupSheetOpen(false);
          onGroupRemoved?.(deletedGroupId);
        }}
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
