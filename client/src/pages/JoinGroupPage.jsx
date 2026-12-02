import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import Avatar from '../components/Avatar';
import Logo from '../components/Logo';

const JoinGroupPage = () => {
  const { token } = useParams();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { socket } = useSocket();
  const { showToast } = useToast();

  const [invite, setInvite] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [joining, setJoining] = useState(false);

  const loadInvitePreview = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const data = await apiFetch(
        `/api/groups/invite/${encodeURIComponent(token || '')}`,
        { skipAuthRedirect: true }
      );
      setInvite(data?.invite || null);
    } catch (err) {
      setInvite(null);
      setErrorMsg(
        getFriendlyErrorMessage(err, 'This invite link is invalid or has been turned off.')
      );
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    loadInvitePreview();
  }, [loadInvitePreview, user?._id]);

  // Listen live while waiting on /join/:token in case an admin approves/declines the request
  useEffect(() => {
    if (!socket || !user?._id || !invite?.groupId) return undefined;

    const handleResolved = ({ groupId, approved }) => {
      if (groupId !== invite.groupId) return;
      if (approved) {
        showToast('Your request was approved!', { type: 'success' });
        navigate(`/chat?group=${encodeURIComponent(groupId)}`, { replace: true });
      } else {
        setInvite((prev) => (prev ? { ...prev, pendingApproval: false } : prev));
        showToast('Your join request was declined.', { type: 'info' });
      }
    };

    const handleAdded = ({ groupId }) => {
      if (groupId !== invite.groupId) return;
      navigate(`/chat?group=${encodeURIComponent(groupId)}`, { replace: true });
    };

    socket.on('group:join_request:resolved', handleResolved);
    socket.on('group:member:added', handleAdded);
    return () => {
      socket.off('group:join_request:resolved', handleResolved);
      socket.off('group:member:added', handleAdded);
    };
  }, [socket, user?._id, invite?.groupId, navigate, showToast]);

  const handleJoinClick = async () => {
    if (!invite || joining) return;

    if (!user) {
      navigate(`/login?next=${encodeURIComponent(`/join/${token || ''}`)}`);
      return;
    }

    if (invite.alreadyMember) {
      navigate(`/chat?group=${encodeURIComponent(invite.groupId)}`);
      return;
    }

    setJoining(true);
    try {
      const data = await apiFetch(
        `/api/groups/invite/${encodeURIComponent(token || '')}/join`,
        { method: 'POST' }
      );

      if (data?.status === 'pending_approval') {
        setInvite((prev) => (prev ? { ...prev, pendingApproval: true } : prev));
        showToast(
          data.message || 'Request sent. You will join as soon as a group admin approves.',
          { type: 'info' }
        );
        return;
      }

      const targetGroupId = data?.group?._id || invite.groupId;
      showToast(
        data?.status === 'already_member' ? 'Opening group chat.' : 'You joined the group!',
        { type: 'success' }
      );
      navigate(`/chat?group=${encodeURIComponent(targetGroupId)}`, { replace: true });
    } catch (err) {
      const msg = getFriendlyErrorMessage(err, 'Could not join this group right now.');
      showToast(msg, { type: 'error' });
      if (err?.status === 404) {
        setInvite(null);
        setErrorMsg(msg);
      }
    } finally {
      setJoining(false);
    }
  };

  if (loading || authLoading) {
    return (
      <div className="screen-center loading-screen">
        <Logo size="lg" variant="full" layout="stacked" className="loading-screen-logo" />
        <div className="spinner" aria-hidden="true" />
        <p className="loading-screen-text">Loading group invite...</p>
      </div>
    );
  }

  return (
    <div className="screen-center">
      <div className="join-invite-card">
        <div className="join-invite-brand">
          <Logo size="md" variant="full" />
        </div>

        {errorMsg || !invite ? (
          <div className="join-invite-unavailable" role="alert">
            <div className="join-invite-icon-badge" aria-hidden="true">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="15" y1="9" x2="9" y2="15" />
                <line x1="9" y1="9" x2="15" y2="15" />
              </svg>
            </div>
            <h1 className="join-invite-title">Invite link unavailable</h1>
            <p className="join-invite-desc">
              {errorMsg || 'This invite link is invalid or has been turned off.'}
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => navigate(user ? '/chat' : '/login')}
            >
              {user ? 'Go to chats' : 'Go to sign in'}
            </button>
          </div>
        ) : (
          <div className="join-invite-preview">
            <Avatar user={{ name: invite.name, avatar: invite.avatar }} size={88} />

            <h1 className="join-invite-title">{invite.name}</h1>

            <div className="join-invite-meta">
              Group · {invite.memberCount} / {invite.maxMembers} members
            </div>

            {invite.description && (
              <p className="join-invite-desc">{invite.description}</p>
            )}

            {invite.requireAdminApproval && !invite.alreadyMember && (
              <div className="join-approval-pill">
                Admin approval required to join
              </div>
            )}

            {invite.alreadyMember ? (
              <>
                <div className="join-status-note">You are already a member of this group.</div>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => navigate(`/chat?group=${encodeURIComponent(invite.groupId)}`)}
                >
                  Open group chat
                </button>
              </>
            ) : invite.pendingApproval ? (
              <>
                <div className="join-status-note pending">
                  Request sent. Waiting for a group admin to approve you.
                </div>
                <button
                  type="button"
                  className="action-btn action-secondary join-secondary-btn"
                  onClick={() => navigate('/chat')}
                >
                  Go to chats
                </button>
              </>
            ) : invite.isFull ? (
              <>
                <div className="join-status-note">
                  This group has reached its {invite.maxMembers}-member limit.
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled
                >
                  Group is full
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn-primary"
                disabled={joining}
                onClick={handleJoinClick}
              >
                {!user
                  ? 'Continue with Google to join'
                  : joining
                  ? 'Sending...'
                  : invite.requireAdminApproval
                  ? 'Request to join'
                  : 'Join group'}
              </button>
            )}

            {user && (
              <button
                type="button"
                className="action-btn action-muted join-secondary-btn"
                onClick={() => navigate('/chat')}
              >
                Back to chats
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default JoinGroupPage;
