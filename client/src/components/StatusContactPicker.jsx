import React, { useMemo, useState } from 'react';
import Avatar from './Avatar';

/**
 * Reusable searchable checkbox checklist over the user's accepted contacts,
 * shared by Status Privacy settings and Status Create privacy overrides.
 */
const StatusContactPicker = ({
  contacts = [],
  selectedIds = [],
  onChange,
  emptyText = 'No accepted contacts yet.',
  helperText = '',
  ariaLabel = 'Choose contacts',
}) => {
  const [query, setQuery] = useState('');

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const filteredContacts = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.username || '').toLowerCase().includes(q)
    );
  }, [contacts, query]);

  const toggleContact = (uid) => {
    if (typeof onChange !== 'function') return;
    if (selectedSet.has(uid)) {
      onChange(selectedIds.filter((id) => id !== uid));
    } else {
      onChange([...selectedIds, uid]);
    }
  };

  return (
    <div className="status-contact-picker" role="region" aria-label={ariaLabel}>
      {helperText && <p className="status-picker-help">{helperText}</p>}

      {contacts.length > 0 && (
        <div className="status-picker-search-wrap">
          <input
            type="text"
            className="status-picker-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search contacts..."
            aria-label="Search contacts for status privacy"
          />
          {query && (
            <button
              type="button"
              className="status-picker-clear"
              onClick={() => setQuery('')}
              aria-label="Clear contact filter"
            >
              &times;
            </button>
          )}
        </div>
      )}

      {contacts.length === 0 ? (
        <div className="status-picker-empty">{emptyText}</div>
      ) : filteredContacts.length === 0 ? (
        <div className="status-picker-empty">
          No contacts match &ldquo;{query.trim()}&rdquo;.
        </div>
      ) : (
        <div className="status-picker-list" role="group" aria-label="Accepted contacts list">
          {filteredContacts.map((contact) => {
            const checked = selectedSet.has(contact._id);
            return (
              <label key={contact._id} className="status-picker-row">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleContact(contact._id)}
                  className="status-picker-checkbox"
                />
                <Avatar user={contact} size={34} />
                <div className="status-picker-user">
                  <span className="status-picker-name">{contact.name}</span>
                  {contact.username && (
                    <span className="status-picker-handle">@{contact.username}</span>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default StatusContactPicker;
