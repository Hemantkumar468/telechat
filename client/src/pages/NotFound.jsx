import React from 'react';
import { useNavigate } from 'react-router-dom';
import FullPageError from '../components/FullPageError';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';

const NotFound = () => {
  const navigate = useNavigate();

  return (
    <FullPageError
      title={FRIENDLY_MESSAGES.PAGE_NOT_FOUND_TITLE}
      message={FRIENDLY_MESSAGES.PAGE_NOT_FOUND_BODY}
      actionLabel="Back to Chats"
      onAction={() => navigate('/chat', { replace: true })}
    />
  );
};

export default NotFound;
