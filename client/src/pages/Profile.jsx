import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { getProfileShareUrl, shareOrCopyLink } from '../utils/shareLink';
import Avatar from '../components/Avatar';

const Profile = () => {
  const { user, logout } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  const handleShareProfile = () => {
    if (!user?._id) return;
    shareOrCopyLink({
      url: getProfileShareUrl(user._id),
      title: user.name ? `${user.name} on TeleChat` : 'My TeleChat Profile',
      text: 'Connect with me on TeleChat:',
      onToast: showToast,
      copiedMessage: 'Link copied.',
    });
  };

  return (
    <div className="screen-center">
      <div className="auth-card">
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '1rem' }}>
          <Avatar user={user} size={88} />
        </div>

        <h1 className="auth-title">{user?.name}</h1>
        <p className="auth-subtitle" style={{ marginBottom: '0.5rem' }}>
          Google Account Profile
        </p>

        <div className="profile-meta">
          <div className="profile-row">
            <span className="profile-label">Name</span>
            <span className="profile-value">{user?.name}</span>
          </div>
          <div className="profile-row">
            <span className="profile-label">Email</span>
            <span className="profile-value">{user?.email}</span>
          </div>
          <div className="profile-row">
            <span className="profile-label">Joined</span>
            <span className="profile-value">
              {user?.createdAt ? new Date(user.createdAt).toLocaleDateString() : '—'}
            </span>
          </div>
        </div>

        <div className="profile-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={() => navigate('/chat')}
          >
            Back to Chats
          </button>
          {user?._id && (
            <button
              type="button"
              className="btn-secondary"
              onClick={handleShareProfile}
            >
              Share profile
            </button>
          )}
          <button
            type="button"
            className="btn-secondary"
            onClick={() => navigate('/blocked')}
          >
            Blocked Users
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={handleLogout}
          >
            Logout
          </button>
        </div>
      </div>
    </div>
  );
};

export default Profile;
