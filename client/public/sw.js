/* TeleChat Service Worker — Phase 6 Web Push for closed-tab incoming calls */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = {
      title: 'TeleChat',
      body: event.data.text() || 'Incoming call on TeleChat',
    };
  }

  const isIncomingCall = payload.type === 'incoming_call';
  const title = payload.title || 'TeleChat';
  const options = {
    body: payload.body || 'Tap to open TeleChat',
    icon: '/icon-192.png',
    badge: '/favicon-32.png',
    tag: payload.tag || 'telechat-call',
    renotify: true,
    requireInteraction: isIncomingCall,
    vibrate: isIncomingCall ? [300, 150, 300, 150, 300] : [180],
    data: {
      url: payload.url || '/chat?tab=calls',
      callId: payload.callId || '',
      callerId: payload.callerId || '',
      callType: payload.callType || 'audio',
      type: payload.type || 'incoming_call',
    },
    actions: isIncomingCall
      ? [
          { action: 'open', title: 'Open TeleChat' },
          { action: 'dismiss', title: 'Dismiss' },
        ]
      : [],
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'dismiss') {
    return;
  }

  const targetPath = event.notification.data?.url || '/chat?tab=calls';
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if (client.url.startsWith(self.location.origin)) {
            if ('focus' in client) {
              client.focus();
            }
            if ('navigate' in client && client.url !== targetUrl) {
              client.navigate(targetUrl).catch(() => {});
            }
            return;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});
