/**
 * Shared in-memory busy-state registry coordinating 1-to-1 calls and group calls
 * so a user cannot simultaneously participate in two active calls.
 */
const oneToOneCallByUser = new Map(); // userId -> callId
const pendingOneToOneUsers = new Set(); // userIds with in-flight call:start setup
const groupCallByUser = new Map(); // userId -> groupCallId

const setOneToOneBusy = (userId, callId) => {
  if (!userId || !callId) return;
  oneToOneCallByUser.set(String(userId), String(callId));
};

const clearOneToOneBusy = (userId, callId = null) => {
  if (!userId) return;
  const key = String(userId);
  if (!callId || oneToOneCallByUser.get(key) === String(callId)) {
    oneToOneCallByUser.delete(key);
  }
};

const setOneToOnePending = (userId) => {
  if (!userId) return;
  pendingOneToOneUsers.add(String(userId));
};

const clearOneToOnePending = (userId) => {
  if (!userId) return;
  pendingOneToOneUsers.delete(String(userId));
};

const setGroupCallBusy = (userId, groupCallId) => {
  if (!userId || !groupCallId) return;
  groupCallByUser.set(String(userId), String(groupCallId));
};

const clearGroupCallBusy = (userId, groupCallId = null) => {
  if (!userId) return;
  const key = String(userId);
  if (!groupCallId || groupCallByUser.get(key) === String(groupCallId)) {
    groupCallByUser.delete(key);
  }
};

const getActiveGroupCallIdForUser = (userId) => {
  if (!userId) return null;
  return groupCallByUser.get(String(userId)) || null;
};

const isUserBusyInOneToOneCall = (userId) => {
  if (!userId) return false;
  const key = String(userId);
  return oneToOneCallByUser.has(key) || pendingOneToOneUsers.has(key);
};

const isUserBusyInAnyCall = (userId) => {
  if (!userId) return false;
  const key = String(userId);
  return (
    oneToOneCallByUser.has(key) ||
    pendingOneToOneUsers.has(key) ||
    groupCallByUser.has(key)
  );
};

module.exports = {
  setOneToOneBusy,
  clearOneToOneBusy,
  setOneToOnePending,
  clearOneToOnePending,
  setGroupCallBusy,
  clearGroupCallBusy,
  getActiveGroupCallIdForUser,
  isUserBusyInOneToOneCall,
  isUserBusyInAnyCall,
};
