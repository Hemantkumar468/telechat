/**
 * Single centralized text & validation copy file for the Settings screen.
 * Keeps every label, error, and confirmation message in one easy-to-edit place.
 */

export const MAX_AVATAR_MB = 5;
export const MAX_AVATAR_BYTES = MAX_AVATAR_MB * 1024 * 1024;
export const ALLOWED_AVATAR_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
export const ALLOWED_AVATAR_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];
export const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

export const SETTINGS_COPY = {
  title: 'Settings',
  closeLabel: 'Close settings',
  backLabel: 'Back',
  gearLabel: 'Settings',
  noUsernameHint: 'Add a username in Edit profile',

  avatar: {
    changeLabel: 'Change profile photo',
    previewTitle: 'New profile photo',
    saveBtn: 'Save photo',
    savingBtn: 'Uploading...',
    cancelBtn: 'Cancel',
    successToast: 'Profile photo updated.',
    invalidType: 'Please choose a JPG, PNG, or WEBP photo.',
    tooLarge: `Please pick a photo smaller than ${MAX_AVATAR_MB} MB.`,
    uploadFailed: 'Could not upload your photo. Please try again.',
  },

  rows: {
    editProfile: 'Edit profile',
    viewProfile: 'View profile',
    privacy: 'Privacy',
    blockedUsers: 'Blocked users',
    logout: 'Log out',
  },

  editProfile: {
    title: 'Edit profile',
    nameLabel: 'Name',
    namePlaceholder: 'Your display name',
    usernameLabel: 'Username',
    usernamePlaceholder: 'your_username',
    usernameHint: '3–20 characters: lowercase letters, numbers, or underscores.',
    bioLabel: 'Bio',
    bioPlaceholder: 'Write a short bio about yourself',
    saveBtn: 'Save changes',
    savingBtn: 'Saving...',
    successToast: 'Profile updated.',
    saveFailed: 'Could not save your profile. Please try again.',
    nameError: 'Name must be between 2 and 50 characters.',
    usernameInvalid:
      'Username must be 3–20 characters using lowercase letters, numbers, or underscores.',
    usernameChecking: 'Checking availability...',
    usernameAvailable: 'Username is available.',
    usernameTaken: 'That username is already taken. Try another one.',
    usernameCheckFailed: 'Could not check username right now.',
    bioError: 'Bio cannot be longer than 150 characters.',
  },

  viewProfile: {
    title: 'Profile preview',
    subtitle: 'This is how other people see you on TeleChat.',
    nameLabel: 'Name',
    usernameLabel: 'Username',
    noUsername: 'Not set',
    bioLabel: 'Bio',
    noBio: 'No bio added yet.',
  },

  privacy: {
    title: 'Privacy',
    subtitle: 'Control who can see your profile details and contact you.',
    loading: 'Loading privacy settings...',
    loadFailed: 'Could not load privacy settings. Please try again.',
    saveFailed: 'Could not update your privacy setting. Please try again.',
    savedToast: 'Privacy updated.',
    retryBtn: 'Try again',
    previewTitle: 'Always hidden preview',
    previewSubtitle: 'Live preview of what contacts and non-contacts can see.',
    contactsLabel: 'Your contacts see',
    strangersLabel: 'Non-contacts see',
    nothingHidden: 'Nothing is always hidden',
    alwaysHiddenLabel: 'Always hidden from everyone:',
    fields: [
      {
        key: 'profilePhoto',
        label: 'Profile photo',
        description: 'Who can see your profile photo',
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts' },
          { value: 'nobody', label: 'Nobody' },
        ],
      },
      {
        key: 'bio',
        label: 'Bio',
        description: 'Who can see your bio',
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts' },
          { value: 'nobody', label: 'Nobody' },
        ],
      },
      {
        key: 'email',
        label: 'Email',
        description: 'Who can see your email address',
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts' },
          { value: 'nobody', label: 'Nobody' },
        ],
      },
      {
        key: 'lastSeen',
        label: 'Last seen',
        description: "Who can see your last seen time (if hidden, you also won't see others' last seen)",
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts' },
          { value: 'nobody', label: 'Nobody' },
        ],
      },
      {
        key: 'onlineStatus',
        label: 'Online status',
        description: 'Who can see when you are online right now',
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts' },
          { value: 'nobody', label: 'Nobody' },
        ],
      },
      {
        key: 'whoCanMessageMe',
        label: 'Who can message me',
        description: 'Who can send you new chat requests',
        options: [
          { value: 'everyone', label: 'Everyone' },
          { value: 'contacts', label: 'Contacts only' },
        ],
      },
    ],
    statusPrivacy: {
      label: 'Status privacy',
      description: 'Who can see your 24-hour status updates',
      options: [
        { value: 'contacts', label: 'My contacts' },
        { value: 'selected', label: 'Only share with' },
        { value: 'exceptWho', label: 'Contacts except' },
      ],
      selectedEmptyError: 'Please choose at least one contact to share your status with.',
      savedToast: 'Status privacy updated.',
      saveContactsBtn: 'Save audience',
      savingContactsBtn: 'Saving...',
    },
  },

  blockedUsers: {
    title: 'Blocked users',
    subtitle:
      'Blocked people cannot find you in search, send requests, or message you.',
    loading: 'Loading blocked users...',
    empty: "You haven't blocked anyone",
    unblockBtn: 'Unblock',
    unblockedToast: 'User unblocked.',
    loadFailed: 'Could not load your blocked list. Please try again.',
    unblockFailed: 'Could not unblock this person. Please try again.',
    retryBtn: 'Try again',
  },

  logoutDialog: {
    title: 'Log out of TeleChat?',
    body: 'You can sign back in anytime with your Google account.',
    cancelBtn: 'Cancel',
    confirmBtn: 'Log out',
    confirmingBtn: 'Logging out...',
    failedToast: 'Could not log out cleanly. Please try again.',
  },
};
