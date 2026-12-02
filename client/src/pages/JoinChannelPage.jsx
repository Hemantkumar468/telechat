import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../utils/api';
import { getFriendlyErrorMessage } from '../utils/errorMessages';
import { channelAsAvatarUser } from '../utils/channelUtils';
import Avatar from '../components/Avatar';
import Logo from '../components/Logo';

const JoinChannelPage = () => {
  const { token } = useParams();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { showToast } = useToast();

  const [invite, setInvite] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [joining, setJoining] = useState(false);

  const loadPreview = useCallback(async () => {
    if (!user) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const data = await apiFetch(
        `/api/channels/invite/${encodeURIComponent(token || '')}`,
        { skipAuthRedirect: true }
      );
      setInvite(data?.invite || null);
    } catch (err) {
      setInvite(null);
      setErrorMsg(
        getFriendlyErrorMessage(
          err,
          'This channel invite link is invalid or unavailable.'
        )
      );
    } finally {
      setLoading(false);
    }
  }, [token, user]);

  useEffect(() => {
    if (!authLoading) {
      loadPreview();
    }
  }, [authLoading, loadPreview]);

  const handleJoin = async () => {
    if (!user) {
      navigate(`/login?next=${encodeURIComponent(`/channel/join/${token || ''}`)}`);
      return;
    }
    if (!invite || joining) return;

    if (invite.isFollowing) {
      navigate(`/chat?channel=${encodeURIComponent(invite._id)}`, { replace: true });
      return;
    }

    setJoining(true);
    try {
      const data = await apiFetch(
        `/api/channels/invite/${encodeURIComponent(token || '')}/join`,
        { method: 'POST' }
      );
      const targetId = data?.channel?._id || invite._id;
      showToast('Following channel!', { type: 'success' });
      navigate(`/chat?channel=${encodeURIComponent(targetId)}`, { replace: true });
    } catch (err) {
      showToast(
        getFriendlyErrorMessage(err, 'Could not follow this channel right now.'),
        { type: 'error' }
      );
    } finally {
      setJoining(false);
    }
  };

  if (loading || authLoading) {
    return (
      <div className="screen-center loading-screen">
        <Logo size="lg" variant="full" layout="stacked" className="loading-screen-logo" />
        <div className="spinner" aria-hidden="true" />
        <p className="loading-screen-text">Loading channel invite...</p>
      </div>
    );
  }

  return (
    <div className="screen-center">
      <div className="join-invite-card">
        <div className="join-invite-brand">
          <Logo size="md" variant="full" />
        </div>

        {!user ? (
          <div className="join-invite-preview">
            <h1 className="join-invite-title">Channel invite</h1>
            <p className="join-invite-desc">
              Sign in with Google to preview and follow this channel.
            </p>
            <button type="button" className="btn-primary" onClick={handleJoin}>
              Sign in to view channel
            </button>
          </div>
        ) : errorMsg || !invite ? (
          <div className="join-invite-unavailable" role="alert">
            <h1 className="join-invite-title">Channel link unavailable</h1>
            <p className="join-invite-desc">
              {errorMsg || 'This invite link is invalid or has expired.'}
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => navigate('/chat')}
            >
              Go to chats
            </button>
          </div>
        ) : (
          <div className="join-invite-preview">
            <Avatar user={channelAsAvatarUser(invite)} size={72} />
            <h1 className="join-invite-title">{invite.name}</h1>
            {invite.description && (
              <p className="join-invite-desc">{invite.description}</p>
            )}
            <div className="join-invite-meta">
              {invite.visibility === 'private' ? 'Private channel' : 'Public channel'} &middot;{' '}
              {invite.followersCount || 0}{' '}
              {(invite.followersCount || 0) === 1 ? 'follower' : 'followers'}
            </div>

            <div className="join-invite-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={joining}
                onClick={handleJoin}
              >
                {joining
                  ? 'Following...'
                  : invite.isFollowing
                  ? 'Open channel'
                  : 'Follow channel'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => navigate('/chat')}
              >
                Back to chats
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default JoinChannelPage;
