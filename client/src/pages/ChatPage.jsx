import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { apiFetch } from '../utils/api';
import Sidebar from '../components/Sidebar';
import ChatWindow from '../components/ChatWindow';

const sortContactsByName = (list) =>
  [...list].sort((a, b) => a.name.localeCompare(b.name));

const ChatPage = () => {
  const { user } = useAuth();
  const { socket } = useSocket();

  const [activeTab, setActiveTab] = useState('chats');

  // Accepted contacts shown in the "Chats" sidebar tab
  const [contacts, setContacts] = useState([]);
  const [loadingContacts, setLoadingContacts] = useState(true);

  // User search state in the "Search" sidebar tab
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [loadingSearch, setLoadingSearch] = useState(false);

  // Connection requests state in the "Requests" tab
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [outgoingRequests, setOutgoingRequests] = useState([]);
  const [loadingRequests, setLoadingRequests] = useState(true);

  const [busyActionId, setBusyActionId] = useState(null);
  const [actionError, setActionError] = useState('');

  const [selectedUser, setSelectedUser] = useState(null);
  // Maps userId -> hint string when a chat becomes blocked while open
  const [blockedChatReasons, setBlockedChatReasons] = useState({});

  const [typingUsers, setTypingUsers] = useState({});
  const [unreadCounts, setUnreadCounts] = useState({});

  const typingTimersRef = useRef({});
  const selectedUserIdRef = useRef(null);
  const searchQueryRef = useRef('');
  const activeTabRef = useRef('chats');

  useEffect(() => {
    selectedUserIdRef.current = selectedUser?._id || null;
  }, [selectedUser]);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // 1. Load accepted contacts
  const fetchContacts = useCallback(async () => {
    try {
      const data = await apiFetch('/api/contacts');
      setContacts(data.contacts || []);
    } catch (error) {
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
      console.error('Failed to load requests:', error.message);
    } finally {
      setLoadingRequests(false);
    }
  }, []);

  // 3. Search registered non-blocked users with connection state
  const fetchSearchUsers = useCallback(async (query = '') => {
    setLoadingSearch(true);
    try {
      const encoded = encodeURIComponent(query.trim());
      const path = encoded ? `/api/users?search=${encoded}` : '/api/users';
      const data = await apiFetch(path);
      setSearchResults(data.users || []);
    } catch (error) {
      console.error('Failed to search users:', error.message);
    } finally {
      setLoadingSearch(false);
    }
  }, []);

  // Initial data load
  useEffect(() => {
    fetchContacts();
    fetchRequests();
  }, [fetchContacts, fetchRequests]);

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
      if (msg.sender !== myId && msg.sender !== selectedUserIdRef.current) {
        setUnreadCounts((prev) => ({
          ...prev,
          [msg.sender]: (prev[msg.sender] || 0) + 1,
        }));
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
          : 'Messaging is unavailable because this user blocked you.';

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

      Object.values(typingTimersRef.current).forEach(clearTimeout);
      typingTimersRef.current = {};
    };
  }, [
    socket,
    user?._id,
    patchSearchUserState,
    removeUserRelationships,
    fetchSearchUsers,
  ]);

  // 5. UI Action Handlers
  const handleSelectUser = (targetUser) => {
    setSelectedUser(targetUser);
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
      setActionError(error.message || 'Could not send request');
      fetchSearchUsers(searchQuery);
    } finally {
      setBusyActionId(null);
    }
  };

  const handleAcceptRequest = async (requestId) => {
    setActionError('');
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
    } catch (error) {
      setActionError(error.message || 'Could not accept request');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRejectRequest = async (requestId) => {
    setActionError('');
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
      setActionError(error.message || 'Could not reject request');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleCancelRequest = async (requestId, recipientId) => {
    setActionError('');
    setBusyActionId(requestId);
    try {
      await apiFetch(`/api/requests/${requestId}`, { method: 'DELETE' });
      setOutgoingRequests((prev) => prev.filter((r) => r._id !== requestId));
      if (recipientId) {
        patchSearchUserState(recipientId, 'none', null);
      }
    } catch (error) {
      setActionError(error.message || 'Could not cancel request');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleBlockUser = async (targetUserId) => {
    setActionError('');
    setBusyActionId(targetUserId);
    try {
      await apiFetch(`/api/blocks/${targetUserId}`, { method: 'POST' });
      removeUserRelationships(
        targetUserId,
        'You blocked this user. Unblock them in Blocked Users to reconnect.'
      );
    } catch (error) {
      setActionError(error.message || 'Could not block user');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleMessageFromSearch = (targetUser) => {
    handleSelectUser(targetUser);
    setActiveTab('chats');
  };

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
        actionError={actionError}
        onClearActionError={() => setActionError('')}
        selectedUser={selectedUser}
        onSelectUser={handleSelectUser}
        onSendRequest={handleSendRequest}
        onAcceptRequest={handleAcceptRequest}
        onRejectRequest={handleRejectRequest}
        onCancelRequest={handleCancelRequest}
        onMessageUser={handleMessageFromSearch}
        typingUsers={typingUsers}
        unreadCounts={unreadCounts}
      />

      <ChatWindow
        selectedUser={selectedUser}
        onBack={() => setSelectedUser(null)}
        isPartnerTyping={Boolean(selectedUser && typingUsers[selectedUser._id])}
        blockedHint={selectedUser ? blockedChatReasons[selectedUser._id] || '' : ''}
        onBlockUser={handleBlockUser}
      />
    </div>
  );
};

export default ChatPage;
