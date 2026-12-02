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
import NewGroupModal from '../components/NewGroupModal';

const sortContactsByName = (list) =>
  [...list].sort((a, b) => a.name.localeCompare(b.name));

const sortGroupsByActivity = (list) =>
  [...list].sort((a, b) => {
    const aTime = new Date(a.lastMessage?.createdAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.lastMessage?.createdAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });

const ChatPage = () => {
  const { user, updateUser } = useAuth();
  const { socket } = useSocket();
  const { showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const newGroupButtonRef = useRef(null);

  const [activeTab, setActiveTab] = useState(() =>
    searchParams.get('tab') === 'calls' ? 'calls' : 'chats'
  );

  // Accepted contacts & groups shown in the "Chats" sidebar tab
  const [contacts, setContacts] = useState([]);
  const [loadingContacts, setLoadingContacts] = useState(true);
  const [groups, setGroups] = useState([]);
  const [loadingGroups, setLoadingGroups] = useState(true);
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
  const [selectedGroup, setSelectedGroup] = useState(null);
  // Maps userId -> hint string when a chat becomes blocked while open
  const [blockedChatReasons, setBlockedChatReasons] = useState({});

  const [typingUsers, setTypingUsers] = useState({});
  const [groupTypingUsers, setGroupTypingUsers] = useState({});
  const [unreadCounts, setUnreadCounts] = useState({});
  const [mentionCounts, setMentionCounts] = useState({});
  const [blurredUnreadCount, setBlurredUnreadCount] = useState(0);
  const [suppressUnreadTitle, setSuppressUnreadTitle] = useState(false);

  const typingTimersRef = useRef({});
  const groupTypingTimersRef = useRef({});
  const groupsRef = useRef([]);
  const selectedUserIdRef = useRef(null);
  const selectedGroupIdRef = useRef(null);
  const searchQueryRef = useRef('');
  const activeTabRef = useRef('chats');
  const isTabFocusedRef = useRef(
    typeof document !== 'undefined' ? !document.hidden && document.hasFocus() : true
  );

  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    selectedUserIdRef.current = selectedUser?._id || null;
  }, [selectedUser]);

  useEffect(() => {
    selectedGroupIdRef.current = selectedGroup?._id || null;
  }, [selectedGroup]);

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

    if (selectedGroup?.name) {
      document.title = `${selectedGroup.name} · TeleChat`;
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
    selectedGroup?.name,
  ]);

  // 1. Load accepted contacts & groups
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

  const fetchGroups = useCallback(async () => {
    try {
      const data = await apiFetch('/api/groups');
      const nextGroups = sortGroupsByActivity(data.groups || []);
      setGroups(nextGroups);
      setSelectedGroup((prev) =>
        prev ? nextGroups.find((g) => g._id === prev._id) || prev : prev
      );

      setUnreadCounts((prev) => {
        const next = { ...prev };
        nextGroups.forEach((g) => {
          if (g._id !== selectedGroupIdRef.current && typeof g.unreadCount === 'number') {
            next[g._id] = g.unreadCount;
          }
        });
        return next;
      });
      setMentionCounts((prev) => {
        const next = { ...prev };
        nextGroups.forEach((g) => {
          if (g._id !== selectedGroupIdRef.current && typeof g.mentionCount === 'number') {
            if (g.mentionCount > 0) next[g._id] = g.mentionCount;
            else delete next[g._id];
          }
        });
        return next;
      });
    } catch (error) {
      console.error('Failed to load groups:', error.message);
    } finally {
      setLoadingGroups(false);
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
    fetchGroups();
    fetchRequests();
  }, [fetchContacts, fetchGroups, fetchRequests]);

  // Handle deep links from Web Push (?tab=calls&callFrom=<id>) or group invite join (?group=<id>)
  useEffect(() => {
    const requestedTab = searchParams.get('tab');
    const callFromId = searchParams.get('callFrom');
    const requestedGroupId = searchParams.get('group');
    if (!requestedTab && !callFromId && !requestedGroupId) return;

    if (requestedTab === 'calls') {
      setActiveTab('calls');
    }

    if (requestedGroupId) {
      if (loadingGroups) return;
      const targetGroup = groups.find((g) => g._id === requestedGroupId);
      if (targetGroup) {
        setActiveTab('chats');
        setSelectedUser(null);
        setSelectedGroup(targetGroup);
      }
      setSearchParams({}, { replace: true });
      return;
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
  }, [searchParams, contacts, groups, loadingGroups, setSearchParams]);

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

  // Group helpers for live updates & immediate cleanup when removed
  const upsertGroupInList = useCallback((nextGroup) => {
    if (!nextGroup?._id) return;
    setGroups((prev) => {
      const idx = prev.findIndex((g) => g._id === nextGroup._id);
      if (idx === -1) {
        return sortGroupsByActivity([nextGroup, ...prev]);
      }
      const next = prev.map((g, i) =>
        i === idx ? { ...g, ...nextGroup, lastMessage: nextGroup.lastMessage ?? g.lastMessage } : g
      );
      return sortGroupsByActivity(next);
    });
    setSelectedGroup((prev) =>
      prev?._id === nextGroup._id
        ? { ...prev, ...nextGroup, lastMessage: nextGroup.lastMessage ?? prev.lastMessage }
        : prev
    );
  }, []);

  const removeGroupFromList = useCallback((groupId) => {
    if (!groupId) return;
    setGroups((prev) => prev.filter((g) => g._id !== groupId));
    setSelectedGroup((prev) => (prev?._id === groupId ? null : prev));
    setUnreadCounts((prev) => {
      if (!prev[groupId]) return prev;
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
    setMentionCounts((prev) => {
      if (!prev[groupId]) return prev;
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
    setGroupTypingUsers((prev) => {
      if (!prev[groupId]) return prev;
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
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

    const handleUserOffline = ({ userId: offlineUserId }) => {
      clearTypingForUser(offlineUserId);
      setGroupTypingUsers((prev) => {
        let changed = false;
        const next = {};
        for (const [gid, map] of Object.entries(prev)) {
          if (map && map[offlineUserId]) {
            changed = true;
            const trimmedMap = { ...map };
            delete trimmedMap[offlineUserId];
            next[gid] = trimmedMap;
          } else {
            next[gid] = map;
          }
        }
        return changed ? next : prev;
      });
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

      fetchGroups();
      fetchRequests();
      if (activeTabRef.current === 'search') {
        fetchSearchUsers(searchQueryRef.current);
      }
    };

    const clearGroupUserTyping = (groupId, typingUserId) => {
      const timerKey = `${groupId}:${typingUserId}`;
      if (groupTypingTimersRef.current[timerKey]) {
        clearTimeout(groupTypingTimersRef.current[timerKey]);
        delete groupTypingTimersRef.current[timerKey];
      }
      setGroupTypingUsers((prev) => {
        if (!prev[groupId] || !prev[groupId][typingUserId]) return prev;
        const nextGroupMap = { ...prev[groupId] };
        delete nextGroupMap[typingUserId];
        return { ...prev, [groupId]: nextGroupMap };
      });
    };

    const handleGroupCreated = ({ group }) => {
      if (group?._id) upsertGroupInList(group);
    };

    const handleGroupUpdated = ({ group }) => {
      if (group?._id) upsertGroupInList(group);
    };

    const handleGroupMemberAdded = ({ group }) => {
      if (group?._id) upsertGroupInList(group);
    };

    const handleGroupMemberRemoved = ({ groupId, userId: removedUserId, left, group }) => {
      if (!groupId) return;
      clearGroupUserTyping(groupId, removedUserId);

      if (removedUserId === myId) {
        removeGroupFromList(groupId);
        if (!left) {
          showToast('You were removed from the group.', { type: 'info' });
        }
        return;
      }

      if (group?._id) {
        upsertGroupInList(group);
      }
    };

    const handleGroupMessageReceive = (msg) => {
      if (!msg?.group) return;
      const senderId = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;

      setGroups((prev) => {
        const idx = prev.findIndex((g) => g._id === msg.group);
        if (idx === -1) return prev;
        const updated = prev.map((g, i) =>
          i === idx ? { ...g, lastMessage: msg } : g
        );
        return sortGroupsByActivity(updated);
      });

      if (senderId && senderId !== myId) {
        clearGroupUserTyping(msg.group, senderId);
      }

      if (senderId !== myId && msg.type !== 'system') {
        const targetGroup = groupsRef.current.find((g) => g._id === msg.group);
        const isMutedGroup = Boolean(
          targetGroup?.mute?.isMuted &&
            (!targetGroup.mute.mutedUntil ||
              new Date(targetGroup.mute.mutedUntil).getTime() > Date.now())
        );

        if (msg.group !== selectedGroupIdRef.current) {
          setUnreadCounts((prev) => ({
            ...prev,
            [msg.group]: (prev[msg.group] || 0) + 1,
          }));
          const mentionedMe =
            Array.isArray(msg.mentions) &&
            msg.mentions.some((m) => (m?._id || m) === myId);
          if (mentionedMe) {
            setMentionCounts((prev) => ({
              ...prev,
              [msg.group]: (prev[msg.group] || 0) + 1,
            }));
          }
        }

        if (!isMutedGroup) {
          setSuppressUnreadTitle(false);
          if (!isTabFocusedRef.current) {
            setBlurredUnreadCount((prev) => prev + 1);
          }
        }
      }
    };

    const handleGroupTyping = ({ groupId, userId: typingUserId, userName, isTyping }) => {
      if (!groupId || !typingUserId || typingUserId === myId) return;
      if (!isTyping) {
        clearGroupUserTyping(groupId, typingUserId);
        return;
      }

      setGroupTypingUsers((prev) => ({
        ...prev,
        [groupId]: {
          ...(prev[groupId] || {}),
          [typingUserId]: userName || 'Someone',
        },
      }));

      const timerKey = `${groupId}:${typingUserId}`;
      if (groupTypingTimersRef.current[timerKey]) {
        clearTimeout(groupTypingTimersRef.current[timerKey]);
      }
      groupTypingTimersRef.current[timerKey] = setTimeout(() => {
        clearGroupUserTyping(groupId, typingUserId);
      }, 4000);
    };

    const handleGroupJoinRequest = ({ groupName, requester }) => {
      showToast(
        `${requester?.name || 'Someone'} asked to join ${groupName || 'your group'}.`,
        { type: 'info' }
      );
    };

    const handleGroupMention = ({ groupId, groupName, senderName, muted }) => {
      if (!groupId || muted) return;
      const onOtherChat = groupId !== selectedGroupIdRef.current || !isTabFocusedRef.current;
      if (onOtherChat) {
        showToast(
          `${senderName || 'Someone'} mentioned you in ${groupName || 'a group'}`,
          {
            type: 'info',
            action: {
              label: 'Open',
              onClick: () => {
                setGroups((latest) => {
                  const found = latest.find((g) => g._id === groupId);
                  if (found) {
                    setSelectedUser(null);
                    setSelectedGroup(found);
                    setActiveTab('chats');
                  }
                  return latest;
                });
              },
            },
          }
        );
      }
    };

    const handleGroupDeleted = ({ groupId, deletedBy, deletedByName }) => {
      if (!groupId) return;
      Object.keys(groupTypingTimersRef.current).forEach((timerKey) => {
        if (timerKey.startsWith(`${groupId}:`)) {
          clearTimeout(groupTypingTimersRef.current[timerKey]);
          delete groupTypingTimersRef.current[timerKey];
        }
      });
      removeGroupFromList(groupId);
      if (deletedBy && deletedBy !== myId) {
        showToast(`${deletedByName || 'An admin'} deleted the group.`, {
          type: 'info',
        });
      }
    };

    const handleMessageDeletedGlobal = ({
      messageId,
      scope,
      conversationType,
      groupId,
      text: deletedText,
    }) => {
      if (conversationType !== 'group' || !groupId || !messageId) return;
      if (scope === 'me') {
        setGroups((prev) => {
          const hit = prev.some((g) => g._id === groupId && g.lastMessage?._id === messageId);
          if (hit) fetchGroups();
          return prev;
        });
        return;
      }
      if (scope === 'everyone') {
        setGroups((prev) =>
          prev.map((g) =>
            g._id === groupId && g.lastMessage?._id === messageId
              ? {
                  ...g,
                  lastMessage: {
                    ...g.lastMessage,
                    type: 'text',
                    text: deletedText || 'This message was deleted',
                    deletedForEveryone: true,
                    file: undefined,
                  },
                }
              : g
          )
        );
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
    socket.on('group:created', handleGroupCreated);
    socket.on('group:updated', handleGroupUpdated);
    socket.on('group:member:added', handleGroupMemberAdded);
    socket.on('group:member:removed', handleGroupMemberRemoved);
    socket.on('group:message:receive', handleGroupMessageReceive);
    socket.on('group:typing', handleGroupTyping);
    socket.on('group:join_request', handleGroupJoinRequest);
    socket.on('group:mention', handleGroupMention);
    socket.on('group:deleted', handleGroupDeleted);
    socket.on('message:deleted', handleMessageDeletedGlobal);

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
      socket.off('group:created', handleGroupCreated);
      socket.off('group:updated', handleGroupUpdated);
      socket.off('group:member:added', handleGroupMemberAdded);
      socket.off('group:member:removed', handleGroupMemberRemoved);
      socket.off('group:message:receive', handleGroupMessageReceive);
      socket.off('group:typing', handleGroupTyping);
      socket.off('group:join_request', handleGroupJoinRequest);
      socket.off('group:mention', handleGroupMention);
      socket.off('group:deleted', handleGroupDeleted);
      socket.off('message:deleted', handleMessageDeletedGlobal);

      Object.values(typingTimersRef.current).forEach(clearTimeout);
      typingTimersRef.current = {};
      Object.values(groupTypingTimersRef.current).forEach(clearTimeout);
      groupTypingTimersRef.current = {};
    };
  }, [
    socket,
    user?._id,
    updateUser,
    patchSearchUserState,
    removeUserRelationships,
    fetchGroups,
    fetchRequests,
    fetchSearchUsers,
    upsertGroupInList,
    removeGroupFromList,
    showToast,
  ]);

  // 5. UI Action Handlers
  const handleSelectUser = (targetUser) => {
    setSelectedGroup(null);
    setSelectedUser(targetUser);
    setBlurredUnreadCount(0);
    setUnreadCounts((prev) => {
      if (!prev[targetUser._id]) return prev;
      const next = { ...prev };
      delete next[targetUser._id];
      return next;
    });
  };

  const handleSelectGroup = (targetGroup) => {
    setSelectedUser(null);
    setSelectedGroup(targetGroup);
    setBlurredUnreadCount(0);
    setUnreadCounts((prev) => {
      if (!prev[targetGroup._id]) return prev;
      const next = { ...prev };
      delete next[targetGroup._id];
      return next;
    });
    setMentionCounts((prev) => {
      if (!prev[targetGroup._id]) return prev;
      const next = { ...prev };
      delete next[targetGroup._id];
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
    setLoadingGroups(true);
    setLoadingRequests(true);
    fetchContacts();
    fetchGroups();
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

  const activeChatId = selectedGroup?._id || selectedUser?._id || null;
  const otherUnreadCount = Object.entries(unreadCounts).reduce(
    (sum, [chatId, count]) =>
      chatId !== activeChatId ? sum + (Number(count) || 0) : sum,
    0
  );

  const activeGroupTypers = selectedGroup?._id
    ? Object.values(groupTypingUsers[selectedGroup._id] || {}).filter(Boolean)
    : [];
  const activeGroupTypingText =
    activeGroupTypers.length === 1
      ? `${activeGroupTypers[0]} is typing...`
      : activeGroupTypers.length > 1
      ? `${activeGroupTypers.slice(0, 2).join(', ')} are typing...`
      : '';
  const isPartnerTyping = selectedGroup
    ? activeGroupTypers.length > 0
    : Boolean(selectedUser && typingUsers[selectedUser._id]);

  return (
    <div className={`chat-layout ${selectedUser || selectedGroup ? 'has-selected' : ''}`}>
      <Sidebar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        contacts={contacts}
        loadingContacts={loadingContacts}
        groups={groups}
        loadingGroups={loadingGroups}
        selectedUser={selectedUser}
        selectedGroup={selectedGroup}
        onSelectUser={handleSelectUser}
        onSelectGroup={handleSelectGroup}
        onOpenNewGroup={() => setNewGroupOpen(true)}
        newGroupButtonRef={newGroupButtonRef}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchResults={searchResults}
        loadingSearch={loadingSearch}
        incomingRequests={incomingRequests}
        outgoingRequests={outgoingRequests}
        loadingRequests={loadingRequests}
        busyActionId={busyActionId}
        onSendRequest={handleSendRequest}
        onAcceptRequest={handleAcceptRequest}
        onRejectRequest={handleRejectRequest}
        onCancelRequest={handleCancelRequest}
        onMessageUser={handleMessageFromSearch}
        typingUsers={typingUsers}
        groupTypingUsers={groupTypingUsers}
        unreadCounts={unreadCounts}
        mentionCounts={mentionCounts}
        onOpenSettings={() => setSettingsOpen(true)}
        settingsButtonRef={settingsButtonRef}
      />

      <SettingsPanel
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        returnFocusRef={settingsButtonRef}
      />

      <NewGroupModal
        isOpen={newGroupOpen}
        contacts={contacts}
        onClose={() => setNewGroupOpen(false)}
        onToast={showToast}
        returnFocusRef={newGroupButtonRef}
        onGroupCreated={(createdGroup) => {
          upsertGroupInList(createdGroup);
          handleSelectGroup(createdGroup);
          setActiveTab('chats');
        }}
      />

      <ChatWindow
        selectedUser={selectedUser}
        selectedGroup={selectedGroup}
        contacts={contacts}
        groups={groups}
        onBack={() => {
          setSelectedUser(null);
          setSelectedGroup(null);
        }}
        isPartnerTyping={isPartnerTyping}
        partnerTypingText={activeGroupTypingText}
        blockedHint={selectedUser ? blockedChatReasons[selectedUser._id] || '' : ''}
        onBlockUser={handleBlockUser}
        onUnblockUser={handleUnblockUser}
        onOpenDirectChat={handleMessageFromSearch}
        onGroupUpdated={upsertGroupInList}
        onGroupRemoved={removeGroupFromList}
        otherUnreadCount={otherUnreadCount}
      />
    </div>
  );
};

export default ChatPage;
