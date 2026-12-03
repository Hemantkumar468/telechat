import React, { Suspense, lazy, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useCall } from '../context/CallContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { FRIENDLY_MESSAGES, getFriendlyErrorMessage } from '../utils/errorMessages';
import {
  markStatusViewedInFeed,
  removeStatusFromFeed,
  setStatusLikedInFeed,
  upsertStatusIntoFeed,
} from '../utils/statusUtils';
import { sortChannelsByActivity } from '../utils/channelUtils';
import { getUserDisplayName } from '../utils/userDisplay';
import Sidebar from '../components/Sidebar';
import ChatWindow from '../components/ChatWindow';
import FullPageError from '../components/FullPageError';

const ChannelWindow = lazy(() => import('../components/ChannelWindow'));
const SettingsPanel = lazy(() => import('../components/SettingsPanel'));
const NewGroupModal = lazy(() => import('../components/NewGroupModal'));
const StatusCreateModal = lazy(() => import('../components/StatusCreateModal'));
const StatusViewerModal = lazy(() => import('../components/StatusViewerModal'));
const ChannelCreateModal = lazy(() => import('../components/ChannelCreateModal'));
const NotificationBellPanel = lazy(() => import('../components/NotificationBellPanel'));
const UserProfileSheet = lazy(() => import('../components/UserProfileSheet'));

const sortContactsByName = (list) =>
  [...list].sort((a, b) =>
    getUserDisplayName(a).localeCompare(getUserDisplayName(b))
  );

const sortGroupsByActivity = (list) =>
  [...list].sort((a, b) => {
    const aTime = new Date(a.lastMessage?.createdAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.lastMessage?.createdAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });

const ChatPage = () => {
  const { user, updateUser } = useAuth();
  const { socket } = useSocket();
  const { startCall, callState } = useCall();
  const { showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSubView, setSettingsInitialSubView] = useState('main');
  const settingsButtonRef = useRef(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const bellButtonRef = useRef(null);
  const [notifications, setNotifications] = useState([]);
  const [loadingNotifications, setLoadingNotifications] = useState(false);
  const [notificationsError, setNotificationsError] = useState('');
  const [notificationsPage, setNotificationsPage] = useState(1);
  const [hasMoreNotifications, setHasMoreNotifications] = useState(false);
  const [loadingMoreNotifications, setLoadingMoreNotifications] = useState(false);
  const [notificationUnreadCount, setNotificationUnreadCount] = useState(0);
  const [notificationBusyId, setNotificationBusyId] = useState(null);
  const notificationsLoadedRef = useRef(false);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const newGroupButtonRef = useRef(null);
  const [statusCreateOpen, setStatusCreateOpen] = useState(false);
  const [statusViewerState, setStatusViewerState] = useState({
    open: false,
    mode: 'feed', // 'feed' | 'mine'
    groupIndex: 0,
    statusIndex: 0,
  });
  const [channelCreateOpen, setChannelCreateOpen] = useState(false);
  const createChannelBtnRef = useRef(null);

  const [activeTab, setActiveTab] = useState(() => {
    const initial = searchParams.get('tab');
    if (initial === 'calls') return 'calls';
    if (initial === 'status') return 'status';
    if (initial === 'channels') return 'channels';
    if (initial === 'requests') return 'requests';
    return 'chats';
  });

  // Channels state ("Channels" tab)
  const [myChannels, setMyChannels] = useState([]);
  const [loadingMyChannels, setLoadingMyChannels] = useState(true);
  const [myChannelsError, setMyChannelsError] = useState('');
  const [myChannelsPage, setMyChannelsPage] = useState(1);
  const [hasMoreMyChannels, setHasMoreMyChannels] = useState(false);
  const [loadingMoreMyChannels, setLoadingMoreMyChannels] = useState(false);
  const [selectedChannel, setSelectedChannel] = useState(null);
  const selectedChannelIdRef = useRef(null);
  const channelLiveHandlerRef = useRef(null);

  // Status (24-hour stories) state
  const [myStatuses, setMyStatuses] = useState([]);
  const [statusFeed, setStatusFeed] = useState([]);
  const [loadingStatuses, setLoadingStatuses] = useState(true);
  const [statusLoadError, setStatusLoadError] = useState('');
  const [statusFeedPage, setStatusFeedPage] = useState(1);
  const [hasMoreStatusFeed, setHasMoreStatusFeed] = useState(false);
  const [loadingMoreStatuses, setLoadingMoreStatuses] = useState(false);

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
  const [searchPage, setSearchPage] = useState(1);
  const [hasMoreSearch, setHasMoreSearch] = useState(false);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const [deepLinkProfileUserId, setDeepLinkProfileUserId] = useState(null);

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
    selectedChannelIdRef.current = selectedChannel?._id || null;
  }, [selectedChannel]);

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

    if (selectedChannel?.name) {
      document.title = `${selectedChannel.name} · TeleChat`;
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
    selectedChannel?.name,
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

  // 3. Search registered non-blocked users with connection state (paginated)
  const fetchSearchUsers = useCallback(
    async (query = '', pageNum = 1, append = false) => {
      if (append) {
        setLoadingMoreSearch(true);
      } else {
        setLoadingSearch(true);
      }
      try {
        const encoded = encodeURIComponent(query.trim());
        const path = `/api/users?page=${pageNum}&limit=25${
          encoded ? `&search=${encoded}` : ''
        }`;
        const data = await apiFetch(path);
        const list = data.users || [];
        setSearchResults((prev) => {
          if (!append) return list;
          const seen = new Set(prev.map((u) => u._id));
          return [...prev, ...list.filter((u) => !seen.has(u._id))];
        });
        setSearchPage(pageNum);
        setHasMoreSearch(Boolean(data.pagination?.hasMore));
      } catch (error) {
        showToast(error, { type: 'error', fallback: 'Search did not work. Please try again.' });
        console.error('Failed to search users:', error.message);
      } finally {
        setLoadingSearch(false);
        setLoadingMoreSearch(false);
      }
    },
    [showToast]
  );

  const handleLoadMoreSearch = useCallback(() => {
    if (loadingMoreSearch || !hasMoreSearch) return;
    fetchSearchUsers(searchQuery, searchPage + 1, true);
  }, [fetchSearchUsers, hasMoreSearch, loadingMoreSearch, searchPage, searchQuery]);

  // 3b. Load active statuses ("My status" + contacts' feed)
  const fetchStatuses = useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoadingStatuses(true);
      setStatusLoadError('');
    }
    try {
      const [mineRes, feedRes] = await Promise.all([
        apiFetch('/api/status/mine?page=1&limit=50'),
        apiFetch('/api/status/feed?page=1&limit=30'),
      ]);
      setMyStatuses(mineRes.statuses || []);
      setStatusFeed(feedRes.feed || []);
      setStatusFeedPage(1);
      setHasMoreStatusFeed(Boolean(feedRes.pagination?.hasMore));
    } catch (error) {
      if (!silent) {
        setStatusLoadError(
          getFriendlyErrorMessage(error, 'Could not load statuses. Please try again.')
        );
      }
    } finally {
      if (!silent) {
        setLoadingStatuses(false);
      }
    }
  }, []);

  const handleLoadMoreStatuses = useCallback(async () => {
    if (loadingMoreStatuses || !hasMoreStatusFeed) return;
    setLoadingMoreStatuses(true);
    try {
      const nextPage = statusFeedPage + 1;
      const data = await apiFetch(`/api/status/feed?page=${nextPage}&limit=30`);
      const incoming = data.feed || [];
      setStatusFeed((prev) => {
        const seenOwnerIds = new Set(prev.map((g) => g.owner?._id));
        const additions = incoming.filter((g) => g.owner?._id && !seenOwnerIds.has(g.owner._id));
        return [...prev, ...additions];
      });
      setStatusFeedPage(nextPage);
      setHasMoreStatusFeed(Boolean(data.pagination?.hasMore));
    } catch (error) {
      showToast(error, {
        type: 'error',
        fallback: 'Could not load more statuses right now.',
      });
    } finally {
      setLoadingMoreStatuses(false);
    }
  }, [loadingMoreStatuses, hasMoreStatusFeed, statusFeedPage, showToast]);

  // 3c. Load followed/owned channels ("Channels" tab)
  const fetchMyChannels = useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoadingMyChannels(true);
      setMyChannelsError('');
    }
    try {
      const data = await apiFetch('/api/channels/mine?page=1&limit=50');
      const next = sortChannelsByActivity(data.channels || []);
      setMyChannels(next);
      setMyChannelsPage(1);
      setHasMoreMyChannels(Boolean(data.pagination?.hasMore));
      setSelectedChannel((prev) =>
        prev ? next.find((c) => c._id === prev._id) || prev : prev
      );
    } catch (error) {
      if (!silent) {
        setMyChannelsError(
          getFriendlyErrorMessage(error, 'Could not load your channels right now.')
        );
      }
    } finally {
      if (!silent) {
        setLoadingMyChannels(false);
      }
    }
  }, []);

  const handleLoadMoreMyChannels = useCallback(async () => {
    if (loadingMoreMyChannels || !hasMoreMyChannels) return;
    setLoadingMoreMyChannels(true);
    try {
      const nextPage = myChannelsPage + 1;
      const data = await apiFetch(`/api/channels/mine?page=${nextPage}&limit=50`);
      const incoming = data.channels || [];
      setMyChannels((prev) => {
        const seen = new Set(prev.map((c) => c._id));
        const merged = [...prev, ...incoming.filter((c) => !seen.has(c._id))];
        return sortChannelsByActivity(merged);
      });
      setMyChannelsPage(nextPage);
      setHasMoreMyChannels(Boolean(data.pagination?.hasMore));
    } catch (error) {
      showToast(error, {
        type: 'error',
        fallback: 'Could not load more channels right now.',
      });
    } finally {
      setLoadingMoreMyChannels(false);
    }
  }, [loadingMoreMyChannels, hasMoreMyChannels, myChannelsPage, showToast]);

  // 3d. Notifications (requests & calls only)
  const fetchNotificationUnreadCount = useCallback(async () => {
    try {
      const data = await apiFetch('/api/notifications/unread-count');
      setNotificationUnreadCount(Number(data.unreadCount) || 0);
    } catch {
      // Non-blocking background badge check
    }
  }, []);

  const fetchNotifications = useCallback(async (pageNum = 1, append = false) => {
    if (append) {
      setLoadingMoreNotifications(true);
    } else {
      setLoadingNotifications(true);
      setNotificationsError('');
    }
    try {
      const data = await apiFetch(`/api/notifications?page=${pageNum}&limit=20`);
      const incoming = data.notifications || [];
      setNotifications((prev) => {
        if (!append) return incoming;
        const seen = new Set(prev.map((n) => n._id));
        return [...prev, ...incoming.filter((n) => !seen.has(n._id))];
      });
      setNotificationsPage(pageNum);
      setHasMoreNotifications(Boolean(data.pagination?.hasMore));
      if (typeof data.unreadCount === 'number') {
        setNotificationUnreadCount(data.unreadCount);
      }
      notificationsLoadedRef.current = true;
    } catch (error) {
      if (!append) {
        setNotificationsError(
          getFriendlyErrorMessage(error, 'Could not load notifications right now.')
        );
      } else {
        showToast(error, {
          type: 'error',
          fallback: 'Could not load older notifications right now.',
        });
      }
    } finally {
      setLoadingNotifications(false);
      setLoadingMoreNotifications(false);
    }
  }, [showToast]);

  // Clear notification state cleanly on logout or account switch
  useEffect(() => {
    if (!user?._id) {
      setNotificationsOpen(false);
      setNotifications([]);
      setNotificationUnreadCount(0);
      setNotificationsError('');
      notificationsLoadedRef.current = false;
    }
  }, [user?._id]);

  // Initial data load
  useEffect(() => {
    fetchContacts();
    fetchGroups();
    fetchRequests();
    fetchStatuses();
    fetchMyChannels();
    fetchNotificationUnreadCount();
  }, [
    fetchContacts,
    fetchGroups,
    fetchRequests,
    fetchStatuses,
    fetchMyChannels,
    fetchNotificationUnreadCount,
  ]);

  // Handle deep links from Web Push (?tab=calls&callFrom=<id>), group invite (?group=<id>),
  // channel link (?channel=<slugOrId>), or profile link (?user=<id>)
  useEffect(() => {
    const requestedTab = searchParams.get('tab');
    const callFromId = searchParams.get('callFrom');
    const requestedGroupId = searchParams.get('group');
    const requestedChannel = searchParams.get('channel');
    const requestedUserId = searchParams.get('user');
    if (
      !requestedTab &&
      !callFromId &&
      !requestedGroupId &&
      !requestedChannel &&
      !requestedUserId
    ) {
      return;
    }

    if (requestedTab === 'calls') {
      setActiveTab('calls');
    } else if (requestedTab === 'status') {
      setActiveTab('status');
    } else if (requestedTab === 'channels') {
      setActiveTab('channels');
    } else if (requestedTab === 'requests') {
      setActiveTab('requests');
    }

    if (requestedChannel) {
      setActiveTab('channels');
      apiFetch(`/api/channels/${encodeURIComponent(requestedChannel)}`)
        .then((res) => {
          if (res?.channel) {
            setSelectedUser(null);
            setSelectedGroup(null);
            setSelectedChannel(res.channel);
          }
        })
        .catch((err) => {
          showToast(
            getFriendlyErrorMessage(err, 'Could not open this channel.'),
            { type: 'error' }
          );
        });
      setSearchParams({}, { replace: true });
      return;
    }

    if (requestedUserId) {
      if (user?._id && requestedUserId === user._id) {
        setSettingsInitialSubView('view');
        setSettingsOpen(true);
      } else {
        setDeepLinkProfileUserId(requestedUserId);
      }
      setSearchParams({}, { replace: true });
      return;
    }

    if (requestedGroupId) {
      const targetGroup = groups.find((g) => g._id === requestedGroupId);
      if (targetGroup) {
        setActiveTab('chats');
        setSelectedChannel(null);
        setSelectedUser(null);
        setSelectedGroup(targetGroup);
        setSearchParams({}, { replace: true });
        return;
      }
      if (loadingGroups) return;

      apiFetch(`/api/groups/${encodeURIComponent(requestedGroupId)}`)
        .then((res) => {
          if (res?.group) {
            setGroups((prev) =>
              prev.some((g) => g._id === res.group._id)
                ? prev
                : sortGroupsByActivity([res.group, ...prev])
            );
            setActiveTab('chats');
            setSelectedChannel(null);
            setSelectedUser(null);
            setSelectedGroup(res.group);
          }
        })
        .catch((err) => {
          showToast(
            getFriendlyErrorMessage(err, 'Could not open this group.'),
            { type: 'error' }
          );
        });
      setSearchParams({}, { replace: true });
      return;
    }

    if (callFromId && contacts.length > 0) {
      const target = contacts.find((c) => c._id === callFromId);
      if (target) {
        setSelectedChannel(null);
        setSelectedUser(target);
      }
      setSearchParams({}, { replace: true });
    } else if (requestedTab && !callFromId) {
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, contacts, groups, loadingGroups, setSearchParams, showToast, user?._id]);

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
    setStatusFeed((prev) => prev.filter((g) => g.owner?._id !== otherUserId));
    setMyChannels((prev) => prev.filter((ch) => ch.ownerId !== otherUserId));
    setSelectedChannel((prev) => (prev?.ownerId === otherUserId ? null : prev));
    setSearchResults((prev) => prev.filter((u) => u._id !== otherUserId));
    setIncomingRequests((prev) =>
      prev.filter((r) => r.requester?._id !== otherUserId)
    );
    setOutgoingRequests((prev) =>
      prev.filter((r) => r.recipient?._id !== otherUserId)
    );
    setNotifications((prev) => prev.filter((n) => n.actor?._id !== otherUserId));
    fetchNotificationUnreadCount();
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
  }, [fetchNotificationUnreadCount]);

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

    const handleRequestSent = ({ request }) => {
      if (!request?._id) return;
      setOutgoingRequests((prev) =>
        prev.some((r) => r._id === request._id) ? prev : [request, ...prev]
      );
      if (request.recipient?._id) {
        patchSearchUserState(request.recipient._id, 'outgoing_pending', request._id);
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
        fetchStatuses({ silent: true });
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
      fetchStatuses({ silent: true });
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

    const handleStatusNew = ({ status, ownerId, isMine } = {}) => {
      if (!status?._id) return;
      if (isMine || ownerId === myId) {
        setMyStatuses((prev) => {
          const withoutDup = prev.filter((item) => item._id !== status._id);
          return [status, ...withoutDup].sort(
            (a, b) =>
              new Date(b.createdAt || 0).getTime() -
              new Date(a.createdAt || 0).getTime()
          );
        });
        return;
      }
      setStatusFeed((prev) => upsertStatusIntoFeed(prev, status));
    };

    const handleStatusDeleted = ({ statusId, ownerId } = {}) => {
      if (!statusId) return;
      if (ownerId === myId) {
        setMyStatuses((prev) => prev.filter((s) => s._id !== statusId));
        return;
      }
      setStatusFeed((prev) => removeStatusFromFeed(prev, statusId, ownerId));
    };

    const handleStatusViewed = ({
      statusId,
      ownerId,
      viewersCount,
      selfViewed,
      viewerId,
    } = {}) => {
      if (!statusId) return;
      if (selfViewed && viewerId === myId) {
        setStatusFeed((prev) => markStatusViewedInFeed(prev, ownerId, statusId));
        return;
      }
      if (typeof viewersCount === 'number' && (!ownerId || ownerId === myId)) {
        setMyStatuses((prev) =>
          prev.map((s) => (s._id === statusId ? { ...s, viewersCount } : s))
        );
      }
    };

    const handleStatusLiked = ({
      statusId,
      ownerId,
      liked,
      likesCount,
      selfLiked,
      likerId,
    } = {}) => {
      if (!statusId) return;
      if (selfLiked && likerId === myId) {
        setStatusFeed((prev) => setStatusLikedInFeed(prev, ownerId, statusId, liked));
        return;
      }
      if (typeof likesCount === 'number' && (!ownerId || ownerId === myId)) {
        setMyStatuses((prev) =>
          prev.map((s) => (s._id === statusId ? { ...s, likesCount } : s))
        );
      }
    };

    const handleNotificationNew = ({ notification, unreadCount }) => {
      if (notification?._id) {
        setNotifications((prev) => {
          if (prev.some((n) => n._id === notification._id)) return prev;
          return [notification, ...prev];
        });
      }
      if (typeof unreadCount === 'number') {
        setNotificationUnreadCount(unreadCount);
      } else {
        setNotificationUnreadCount((prev) => prev + 1);
      }
    };

    const handleNotificationRemoved = ({ refId, type, unreadCount }) => {
      if (refId) {
        setNotifications((prev) =>
          prev.map((n) =>
            n.refId === refId && (!type || n.type === type)
              ? { ...n, actionStatus: 'cancelled', read: true }
              : n
          )
        );
      }
      if (typeof unreadCount === 'number') {
        setNotificationUnreadCount(unreadCount);
      } else {
        fetchNotificationUnreadCount();
      }
    };

    const handleNotificationUpdated = ({ refId, type, actionStatus, read, unreadCount }) => {
      if (refId) {
        setNotifications((prev) =>
          prev.map((n) =>
            n.refId === refId && (!type || n.type === type)
              ? {
                  ...n,
                  ...(actionStatus !== undefined ? { actionStatus } : {}),
                  ...(typeof read === 'boolean' ? { read } : {}),
                }
              : n
          )
        );
      }
      if (typeof unreadCount === 'number') {
        setNotificationUnreadCount(unreadCount);
      }
    };

    const handleNotificationReadAll = ({ unreadCount }) => {
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setNotificationUnreadCount(typeof unreadCount === 'number' ? unreadCount : 0);
    };

    const handleNotificationDeleted = ({ notificationId, unreadCount }) => {
      if (notificationId) {
        setNotifications((prev) => prev.filter((n) => n._id !== notificationId));
      }
      if (typeof unreadCount === 'number') {
        setNotificationUnreadCount(unreadCount);
      }
    };

    socket.on('typing:start', handleTypingStart);
    socket.on('typing:stop', handleTypingStop);
    socket.on('user:offline', handleUserOffline);
    socket.on('message:receive', handleIncomingMessage);
    socket.on('request:sent', handleRequestSent);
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
    const mergeChannelBroadcast = (prevItem, incoming) => {
      if (!prevItem || !incoming?._id || prevItem._id !== incoming._id) return prevItem;
      return {
        ...prevItem,
        name: incoming.name ?? prevItem.name,
        description: incoming.description ?? prevItem.description,
        photo: incoming.photo !== undefined ? incoming.photo : prevItem.photo,
        visibility: incoming.visibility ?? prevItem.visibility,
        slug: incoming.slug !== undefined ? incoming.slug : prevItem.slug,
        followersCount:
          incoming.followersCount !== undefined
            ? incoming.followersCount
            : prevItem.followersCount,
        admins: Array.isArray(incoming.admins) ? incoming.admins : prevItem.admins,
        inviteToken:
          incoming.visibility === 'public'
            ? null
            : incoming.inviteToken || prevItem.inviteToken,
      };
    };

    const handleChannelPostNew = ({ channelId, post }) => {
      if (!channelId || !post?._id) return;
      const isViewing = selectedChannelIdRef.current === channelId;
      const authorId = post.createdBy?._id || post.createdBy || null;
      const isOwnPost = Boolean(post.isMine || (authorId && authorId === user?._id));

      setMyChannels((prev) => {
        if (!prev.some((ch) => ch._id === channelId)) return prev;
        const updated = prev.map((ch) => {
          if (ch._id !== channelId) return ch;
          return {
            ...ch,
            lastPost: {
              _id: post._id,
              type: post.type,
              content: post.content,
              mediaName: post.mediaName,
              poll: post.poll,
              createdAt: post.createdAt,
            },
            unreadCount: isViewing
              ? 0
              : isOwnPost
              ? Number(ch.unreadCount) || 0
              : (Number(ch.unreadCount) || 0) + 1,
          };
        });
        return sortChannelsByActivity(updated);
      });

      channelLiveHandlerRef.current?.onPostNew?.({ channelId, post });
    };

    const handleChannelPostDeleted = ({ channelId, postId }) => {
      if (!channelId || !postId) return;
      channelLiveHandlerRef.current?.onPostDeleted?.({ channelId, postId });
      setMyChannels((prev) => {
        const match = prev.find((ch) => ch._id === channelId);
        if (match?.lastPost?._id === postId) {
          fetchMyChannels({ silent: true });
        }
        return prev;
      });
    };

    const handleChannelReaction = (payload) => {
      channelLiveHandlerRef.current?.onReaction?.(payload);
    };

    const handleChannelPollUpdated = (payload) => {
      channelLiveHandlerRef.current?.onPollUpdated?.(payload);
    };

    const handleChannelUpdatedSocket = ({ channel }) => {
      if (!channel?._id) return;
      setMyChannels((prev) =>
        prev.map((ch) => (ch._id === channel._id ? mergeChannelBroadcast(ch, channel) : ch))
      );
      setSelectedChannel((prev) =>
        prev?._id === channel._id ? mergeChannelBroadcast(prev, channel) : prev
      );
    };

    const handleChannelRoleUpdated = ({ channelId, role }) => {
      if (!channelId || !role) return;
      const applyRole = (item) => {
        if (!item || item._id !== channelId) return item;
        const isOwner = Boolean(item.isOwner);
        const isAdmin = role === 'admin';
        return {
          ...item,
          myRole: isOwner ? 'owner' : role,
          isAdmin,
          canPost: isOwner || isAdmin,
        };
      };
      setMyChannels((prev) => prev.map(applyRole));
      setSelectedChannel((prev) => applyRole(prev));

      if (selectedChannelIdRef.current === channelId) {
        apiFetch(`/api/channels/${channelId}`)
          .then((res) => {
            if (res?.channel && selectedChannelIdRef.current === res.channel._id) {
              setSelectedChannel(res.channel);
            }
          })
          .catch(() => {});
      }

      showToast(
        role === 'admin'
          ? 'You are now an admin of a channel.'
          : 'You are now a follower of a channel.',
        { type: 'info' }
      );
    };

    const handleChannelDeletedSocket = ({ channelId }) => {
      if (!channelId) return;
      setMyChannels((prev) => prev.filter((ch) => ch._id !== channelId));
      if (selectedChannelIdRef.current === channelId) {
        setSelectedChannel(null);
        showToast('This channel was deleted by its owner.', { type: 'info' });
      }
    };

    const handleChannelUnfollowedSocket = ({ channelId, reason }) => {
      if (!channelId) return;
      setMyChannels((prev) => prev.filter((ch) => ch._id !== channelId));
      if (selectedChannelIdRef.current === channelId) {
        setSelectedChannel(null);
        showToast(
          reason === 'blocked'
            ? 'You can no longer view this channel.'
            : 'You no longer follow this channel.',
          { type: 'info' }
        );
      }
    };

    socket.on('status:new', handleStatusNew);
    socket.on('status:deleted', handleStatusDeleted);
    socket.on('status:viewed', handleStatusViewed);
    socket.on('status:liked', handleStatusLiked);
    socket.on('channel:post:new', handleChannelPostNew);
    socket.on('channel:post:deleted', handleChannelPostDeleted);
    socket.on('channel:reaction', handleChannelReaction);
    socket.on('channel:poll:updated', handleChannelPollUpdated);
    socket.on('channel:updated', handleChannelUpdatedSocket);
    socket.on('channel:role:updated', handleChannelRoleUpdated);
    socket.on('channel:deleted', handleChannelDeletedSocket);
    socket.on('channel:unfollowed', handleChannelUnfollowedSocket);
    socket.on('notification:new', handleNotificationNew);
    socket.on('notification:removed', handleNotificationRemoved);
    socket.on('notification:updated', handleNotificationUpdated);
    socket.on('notification:read_all', handleNotificationReadAll);
    socket.on('notification:deleted', handleNotificationDeleted);

    return () => {
      socket.off('typing:start', handleTypingStart);
      socket.off('typing:stop', handleTypingStop);
      socket.off('user:offline', handleUserOffline);
      socket.off('message:receive', handleIncomingMessage);
      socket.off('request:sent', handleRequestSent);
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
      socket.off('status:new', handleStatusNew);
      socket.off('status:deleted', handleStatusDeleted);
      socket.off('status:viewed', handleStatusViewed);
      socket.off('status:liked', handleStatusLiked);
      socket.off('channel:post:new', handleChannelPostNew);
      socket.off('channel:post:deleted', handleChannelPostDeleted);
      socket.off('channel:reaction', handleChannelReaction);
      socket.off('channel:poll:updated', handleChannelPollUpdated);
      socket.off('channel:updated', handleChannelUpdatedSocket);
      socket.off('channel:role:updated', handleChannelRoleUpdated);
      socket.off('channel:deleted', handleChannelDeletedSocket);
      socket.off('channel:unfollowed', handleChannelUnfollowedSocket);
      socket.off('notification:new', handleNotificationNew);
      socket.off('notification:removed', handleNotificationRemoved);
      socket.off('notification:updated', handleNotificationUpdated);
      socket.off('notification:read_all', handleNotificationReadAll);
      socket.off('notification:deleted', handleNotificationDeleted);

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
    fetchStatuses,
    fetchMyChannels,
    fetchNotificationUnreadCount,
    upsertGroupInList,
    removeGroupFromList,
    showToast,
  ]);

  // 5. UI Action Handlers
  const handleSelectUser = (targetUser) => {
    setSelectedGroup(null);
    setSelectedChannel(null);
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
    if (!targetGroup?._id) return;
    const resolvedGroup = Array.isArray(targetGroup.members)
      ? targetGroup
      : groups.find((g) => g._id === targetGroup._id) || targetGroup;
    setSelectedUser(null);
    setSelectedChannel(null);
    setSelectedGroup(resolvedGroup);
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

  const handleSelectChannel = useCallback((channel) => {
    if (!channel?._id) return;
    setSelectedUser(null);
    setSelectedGroup(null);
    setSelectedChannel(channel);
    setBlurredUnreadCount(0);
    setMyChannels((prev) =>
      prev.map((ch) => (ch._id === channel._id ? { ...ch, unreadCount: 0 } : ch))
    );
  }, []);

  const handlePostsRead = useCallback((channelId) => {
    if (!channelId) return;
    setMyChannels((prev) =>
      prev.map((ch) => (ch._id === channelId ? { ...ch, unreadCount: 0 } : ch))
    );
  }, []);

  const handleChannelUpdated = useCallback((updated) => {
    if (!updated?._id) return;
    setSelectedChannel((prev) =>
      prev?._id === updated._id ? { ...prev, ...updated } : prev
    );
    setMyChannels((prev) => {
      const exists = prev.some((ch) => ch._id === updated._id);
      if (exists) {
        return sortChannelsByActivity(
          prev.map((ch) => (ch._id === updated._id ? { ...ch, ...updated } : ch))
        );
      }
      if (updated.isFollowing || updated.isOwner || updated.isAdmin) {
        return sortChannelsByActivity([updated, ...prev]);
      }
      return prev;
    });
  }, []);

  const handleChannelFollowed = useCallback((followedChannel) => {
    if (!followedChannel?._id) return;
    setMyChannels((prev) => {
      const filtered = prev.filter((ch) => ch._id !== followedChannel._id);
      return sortChannelsByActivity([{ ...followedChannel, isFollowing: true }, ...filtered]);
    });
    setSelectedChannel((prev) =>
      prev?._id === followedChannel._id ? { ...prev, ...followedChannel, isFollowing: true } : prev
    );
  }, []);

  const handleFollowChannel = useCallback(
    async (channelId) => {
      if (!channelId) return null;
      try {
        const data = await apiFetch(`/api/channels/${channelId}/follow`, {
          method: 'POST',
        });
        if (data?.channel) {
          handleChannelFollowed(data.channel);
          showToast(`Following ${data.channel.name}.`, { type: 'success' });
          return data.channel;
        }
        return null;
      } catch (err) {
        showToast(
          getFriendlyErrorMessage(err, 'Could not follow this channel right now.'),
          { type: 'error' }
        );
        return null;
      }
    },
    [handleChannelFollowed, showToast]
  );

  const handleChannelUnfollowed = useCallback((channelId) => {
    if (!channelId) return;
    setMyChannels((prev) => prev.filter((ch) => ch._id !== channelId));
    setSelectedChannel((prev) => (prev?._id === channelId ? null : prev));
  }, []);

  const handleChannelDeleted = useCallback((channelId) => {
    if (!channelId) return;
    setMyChannels((prev) => prev.filter((ch) => ch._id !== channelId));
    setSelectedChannel((prev) => (prev?._id === channelId ? null : prev));
  }, []);

  const registerChannelLiveHandler = useCallback((handlerObj) => {
    channelLiveHandlerRef.current = handlerObj;
    return () => {
      if (channelLiveHandlerRef.current === handlerObj) {
        channelLiveHandlerRef.current = null;
      }
    };
  }, []);

  const handleSendRequest = async (targetUserId) => {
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
        fetchStatuses({ silent: true });
        showToast('Contact request accepted. You can now chat!', { type: 'success' });
      } else if (reqDoc) {
        setOutgoingRequests((prev) =>
          prev.some((r) => r._id === reqDoc._id) ? prev : [reqDoc, ...prev]
        );
        patchSearchUserState(targetUserId, 'outgoing_pending', reqDoc._id);
        showToast('Connection request sent.', { type: 'success' });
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
      fetchStatuses({ silent: true });
      showToast('Contact request accepted.', { type: 'success' });
      return { ok: true, request: reqDoc };
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not accept request. Please try again.' });
      return { ok: false, error };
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
      const requesterId =
        data.request?.requester?._id || data.request?.requester || null;
      if (requesterId) {
        patchSearchUserState(requesterId, 'none', null);
      }
      showToast('Request declined.', { type: 'info' });
      return { ok: true, request: data.request };
    } catch (error) {
      showToast(error, { type: 'error', fallback: 'Could not decline request. Please try again.' });
      return { ok: false, error };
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
      showToast('Request cancelled.', { type: 'info' });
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

  const unseenStatusCount = useMemo(
    () =>
      statusFeed.reduce((sum, group) => sum + (Number(group.unseenCount) || 0), 0),
    [statusFeed]
  );

  const statusViewerGroups = useMemo(() => {
    if (statusViewerState.mode === 'mine') {
      if (myStatuses.length === 0) return [];
      return [
        {
          owner: user,
          isMine: true,
          statuses: [...myStatuses]
            .sort(
              (a, b) =>
                new Date(a.createdAt || 0).getTime() -
                new Date(b.createdAt || 0).getTime()
            )
            .map((s) => ({ ...s, isMine: true })),
        },
      ];
    }
    return statusFeed;
  }, [statusViewerState.mode, myStatuses, statusFeed, user]);

  const handleOpenMyStatus = () => {
    if (myStatuses.length === 0) {
      setStatusCreateOpen(true);
      return;
    }
    setStatusViewerState({
      open: true,
      mode: 'mine',
      groupIndex: 0,
      statusIndex: 0,
    });
  };

  const handleOpenContactStatus = (groupIndex) => {
    const targetGroup = statusFeed[groupIndex];
    if (!targetGroup || !targetGroup.statuses?.length) return;
    const firstUnseenIdx = targetGroup.statuses.findIndex((s) => !s.viewedByMe);
    setStatusViewerState({
      open: true,
      mode: 'feed',
      groupIndex,
      statusIndex: firstUnseenIdx >= 0 ? firstUnseenIdx : 0,
    });
  };

  const handleStatusCreated = (createdStatus) => {
    if (!createdStatus?._id) return;
    setMyStatuses((prev) => {
      const filtered = prev.filter((item) => item._id !== createdStatus._id);
      return [createdStatus, ...filtered];
    });
  };

  const handleStatusViewedLocal = useCallback((ownerId, statusId) => {
    setStatusFeed((prev) => markStatusViewedInFeed(prev, ownerId, statusId));
  }, []);

  const handleStatusLikedLocal = useCallback((ownerId, statusId, liked) => {
    setStatusFeed((prev) => setStatusLikedInFeed(prev, ownerId, statusId, liked));
  }, []);

  const handleStatusDeletedLocal = useCallback(
    (statusId, ownerId) => {
      if (!ownerId || ownerId === user?._id) {
        setMyStatuses((prev) => prev.filter((s) => s._id !== statusId));
        return;
      }
      setStatusFeed((prev) => removeStatusFromFeed(prev, statusId, ownerId));
    },
    [user?._id]
  );

  const handleOpenReplyChat = (ownerUser) => {
    if (!ownerUser?._id) return;
    const matched = contacts.find((c) => c._id === ownerUser._id) || ownerUser;
    handleMessageFromSearch(matched);
  };

  const handleToggleNotifications = useCallback(() => {
    setNotificationsOpen((prev) => {
      const next = !prev;
      if (next) {
        fetchNotifications(1, false);
      }
      return next;
    });
  }, [fetchNotifications]);

  const handleLoadMoreNotifications = useCallback(() => {
    if (loadingMoreNotifications || !hasMoreNotifications) return;
    fetchNotifications(notificationsPage + 1, true);
  }, [loadingMoreNotifications, hasMoreNotifications, notificationsPage, fetchNotifications]);

  const handleMarkNotificationRead = useCallback(
    async (item) => {
      if (!item?._id || item.read) return;
      setNotifications((prev) =>
        prev.map((n) => (n._id === item._id ? { ...n, read: true } : n))
      );
      setNotificationUnreadCount((prev) => Math.max(0, prev - 1));
      try {
        const data = await apiFetch(`/api/notifications/${item._id}/read`, {
          method: 'PATCH',
        });
        if (typeof data.unreadCount === 'number') {
          setNotificationUnreadCount(data.unreadCount);
        }
      } catch {
        // Keep optimistic state silently; next refresh reconciles
      }
    },
    []
  );

  const handleMarkAllNotificationsRead = useCallback(async () => {
    if (notificationBusyId === 'read-all') return;
    setNotificationBusyId('read-all');
    try {
      const data = await apiFetch('/api/notifications/read-all', {
        method: 'PATCH',
      });
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setNotificationUnreadCount(Number(data.unreadCount) || 0);
    } catch (error) {
      showToast(error, {
        type: 'error',
        fallback: 'Could not mark notifications as read.',
      });
    } finally {
      setNotificationBusyId(null);
    }
  }, [notificationBusyId, showToast]);

  const handleDeleteNotification = useCallback(
    async (notificationId) => {
      if (!notificationId || notificationBusyId) return;
      setNotificationBusyId(notificationId);
      try {
        const data = await apiFetch(`/api/notifications/${notificationId}`, {
          method: 'DELETE',
        });
        setNotifications((prev) => prev.filter((n) => n._id !== notificationId));
        if (typeof data.unreadCount === 'number') {
          setNotificationUnreadCount(data.unreadCount);
        }
      } catch (error) {
        showToast(error, {
          type: 'error',
          fallback: 'Could not remove notification.',
        });
      } finally {
        setNotificationBusyId(null);
      }
    },
    [notificationBusyId, showToast]
  );

  const handleAcceptFromBell = useCallback(
    async (item) => {
      if (!item?.refId || notificationBusyId) return;
      setNotificationBusyId(item._id);
      const result = await handleAcceptRequest(item.refId);
      setNotificationBusyId(null);

      if (result?.ok) {
        setNotifications((prev) =>
          prev.map((n) =>
            n._id === item._id ? { ...n, actionStatus: 'accepted', read: true } : n
          )
        );
        if (!item.read) {
          setNotificationUnreadCount((prev) => Math.max(0, prev - 1));
        }
        return;
      }

      if (result?.error?.status === 404 || result?.error?.status === 400) {
        setNotifications((prev) =>
          prev.map((n) =>
            n._id === item._id ? { ...n, actionStatus: 'cancelled', read: true } : n
          )
        );
        fetchNotificationUnreadCount();
      }
    },
    [notificationBusyId, handleAcceptRequest, fetchNotificationUnreadCount]
  );

  const handleRejectFromBell = useCallback(
    async (item) => {
      if (!item?.refId || notificationBusyId) return;
      setNotificationBusyId(item._id);
      const result = await handleRejectRequest(item.refId);
      setNotificationBusyId(null);

      if (result?.ok) {
        setNotifications((prev) =>
          prev.map((n) =>
            n._id === item._id ? { ...n, actionStatus: 'rejected', read: true } : n
          )
        );
        if (!item.read) {
          setNotificationUnreadCount((prev) => Math.max(0, prev - 1));
        }
        return;
      }

      if (result?.error?.status === 404 || result?.error?.status === 400) {
        setNotifications((prev) =>
          prev.map((n) =>
            n._id === item._id ? { ...n, actionStatus: 'cancelled', read: true } : n
          )
        );
        fetchNotificationUnreadCount();
      }
    },
    [notificationBusyId, handleRejectRequest, fetchNotificationUnreadCount]
  );

  const handleCallBackFromBell = useCallback(
    async (item) => {
      if (!item?.actor?._id || item.actor?.deleted) return;
      if (callState !== 'idle') {
        showToast('You are already on another call.', { type: 'info' });
        return;
      }
      await handleMarkNotificationRead(item);
      setNotificationsOpen(false);
      startCall(item.actor, item.callType === 'video' ? 'video' : 'audio');
    },
    [callState, handleMarkNotificationRead, startCall, showToast]
  );

  const handleOpenNotificationTarget = useCallback(
    async (item) => {
      await handleMarkNotificationRead(item);
      setNotificationsOpen(false);

      if (item.type === 'request') {
        setSelectedUser(null);
        setSelectedGroup(null);
        setSelectedChannel(null);
        setActiveTab('requests');
        return;
      }

      if (item.type === 'request_accepted' && item.actor?._id && !item.actor?.deleted) {
        const matched =
          contacts.find((c) => c._id === item.actor._id) || item.actor;
        handleSelectUser(matched);
        setActiveTab('chats');
        return;
      }

      if (item.type === 'missed_call' || item.type === 'incoming_call') {
        setSelectedUser(null);
        setSelectedGroup(null);
        setSelectedChannel(null);
        setActiveTab('calls');
      }
    },
    [handleMarkNotificationRead, contacts]
  );

  const handleRetryInitialLoad = () => {
    setLoadingContacts(true);
    setLoadingGroups(true);
    setLoadingRequests(true);
    fetchContacts();
    fetchGroups();
    fetchRequests();
    fetchStatuses();
    fetchMyChannels();
    fetchNotificationUnreadCount();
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

  const nowMs = Date.now();
  const channelUnreadTotal = myChannels.reduce((sum, ch) => {
    if (ch._id === selectedChannel?._id) return sum;
    if (ch.mutedUntil && new Date(ch.mutedUntil).getTime() > nowMs) return sum;
    return sum + (Number(ch.unreadCount) || 0);
  }, 0);

  const activeChatId = selectedGroup?._id || selectedUser?._id || null;
  const otherUnreadCount =
    Object.entries(unreadCounts).reduce(
      (sum, [chatId, count]) =>
        chatId !== activeChatId ? sum + (Number(count) || 0) : sum,
      0
    ) + channelUnreadTotal;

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
    <div
      className={`chat-layout ${
        selectedUser || selectedGroup || selectedChannel ? 'has-selected' : ''
      }`}
    >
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
        hasMoreSearch={hasMoreSearch}
        loadingMoreSearch={loadingMoreSearch}
        onLoadMoreSearch={handleLoadMoreSearch}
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
        onOpenSettings={() => {
          setSettingsInitialSubView('main');
          setSettingsOpen(true);
        }}
        settingsButtonRef={settingsButtonRef}
        myStatuses={myStatuses}
        statusFeed={statusFeed}
        loadingStatuses={loadingStatuses}
        statusLoadError={statusLoadError}
        hasMoreStatusFeed={hasMoreStatusFeed}
        loadingMoreStatuses={loadingMoreStatuses}
        onLoadMoreStatuses={handleLoadMoreStatuses}
        onRetryStatuses={() => fetchStatuses()}
        onOpenStatusCreate={() => setStatusCreateOpen(true)}
        onOpenMyStatus={handleOpenMyStatus}
        onOpenContactStatus={handleOpenContactStatus}
        onOpenStatusPrivacy={() => {
          setSettingsInitialSubView('privacy');
          setSettingsOpen(true);
        }}
        unseenStatusCount={unseenStatusCount}
        myChannels={myChannels}
        loadingMyChannels={loadingMyChannels}
        myChannelsError={myChannelsError}
        hasMoreMyChannels={hasMoreMyChannels}
        loadingMoreMyChannels={loadingMoreMyChannels}
        onLoadMoreMyChannels={handleLoadMoreMyChannels}
        onRetryMyChannels={() => fetchMyChannels()}
        selectedChannel={selectedChannel}
        onSelectChannel={handleSelectChannel}
        onFollowChannel={handleFollowChannel}
        onOpenCreateChannel={() => setChannelCreateOpen(true)}
        createChannelBtnRef={createChannelBtnRef}
        channelUnreadTotal={channelUnreadTotal}
        notificationUnreadCount={notificationUnreadCount}
        notificationsOpen={notificationsOpen}
        onToggleNotifications={handleToggleNotifications}
        bellButtonRef={bellButtonRef}
      />

      {notificationsOpen && (
        <Suspense fallback={null}>
          <NotificationBellPanel
            isOpen={notificationsOpen}
            onClose={() => {
              setNotificationsOpen(false);
              requestAnimationFrame(() => bellButtonRef.current?.focus?.());
            }}
            returnFocusRef={bellButtonRef}
            notifications={notifications}
            unreadCount={notificationUnreadCount}
            loading={loadingNotifications}
            error={notificationsError}
            hasMore={hasMoreNotifications}
            loadingMore={loadingMoreNotifications}
            busyId={notificationBusyId || busyActionId}
            onRetry={() => fetchNotifications(1, false)}
            onLoadMore={handleLoadMoreNotifications}
            onMarkAllRead={handleMarkAllNotificationsRead}
            onMarkOneRead={handleMarkNotificationRead}
            onDeleteNotification={handleDeleteNotification}
            onAcceptRequestNotification={handleAcceptFromBell}
            onRejectRequestNotification={handleRejectFromBell}
            onCallBackNotification={handleCallBackFromBell}
            onOpenNotification={handleOpenNotificationTarget}
          />
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsPanel
            isOpen={settingsOpen}
            contacts={contacts}
            initialSubView={settingsInitialSubView}
            onClose={() => {
              setSettingsOpen(false);
              requestAnimationFrame(() => settingsButtonRef.current?.focus?.());
            }}
            returnFocusRef={settingsButtonRef}
          />
        </Suspense>
      )}

      {newGroupOpen && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {statusCreateOpen && (
        <Suspense fallback={null}>
          <StatusCreateModal
            isOpen={statusCreateOpen}
            user={user}
            contacts={contacts}
            onClose={() => setStatusCreateOpen(false)}
            onStatusCreated={handleStatusCreated}
            onUserUpdated={updateUser}
            onToast={showToast}
          />
        </Suspense>
      )}

      {statusViewerState.open && (
        <Suspense fallback={null}>
          <StatusViewerModal
            isOpen={statusViewerState.open}
            groups={statusViewerGroups}
            initialGroupIndex={statusViewerState.groupIndex}
            initialStatusIndex={statusViewerState.statusIndex}
            onClose={() => setStatusViewerState((prev) => ({ ...prev, open: false }))}
            onStatusViewed={handleStatusViewedLocal}
            onStatusLiked={handleStatusLikedLocal}
            onStatusDeleted={handleStatusDeletedLocal}
            onOpenReplyChat={handleOpenReplyChat}
            onAddMoreStatus={() => setStatusCreateOpen(true)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {channelCreateOpen && (
        <Suspense fallback={null}>
          <ChannelCreateModal
            isOpen={channelCreateOpen}
            onClose={() => setChannelCreateOpen(false)}
            onToast={showToast}
            returnFocusRef={createChannelBtnRef}
            onChannelCreated={(createdChannel) => {
              setMyChannels((prev) =>
                sortChannelsByActivity([
                  createdChannel,
                  ...prev.filter((c) => c._id !== createdChannel._id),
                ])
              );
              handleSelectChannel(createdChannel);
              setActiveTab('channels');
            }}
          />
        </Suspense>
      )}

      {deepLinkProfileUserId && (
        <Suspense fallback={null}>
          <UserProfileSheet
            userId={deepLinkProfileUserId}
            isOpen={Boolean(deepLinkProfileUserId)}
            onClose={() => setDeepLinkProfileUserId(null)}
            onMessageUser={(target) => {
              setDeepLinkProfileUserId(null);
              handleMessageFromSearch(target);
            }}
            onBlockUser={handleBlockUser}
            onUnblockUser={handleUnblockUser}
          />
        </Suspense>
      )}

      {selectedChannel ? (
        <Suspense fallback={<main className="chat-window"><div className="chat-empty"><div className="spinner" /></div></main>}>
          <ChannelWindow
            channel={selectedChannel}
            onBack={() => setSelectedChannel(null)}
            otherUnreadCount={otherUnreadCount}
            onChannelUpdated={handleChannelUpdated}
            onChannelFollowed={handleChannelFollowed}
            onChannelUnfollowed={handleChannelUnfollowed}
            onChannelDeleted={handleChannelDeleted}
            onPostsRead={handlePostsRead}
            registerChannelLiveHandler={registerChannelLiveHandler}
          />
        </Suspense>
      ) : (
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
      )}
    </div>
  );
};

export default ChatPage;
