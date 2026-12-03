import React from 'react';
import AudioMessagePlayer from './AudioMessagePlayer';
import CallLogBubble from './CallLogBubble';
import { FRIENDLY_MESSAGES } from '../utils/errorMessages';
import {
  downloadMediaFile,
  formatFileSize,
  getDocExtensionBadge,
} from '../utils/media';

export const getMessageSnippet = (msg) => {
  if (!msg) return '';
  if (msg.deletedForEveryone) return 'This message was deleted';
  if (msg.text) return msg.text;
  if (msg.type === 'image') return 'Photo';
  if (msg.type === 'video') return 'Video';
  if (msg.type === 'audio') return 'Voice message';
  if (msg.type === 'document') return msg.fileName || msg.file?.name || 'Document';
  return 'Message';
};

export const formatMessageTime = (isoDate) => {
  if (!isoDate) return '';
  return new Date(isoDate).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
};

export const formatDateDivider = (isoDate) => {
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

export const resolveSenderDisplayName = (msg, viewerId, isGroup, selectedUserName) => {
  if (!msg) return '';
  const sid = typeof msg.sender === 'object' ? msg.sender?._id : msg.sender;
  if (sid === viewerId) return 'You';
  if (typeof msg.sender === 'object' && msg.sender?.name) return msg.sender.name;
  if (!isGroup && selectedUserName) return selectedUserName;
  return 'Member';
};

const renderTextWithMentions = (msg, viewerId, viewerName, viewerUsername) => {
  const rawText = msg.text || '';
  if (!rawText) return null;

  const mentionHandleSet = new Set();
  const myHandle = viewerUsername ? `@${viewerUsername.toLowerCase()}` : '';
  const myFirstToken = viewerName
    ? `@${viewerName.split(/\s+/)[0].toLowerCase()}`
    : '';
  let mentionsMe = false;

  (msg.mentions || []).forEach((m) => {
    if (m?._id === viewerId) mentionsMe = true;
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

const MessageRow = React.memo(({
  msg,
  showDivider,
  isMine,
  isGroup,
  viewerId,
  viewerName,
  viewerUsername,
  selectedUserName,
  chatAllowed,
  callBackDisabled,
  isHighlighted,
  selectionMode,
  isSelected,
  isPinned,
  isMediaFailed,
  isStatusThumbFailed,
  registerNodeRef,
  onToggleSelect,
  onOpenMenu,
  onStartLongPress,
  onCancelLongPress,
  onOpenProfile,
  onJumpToMessage,
  onCallBack,
  onOpenImageLightbox,
  onRefreshExpiredFile,
  onUrlRefreshed,
  onMediaUnavailable,
  onStatusThumbError,
}) => {
  const mentionsMe = Boolean((msg.mentions || []).some((m) => m?._id === viewerId));
  const msgType = msg.type || 'text';
  const isMediaType = ['image', 'video', 'audio', 'document'].includes(msgType);
  const isUnavailable =
    isMediaType &&
    (Boolean(msg.file?.unavailable) || Boolean(isMediaFailed) || !msg.file?.url);

  const renderBody = () => {
    if (msg.deletedForEveryone) {
      return (
        <div className="msg-text msg-deleted-text">
          This message was deleted
        </div>
      );
    }

    return (
      <>
        {msg.forwarded && <div className="msg-forwarded-tag">Forwarded</div>}

        {msg.replyTo?._id && (
          <button
            type="button"
            className="msg-reply-quote"
            onClick={() => onJumpToMessage(msg.replyTo._id)}
          >
            <div className="msg-reply-author">
              {resolveSenderDisplayName(msg.replyTo, viewerId, isGroup, selectedUserName)}
            </div>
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
                {msg.statusReply.owner === viewerId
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
              !isStatusThumbFailed ? (
              <img
                src={msg.statusReply.mediaUrl}
                alt="Status thumbnail"
                className="msg-status-reply-thumb"
                loading="lazy"
                decoding="async"
                onError={() => onStatusThumbError(msg._id)}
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
            onClick={() => onOpenImageLightbox(msg)}
            aria-label={`Preview ${msg.file.name || 'image'}`}
          >
            <img
              src={msg.file.url}
              alt={msg.file.name || 'Shared photo'}
              className="msg-image"
              loading="lazy"
              decoding="async"
              onError={() => onRefreshExpiredFile(msg._id)}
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
            onError={() => onRefreshExpiredFile(msg._id)}
          />
        )}

        {!isUnavailable && msgType === 'audio' && (
          <AudioMessagePlayer
            src={msg.file.url}
            duration={msg.file?.duration || msg.duration || 0}
            isMine={isMine}
            messageId={msg._id}
            unavailable={isUnavailable}
            onRefreshUrl={onRefreshExpiredFile}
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
                  onUrlRefreshed,
                  onUnavailable,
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

        {msg.text && (
          <div className="msg-text">
            {renderTextWithMentions(msg, viewerId, viewerName, viewerUsername)}
          </div>
        )}
      </>
    );
  };

  return (
    <React.Fragment>
      {showDivider && (
        <div className="date-divider">{formatDateDivider(msg.createdAt)}</div>
      )}

      {msgType === 'system' ? (
        msg.callMeta ? (
          <CallLogBubble
            message={msg}
            viewerId={viewerId}
            canCallBack={chatAllowed}
            callBackDisabled={callBackDisabled}
            onCallBack={onCallBack}
          />
        ) : (
          <div className="date-divider">{msg.text}</div>
        )
      ) : (
        <div
          ref={(el) => registerNodeRef(msg._id, el)}
          className={`message-row ${isMine ? 'mine' : 'theirs'} ${
            isHighlighted ? 'msg-highlighted' : ''
          } ${selectionMode && isSelected ? 'msg-selected' : ''}`}
          onClick={selectionMode ? () => onToggleSelect(msg._id) : undefined}
        >
          {selectionMode && (
            <input
              type="checkbox"
              className="msg-select-checkbox"
              checked={isSelected}
              onChange={() => onToggleSelect(msg._id)}
              onClick={(e) => e.stopPropagation()}
              aria-label="Select message"
            />
          )}
          <div
            className={`message-bubble ${
              mentionsMe && !msg.deletedForEveryone ? 'mentions-me' : ''
            }`}
            onTouchStart={() => onStartLongPress(msg)}
            onTouchMove={onCancelLongPress}
            onTouchEnd={onCancelLongPress}
            onTouchCancel={onCancelLongPress}
          >
            {!selectionMode && (
              <button
                type="button"
                className="msg-menu-trigger"
                aria-label="Message options"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenMenu(msg);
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
                  onClick={() => onOpenProfile(msg.sender._id)}
                >
                  {msg.sender.name}
                </button>
              ) : (
                <div className="msg-group-sender">{msg.sender.name}</div>
              )
            )}
            {renderBody()}
            <div className="message-meta">
              {isGroup && isPinned && !msg.deletedForEveryone && (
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
});

MessageRow.displayName = 'MessageRow';

export default MessageRow;
