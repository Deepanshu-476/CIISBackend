// fetchSockets() asks every server through the Redis adapter and waits for all of them to answer.
// If one server is slow or gone, it waits for the adapter's full requestsTimeout (5 s by default),
// which made /users/company-users take 4-7 s. Answers are now capped at PRESENCE_TIMEOUT_MS (falling
// back to this server's own sockets) and a company's list is reused for PRESENCE_CACHE_MS.
const PRESENCE_TIMEOUT_MS = Number(process.env.PRESENCE_TIMEOUT_MS || 1500);
const PRESENCE_CACHE_MS = Number(process.env.PRESENCE_CACHE_MS || 5000);
const companyPresenceCache = new Map(); // companyId -> { at, users }
const companyPresencePending = new Map(); // companyId -> Promise<string[]>

const toUserIds = sockets => [...new Set(sockets.map(s => s.data?.userId || s.userId).filter(Boolean).map(String))];

const fetchSocketsCapped = async (io, room) => {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), PRESENCE_TIMEOUT_MS); });
  try {
    const all = await Promise.race([io.in(room).fetchSockets().catch(() => null), timeout]);
    if (all) return all;
  } finally {
    clearTimeout(timer);
  }
  // Slow or failed cross-server answer: use this server's sockets rather than block the request.
  return io.local ? io.local.in(room).fetchSockets().catch(() => []) : [];
};

const getCompanyOnlineUsers = async (io, companyId) => {
  if (!companyId) return [];
  const key = String(companyId);
  const cached = companyPresenceCache.get(key);
  if (cached && Date.now() - cached.at < PRESENCE_CACHE_MS) return cached.users;
  if (companyPresencePending.has(key)) return companyPresencePending.get(key);
  const pending = fetchSocketsCapped(io, `company:${key}`)
    .then(sockets => {
      const users = toUserIds(sockets);
      companyPresenceCache.set(key, { at: Date.now(), users });
      return users;
    })
    .finally(() => companyPresencePending.delete(key));
  companyPresencePending.set(key, pending);
  return pending;
};

// Called on connect/disconnect so the next lookup sees the change instead of a cached list.
const invalidateCompanyPresence = companyId => {
  if (companyId) companyPresenceCache.delete(String(companyId));
};

const isUserOnline = async (io, userId) => {
  if (!userId) return false;
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), PRESENCE_TIMEOUT_MS); });
  try {
    const sockets = await Promise.race([io.in(`user:${userId}`).fetchSockets().catch(() => null), timeout]);
    // No complete answer in time: do not mark the user offline on a guess.
    if (!sockets) return true;
    return sockets.length > 0;
  } finally {
    clearTimeout(timer);
  }
};

const sendOnlineUsers = async (io, companyId) => {
  invalidateCompanyPresence(companyId);
  const users = await getCompanyOnlineUsers(io, companyId);
  io.to(`company:${companyId}`).emit('chat:online-users', users);
  return users;
};

// Every connect/disconnect used to send the full online list to the whole company at once
// (mobile reconnects made that a storm). Calls within 2s of each other share one broadcast.
const BROADCAST_DEBOUNCE_MS = 2000;
const pendingBroadcasts = new Map();

const broadcastOnlineUsers = (io, companyId) => {
  const key = String(companyId);
  if (pendingBroadcasts.has(key)) return pendingBroadcasts.get(key);
  const pending = new Promise(resolve => setTimeout(resolve, BROADCAST_DEBOUNCE_MS))
    .then(() => {
      pendingBroadcasts.delete(key);
      return sendOnlineUsers(io, companyId);
    })
    .catch(error => {
      pendingBroadcasts.delete(key);
      throw error;
    });
  pendingBroadcasts.set(key, pending);
  return pending;
};

module.exports = { getCompanyOnlineUsers, isUserOnline, broadcastOnlineUsers, invalidateCompanyPresence };
