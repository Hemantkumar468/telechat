const crypto = require('crypto');
const User = require('../models/User');

const getVapidConfig = () => {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject =
    String(process.env.VAPID_SUBJECT || '').trim() || 'mailto:support@telechat.app';

  return {
    publicKey,
    privateKey,
    subject,
    isConfigured: Boolean(publicKey && privateKey),
  };
};

const isWebPushConfigured = () => getVapidConfig().isConfigured;

const toBase64Url = (buf) =>
  Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

const fromBase64Url = (str) => {
  const normalized = String(str || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
};

let cachedVapidKeyPair = null;

/**
 * Parses uncompressed P-256 VAPID keys into a Node KeyObject for ES256 JWT signing.
 */
const getVapidPrivateKeyObject = () => {
  const { publicKey, privateKey } = getVapidConfig();
  if (!publicKey || !privateKey) return null;

  if (
    cachedVapidKeyPair &&
    cachedVapidKeyPair.pub === publicKey &&
    cachedVapidKeyPair.priv === privateKey
  ) {
    return cachedVapidKeyPair.keyObj;
  }

  const pubBytes = fromBase64Url(publicKey);
  const privBytes = fromBase64Url(privateKey);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04 || privBytes.length !== 32) {
    throw new Error('Invalid VAPID P-256 key format');
  }

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: toBase64Url(pubBytes.subarray(1, 33)),
    y: toBase64Url(pubBytes.subarray(33, 65)),
    d: toBase64Url(privBytes),
  };

  const keyObj = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  cachedVapidKeyPair = { pub: publicKey, priv: privateKey, keyObj };
  return keyObj;
};

/**
 * Logs Web Push availability at startup without ever printing VAPID private keys.
 */
const logPushStartupStatus = () => {
  const config = getVapidConfig();
  if (!config.isConfigured) {
    console.warn(
      'Web Push disabled — set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to notify closed tabs of incoming calls.'
    );
    return;
  }

  try {
    getVapidPrivateKeyObject();
    console.log('Web Push enabled for background incoming call notifications');
  } catch (err) {
    console.warn(`Web Push disabled — ${err.message}`);
  }
};

/**
 * Signs an RFC 8292 VAPID JWT for a push service origin.
 */
const createVapidAuthorizationHeader = (endpoint) => {
  const { publicKey, subject } = getVapidConfig();
  const keyObj = getVapidPrivateKeyObject();
  if (!keyObj) return null;

  const audience = new URL(endpoint).origin;
  const expiration = Math.floor(Date.now() / 1000) + 12 * 3600;

  const headerSegment = toBase64Url(
    Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  );
  const payloadSegment = toBase64Url(
    Buffer.from(JSON.stringify({ aud: audience, exp: expiration, sub: subject }))
  );

  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363',
  });

  const jwt = `${signingInput}.${toBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${publicKey}`;
};

/**
 * Encrypts a push payload using RFC 8291 (aes128gcm) without external npm dependencies.
 */
const encryptPushPayload = (subscription, payloadObject) => {
  const uaPublic = fromBase64Url(subscription?.keys?.p256dh);
  const authSecret = fromBase64Url(subscription?.keys?.auth);

  if (uaPublic.length !== 65 || authSecret.length < 16) {
    throw new Error('Invalid push subscription key lengths');
  }

  const plaintext = Buffer.from(JSON.stringify(payloadObject), 'utf8');
  const salt = crypto.randomBytes(16);

  const asEcdh = crypto.createECDH('prime256v1');
  const asPublic = asEcdh.generateKeys();
  const sharedSecret = asEcdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32)
  );

  const cek = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'),
      16
    )
  );
  const nonce = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.from('Content-Encoding: nonce\0', 'utf8'),
      12
    )
  );

  const paddedRecord = Buffer.concat([plaintext, Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(paddedRecord), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
};

const sendPushToSubscription = async (subscription, payloadObject, { ttl = 30 } = {}) => {
  const endpoint = String(subscription?.endpoint || '').trim();
  if (!endpoint.startsWith('https://')) {
    return { ok: false, status: 400, stale: true };
  }

  const body = encryptPushPayload(subscription, payloadObject);
  const authorization = createVapidAuthorizationHeader(endpoint);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: String(ttl),
      Urgency: 'high',
    },
    body,
  });

  if (response.status === 404 || response.status === 410) {
    return { ok: false, status: response.status, stale: true };
  }

  return { ok: response.ok, status: response.status, stale: false };
};

/**
 * Shared helper that delivers a Web Push payload to all PushSubscriptions of targetUserId
 * and removes any expired 404/410 endpoints automatically.
 */
const deliverPushToUser = async (targetUserId, payload, { ttl = 120 } = {}) => {
  if (!isWebPushConfigured() || !targetUserId) return;

  try {
    const userDoc = await User.findById(targetUserId)
      .select('+pushSubscriptions')
      .lean();
    const subscriptions = Array.isArray(userDoc?.pushSubscriptions)
      ? userDoc.pushSubscriptions
      : [];
    if (subscriptions.length === 0) return;

    const results = await Promise.allSettled(
      subscriptions.map((sub) => sendPushToSubscription(sub, payload, { ttl }))
    );

    const staleEndpoints = [];
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled' && res.value?.stale && subscriptions[idx]?.endpoint) {
        staleEndpoints.push(subscriptions[idx].endpoint);
      }
    });

    if (staleEndpoints.length > 0) {
      await User.updateOne(
        { _id: targetUserId },
        {
          $pull: {
            pushSubscriptions: { endpoint: { $in: staleEndpoints } },
          },
        }
      );
    }
  } catch (err) {
    console.error('Web Push delivery error:', err.message);
  }
};

/**
 * Sends a Web Push incoming/missed call notification to a user's registered devices.
 */
const sendIncomingCallPushNotification = async ({
  calleeId,
  callerId,
  callerName,
  groupId = '',
  groupName = '',
  callType,
  callId,
  missed = false,
}) => {
  if (!isWebPushConfigured() || !calleeId) return;

  const typeLabel = callType === 'video' ? 'video call' : 'voice call';
  const senderLabel = callerName || 'TeleChat user';
  const isGroup = Boolean(groupName);
  const title = missed
    ? isGroup
      ? `Missed group ${typeLabel} in ${groupName}`
      : `Missed ${typeLabel} from ${senderLabel}`
    : isGroup
    ? `Incoming group ${typeLabel} from ${senderLabel}`
    : `Incoming call from ${senderLabel}`;
  const body = missed
    ? 'Tap to view call history on TeleChat.'
    : isGroup
    ? `In "${groupName}" — tap to open TeleChat and join.`
    : `Incoming ${typeLabel} — tap to open TeleChat and answer.`;

  const payload = {
    type: missed ? 'missed_call' : 'incoming_call',
    title,
    body,
    callId: String(callId),
    callerId: String(callerId),
    callerName: callerName || 'TeleChat user',
    groupId: groupId ? String(groupId) : '',
    callType: callType === 'video' ? 'video' : 'audio',
    tag: `telechat-call-${callId}`,
    url: isGroup
      ? `/chat?tab=calls`
      : `/chat?tab=calls&callFrom=${encodeURIComponent(String(callerId))}`,
  };

  await deliverPushToUser(calleeId, payload, { ttl: missed ? 300 : 30 });
};

/**
 * Optional Web Push for connection requests & acceptances when the recipient tab is closed.
 * Never used for chat messages.
 */
const sendConnectionWebPushNotification = async ({
  recipientId,
  actorId,
  actorName,
  type,
  refId,
}) => {
  if (!isWebPushConfigured() || !recipientId) return;
  const senderLabel = actorName || 'Someone';
  const isAccepted = type === 'request_accepted';
  const payload = {
    type: isAccepted ? 'request_accepted' : 'request',
    title: isAccepted ? 'Request accepted' : 'New connection request',
    body: isAccepted
      ? `${senderLabel} accepted your request`
      : `${senderLabel} sent you a request`,
    actorId: String(actorId || ''),
    refId: String(refId || ''),
    tag: `telechat-req-${refId || actorId}`,
    url: isAccepted ? '/chat?tab=chats' : '/chat?tab=requests',
  };

  await deliverPushToUser(recipientId, payload, { ttl: 600 });
};

module.exports = {
  getVapidConfig,
  isWebPushConfigured,
  logPushStartupStatus,
  encryptPushPayload,
  createVapidAuthorizationHeader,
  sendIncomingCallPushNotification,
  sendConnectionWebPushNotification,
};
