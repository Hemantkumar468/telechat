import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';
import Sidebar from '../components/Sidebar';
import ChatWindow from '../components/ChatWindow';
import FullPageError from '../components/FullPageError';
import SettingsPanel from '../components/SettingsPanel';

const sortContactsByName = (list) =>
  [...list].sort((a, b) => a.name.localeCompare(b.name));

const ChatPage = () => {
  const { user, updateUser } = useAuth();
  const { socket } = useSocket();
  const { showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef(null);

  const [activeTab, setActiveTab] = useState(() =>
    searchParams.get('tab') === 'calls' ? 'calls' : 'chats'
  );

  // Accepted contacts shown in the "Chats" sidebar tab
  const [contacts, setContacts] = useState([]);
  const [loadingContacts, setLoadingContacts] = useState(true);
  const [initialLoadError, setInitialLoadError] = useState('');

  // User search state in the "Search" sidebar tab
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [loadingSearch, setLoadingSearch] = useState(false);

  // Connection requests state in the "Requests" tab
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [outgoingRequests, setOutgoingRequests] = useState([]);
  const [loadingRequests, setLoadingRequests] = useState(true);

  const [busyActionId, setBusyActionId] = useState(null);

  const [selectedUser, setSelectedUser] = useState(null);
  // Maps userId -> hint string when a chat becomes blocked while open
  const [blockedChatReasons, setBlockedChatReasons] = useState({});

  const [typingUsers, setTypingUsers] = useState({});
  const [unreadCounts, setUnreadCounts] = useState({});
  const [blurredUnreadCount, setBlurredUnreadCount] = useState(0);
  const [suppressUnreadTitle, setSuppressUnreadTitle] = useState(false);

  const typingTimersRef = useRef({});
  const selectedUserIdRef = useRef(null);
  const searchQueryRef = useRef('');
  const activeTabRef = useRef('chats');
  const isTabFocusedRef = useRef(
    typeof document !== 'undefined' ? !document.hidden && document.hasFocus() : true
  );

  useEffect(() => {
    selectedUserIdRef.current = selectedUser?._id || null;
  }, [selectedUser]);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // Keep track of tab focus so unread title count clears when the user returns to this tab
  useEffect(() => {
    const syncFocusState = () => {
      const focused = !document.hidden && document.hasFocus();
      isTabFocusedRef.current = focused;
      if (focused) {
        setBlurredUnreadCount(0);
        setSuppressUnreadTitle(true);
      }
    };

    window.addEventListener('focus', syncFocusState);
    window.addEventListener('blur', syncFocusState);
    document.addEventListener('visibilitychange', syncFocusState);

    return () => {
      window.removeEventListener('focus', syncFocusState);
      window.removeEventListener('blur', syncFocusState);
      document.removeEventListener('visibilitychange', syncFocusState);
      document.title = 'TeleChat';
    };
  }, []);

  const totalSidebarUnread = Object.values(unreadCounts).reduce(
    (sum, count) => sum + (Number(count) || 0),
    0
  );

  // Dynamic browser tab title: unread alert "(3) TeleChat", active contact name, or "TeleChat"
  useEffect(() => {
    const activeBadgeCount = suppressUnreadTitle
      ? 0
      : Math.max(totalSidebarUnread, blurredUnreadCount);

    if (activeBadgeCount > 0) {
      document.title = `(${activeBadgeCount}) TeleChat`;
      return;
    }

    if (selectedUser?.name) {
      document.title = `${selectedUser.name} · TeleChat`;
      return;
    }

    document.title = 'TeleChat';
  }, [
    totalSidebarUnread,
    blurredUnreadCount,
    suppressUnreadTitle,
    selectedUser?.name,
  ]);

  // 1. Load accepted contacts
  const fetchContacts = useCallback(async () => {
    setInitialLoadError('');
    try {
      const data = await apiFetch('/api/contacts');
      setContacts(data.contacts || []);
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, FRIENDLY_MESSAGES.LOAD_CHATS_FAILED);
      setInitialLoadError(msg);
      console.error('Failed to load contacts:', error.message);
    } finally {
      setLoadingContacts(false);
    }
  }, []);

  // 2. Load incoming and outgoing pending requests
  const fetchRequests = useCallback(async () => {
    try {
      const [incomingRes, outgoingRes] = await Promise.all([
        apiFetch('/api/requests/incoming'),
        apiFetch('/api/requests/outgoing'),
      ]);
      setIncomingRequests(incomingRes.requests || []);
      setOutgoingRequests(outgoingRes.requests || []);
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not load requests. Please try again.' });
      console.error('Failed to load requests:', error.message);
    } finally {
      setLoadingRequests(false);
    }
  }, [showToast]);

  // 3. Search registered non-blocked users with connection state
  const fetchSearchUsers = useCallback(async (query = '') => {
    setLoadingSearch(true);
    try {
      const encoded = encodeURIComponent(query.trim());
      const path = encoded ? `/api/users?search=${encoded}` : '/api/users';
      const data = await apiFetch(path);
      setSearchResults(data.users || []);
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Search did not work. Please try again.' });
      console.error('Failed to search users:', error.message);
    } finally {
      setLoadingSearch(false);
    }
  }, [showToast]);

  // Initial data load
  useEffect(() => {
    fetchContacts();
    fetchRequests();
  }, [fetchContacts, fetchRequests]);

  // Handle deep links from Service Worker Web Push notifications (?tab=calls&callFrom=<id>)
  useEffect(() => {
    const requestedTab = searchParams.get('tab');
    const callFromId = searchParams.get('callFrom');
    if (!requestedTab && !callFromId) return;

    if (requestedTab === 'calls') {
      setActiveTab('calls');
    }

    if (callFromId && contacts.length > 0) {
      const target = contacts.find((c) => c._id === callFromId);
      if (target) {
        setSelectedUser(target);
      }
      setSearchParams({}, { replace: true });
    } else if (requestedTab && !callFromId) {
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, contacts, setSearchParams]);

  // Debounced search fetch whenever on the Search tab
  useEffect(() => {
    if (activeTab !== 'search') return undefined;

    const timer = setTimeout(() => {
      fetchSearchUsers(searchQuery);
    }, 250);

    return () => clearTimeout(timer);
  }, [activeTab, searchQuery, fetchSearchUsers]);

  // Helper to update a single user's button state in searchResults
  const patchSearchUserState = useCallback((targetUserId, relationship, requestId = null) => {
    setSearchResults((prev) =>
      prev.map((item) =>
        item._id === targetUserId ? { ...item, relationship, requestId } : item
      )
    );
  }, []);

  // Helper to remove a user across contacts/requests/search/badges (used on block)
  const removeUserRelationships = useCallback((otherUserId, reasonMessage) => {
    setContacts((prev) => prev.filter((c) => c._id !== otherUserId));
    setSearchResults((prev) => prev.filter((u) => u._id !== otherUserId));
    setIncomingRequests((prev) =>
      prev.filter((r) => r.requester?._id !== otherUserId)
    );
    setOutgoingRequests((prev) =>
      prev.filter((r) => r.recipient?._id !== otherUserId)
    );
    setTypingUsers((prev) => {
      if (!prev[otherUserId]) return prev;
      const next = { ...prev };
      delete next[otherUserId];
      return next;
    });
    setUnreadCounts((prev) => {
      if (!prev[otherUserId]) return prev;
      const next = { ...prev };
      delete next[otherUserId];
      return next;
    });

    if (reasonMessage) {
      setBlockedChatReasons((prev) => ({
        ...prev,
        [otherUserId]: reasonMessage,
      }));
    }
  }, []);

  // 4. Single place for Socket.io real-time listeners (cleaned up cleanly on unmount)
  useEffect(() => {
    if (!socket || !user?._id) return undefined;

    const myId = user._id;

    const clearTypingForUser = (senderId) => {
      if (typingTimersRef.current[senderId]) {
        clearTimeout(typingTimersRef.current[senderId]);
        delete typingTimersRef.current[senderId];
      }
      setTypingUsers((prev) => {
        if (!prev[senderId]) return prev;
        const next = { ...prev };
        delete next[senderId];
        return next;
      });
    };

    const handleTypingStart = ({ senderId }) => {
      setTypingUsers((prev) => ({ ...prev, [senderId]: true }));
      if (typingTimersRef.current[senderId]) {
        clearTimeout(typingTimersRef.current[senderId]);
      }
      typingTimersRef.current[senderId] = setTimeout(() => {
        clearTypingForUser(senderId);
      }, 4000);
    };

    const handleTypingStop = ({ senderId }) => {
      clearTypingForUser(senderId);
    };

    const handleUserOffline = ({ userId }) => {
      clearTypingForUser(userId);
    };

    const handleIncomingMessage = (msg) => {
      if (msg.sender === myId) return;
      // Only count missed-call system logs or real messages as unread alerts
      if (msg.type === 'system' && msg.callMeta && msg.callMeta.status !== 'missed') {
        return;
      }

      setSuppressUnreadTitle(false);

      if (msg.sender !== selectedUserIdRef.current) {
        setUnreadCounts((prev) => ({
          ...prev,
          [msg.sender]: (prev[msg.sender] || 0) + 1,
        }));
      }

      if (!isTabFocusedRef.current) {
        setBlurredUnreadCount((prev) => prev + 1);
      }
    };

    // Connection request received from another user
    const handleRequestReceived = ({ request }) => {
      if (!request?._id) return;

      setIncomingRequests((prev) => {
        if (prev.some((r) => r._id === request._id)) return prev;
        return [request, ...prev];
      });

      if (request.requester?._id) {
        patchSearchUserState(request.requester._id, 'incoming_pending', request._id);
      }
    };

    // Connection request accepted (by recipient or auto-accepted mutual request)
    const handleRequestAccepted = ({ request, contact }) => {
      if (!request?._id) return;

      setIncomingRequests((prev) => prev.filter((r) => r._id !== request._id));
      setOutgoingRequests((prev) => prev.filter((r) => r._id !== request._id));

      const partner =
        contact ||
        (request.requester?._id === myId ? request.recipient : request.requester);

      if (partner?._id) {
        setContacts((prev) => {
          if (prev.some((c) => c._id === partner._id)) return prev;
          return sortContactsByName([...prev, partner]);
        });
        patchSearchUserState(partner._id, 'accepted', request._id);
        setBlockedChatReasons((prev) => {
          if (!prev[partner._id]) return prev;
          const next = { ...prev };
          delete next[partner._id];
          return next;
        });
      }
    };

    // Connection request rejected
    const handleRequestRejected = ({ requestId, requesterId, recipientId }) => {
      if (!requestId) return;

      setIncomingRequests((prev) => prev.filter((r) => r._id !== requestId));
      setOutgoingRequests((prev) => prev.filter((r) => r._id !== requestId));

      const otherId = requesterId === myId ? recipientId : requesterId;
      if (otherId) {
        patchSearchUserState(otherId, 'none', null);
      }
    };

    // Connection request cancelled by sender
    const handleRequestCancelled = ({ requestId, requesterId, recipientId }) => {
      if (!requestId) return;

      setIncomingRequests((prev) => prev.filter((r) => r._id !== requestId));
      setOutgoingRequests((prev) => prev.filter((r) => r._id !== requestId));

      const otherId = requesterId === myId ? recipientId : requesterId;
      if (otherId) {
        patchSearchUserState(otherId, 'none', null);
      }
    };

    // Block event (either I blocked someone or someone blocked me)
    const handleUserBlocked = ({ byUserId, blockedUserId }) => {
      const otherId = byUserId === myId ? blockedUserId : byUserId;
      if (!otherId) return;

      const reason =
        byUserId === myId
          ? 'You blocked this user. Unblock them in Blocked Users to reconnect.'
          : 'This user is not available.';

      removeUserRelationships(otherId, reason);
    };

    const handleUserUnblocked = ({ byUserId, unblockedUserId }) => {
      const otherId = byUserId === myId ? unblockedUserId : byUserId;
      if (otherId) {
        setBlockedChatReasons((prev) => {
          if (!prev[otherId]) return prev;
          const next = { ...prev };
          delete next[otherId];
          return next;
        });
      }
      if (activeTabRef.current === 'search') {
        fetchSearchUsers(searchQueryRef.current);
      }
    };

    const handleSettingsUpdated = (payload) => {
      if (payload?.user) {
        updateUser(payload.user);
      }
    };

    const handlePrivacyUpdated = async ({ userId: updatedUserId } = {}) => {
      try {
        const data = await apiFetch('/api/contacts');
        const nextContacts = data.contacts || [];
        setContacts(nextContacts);

        const currentSelectedId = selectedUserIdRef.current;
        if (currentSelectedId && (!updatedUserId || updatedUserId === currentSelectedId)) {
          const updatedPartner = nextContacts.find((c) => c._id === currentSelectedId);
          if (updatedPartner) {
            setSelectedUser(updatedPartner);
          }
        }
      } catch {
        // Ignore transient refresh failure
      }

      fetchRequests();
      if (activeTabRef.current === 'search') {
        fetchSearchUsers(searchQueryRef.current);
      }
    };

    socket.on('typing:start', handleTypingStart);
    socket.on('typing:stop', handleTypingStop);
    socket.on('user:offline', handleUserOffline);
    socket.on('message:receive', handleIncomingMessage);
    socket.on('request:received', handleRequestReceived);
    socket.on('request:accepted', handleRequestAccepted);
    socket.on('request:rejected', handleRequestRejected);
    socket.on('request:cancelled', handleRequestCancelled);
    socket.on('user:blocked', handleUserBlocked);
    socket.on('user:unblocked', handleUserUnblocked);
    socket.on('settings:updated', handleSettingsUpdated);
    socket.on('privacy:updated', handlePrivacyUpdated);

    return () => {
      socket.off('typing:start', handleTypingStart);
      socket.off('typing:stop', handleTypingStop);
      socket.off('user:offline', handleUserOffline);
      socket.off('message:receive', handleIncomingMessage);
      socket.off('request:received', handleRequestReceived);
      socket.off('request:accepted', handleRequestAccepted);
      socket.off('request:rejected', handleRequestRejected);
      socket.off('request:cancelled', handleRequestCancelled);
      socket.off('user:blocked', handleUserBlocked);
      socket.off('user:unblocked', handleUserUnblocked);
      socket.off('settings:updated', handleSettingsUpdated);
      socket.off('privacy:updated', handlePrivacyUpdated);

      Object.values(typingTimersRef.current).forEach(clearTimeout);
      typingTimersRef.current = {};
    };
  }, [
    socket,
    user?._id,
    updateUser,
    patchSearchUserState,
    removeUserRelationships,
    fetchRequests,
    fetchSearchUsers,
  ]);

  // 5. UI Action Handlers
  const handleSelectUser = (targetUser) => {
    setSelectedUser(targetUser);
    setBlurredUnreadCount(0);
    setUnreadCounts((prev) => {
      if (!prev[targetUser._id]) return prev;
      const next = { ...prev };
      delete next[targetUser._id];
      return next;
    });
  };

  const handleSendRequest = async (targetUserId) => {
    setActionError('');
    setBusyActionId(targetUserId);
    try {
      const data = await apiFetch(`/api/requests/${targetUserId}`, {
        method: 'POST',
      });
      const reqDoc = data.request;

      if (data.autoAccepted && reqDoc) {
        setIncomingRequests((prev) => prev.filter((r) => r._id !== reqDoc._id));
        const partner =
          reqDoc.requester?._id === user._id ? reqDoc.recipient : reqDoc.requester;
        if (partner?._id) {
          setContacts((prev) =>
            prev.some((c) => c._id === partner._id)
              ? prev
              : sortContactsByName([...prev, partner])
          );
          patchSearchUserState(targetUserId, 'accepted', reqDoc._id);
        }
      } else if (reqDoc) {
        setOutgoingRequests((prev) =>
          prev.some((r) => r._id === reqDoc._id) ? prev : [reqDoc, ...prev]
        );
        patchSearchUserState(targetUserId, 'outgoing_pending', reqDoc._id);
      }
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not send request. Please try again.' });
      fetchSearchUsers(searchQuery);
    } finally {
      setBusyActionId(null);
    }
  };

  const handleAcceptRequest = async (requestId) => {
    setBusyActionId(requestId);
    try {
      const data = await apiFetch(`/api/requests/${requestId}/accept`, {
        method: 'PATCH',
      });
      const reqDoc = data.request;
      setIncomingRequests((prev) => prev.filter((r) => r._id !== requestId));

      if (reqDoc?.requester?._id) {
        setContacts((prev) =>
          prev.some((c) => c._id === reqDoc.requester._id)
            ? prev
            : sortContactsByName([...prev, reqDoc.requester])
        );
        patchSearchUserState(reqDoc.requester._id, 'accepted', reqDoc._id);
      }
      showToast('Contact request accepted.', { type: 'success' });
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not accept request. Please try again.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRejectRequest = async (requestId) => {
    setBusyActionId(requestId);
    try {
      const data = await apiFetch(`/api/requests/${requestId}/reject`, {
        method: 'PATCH',
      });
      setIncomingRequests((prev) => prev.filter((r) => r._id !== requestId));
      const requesterId = data.request?.requester;
      if (requesterId) {
        patchSearchUserState(requesterId, 'none', null);
      }
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not decline request. Please try again.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleCancelRequest = async (requestId, recipientId) => {
    setBusyActionId(requestId);
    try {
      await apiFetch(`/api/requests/${requestId}`, { method: 'DELETE' });
      setOutgoingRequests((prev) => prev.filter((r) => r._id !== requestId));
      if (recipientId) {
        patchSearchUserState(recipientId, 'none', null);
      }
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not cancel request. Please try again.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleBlockUser = async (targetUserId) => {
    setBusyActionId(targetUserId);
    try {
      await apiFetch(`/api/blocks/${targetUserId}`, { method: 'POST' });
      removeUserRelationships(
        targetUserId,
        'You blocked this user. Unblock them in Blocked Users to reconnect.'
      );
      showToast('User blocked.', { type: 'info' });
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not block this person. Please try again.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleMessageFromSearch = (targetUser) => {
    handleSelectUser(targetUser);
    setActiveTab('chats');
  };

  const handleUnblockUser = async (targetUserId) => {
    await apiFetch(`/api/blocks/${targetUserId}`, { method: 'DELETE' });
    setBlockedChatReasons((prev) => {
      if (!prev[targetUserId]) return prev;
      const next = { ...prev };
      delete next[targetUserId];
      return next;
    });
  };

  const handleRetryInitialLoad = () => {
    setLoadingContacts(true);
    setLoadingRequests(true);
    fetchContacts();
    fetchRequests();
  };

  if (initialLoadError && !loadingContacts && contacts.length === 0) {
    return (
      <FullPageError
        title="Could not load your chats"
        message={initialLoadError}
        actionLabel="Try again"
        onAction={handleRetryInitialLoad}
      />
    );
  }

  const otherUnreadCount = Object.entries(unreadCounts).reduce(
    (sum, [chatId, count]) =>
      chatId !== selectedUser?._id ? sum + (Number(count) || 0) : sum,
    0
  );

  return (
    <div className={`chat-layout ${selectedUser ? 'has-selected' : ''}`}>
      <Sidebar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        contacts={contacts}
        loadingContacts={loadingContacts}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchResults={searchResults}
        loadingSearch={loadingSearch}
        incomingRequests={incomingRequests}
        outgoingRequests={outgoingRequests}
        loadingRequests={loadingRequests}
        busyActionId={busyActionId}
        selectedUser={selectedUser}
        onSelectUser={handleSelectUser}
        onSendRequest={handleSendRequest}
        onAcceptRequest={handleAcceptRequest}
        onRejectRequest={handleRejectRequest}
        onCancelRequest={handleCancelRequest}
        onMessageUser={handleMessageFromSearch}
        typingUsers={typingUsers}
        unreadCounts={unreadCounts}
        onOpenSettings={() => setSettingsOpen(true)}
        settingsButtonRef={settingsButtonRef}
      />

      <SettingsPanel
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        returnFocusRef={settingsButtonRef}
      />

      <ChatWindow
        selectedUser={selectedUser}
        onBack={() => setSelectedUser(null)}
        isPartnerTyping={Boolean(selectedUser && typingUsers[selectedUser._id])}
        blockedHint={selectedUser ? blockedChatReasons[selectedUser._id] || '' : ''}
        onBlockUser={handleBlockUser}
        onUnblockUser={handleUnblockUser}
        onOpenDirectChat={handleMessageFromSearch}
        otherUnreadCount={otherUnreadCount}
      />
    </div>
  );
};

export default ChatPage;
