const { LIMITS } = require('./config');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // niente 0/O/1/I ambigui

function generateCode(existingCodes) {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
  } while (existingCodes.has(code));
  return code;
}

// Rimuove tag HTML basilari e limita la lunghezza, per evitare injection
// nel DOM lato client (che fa comunque escapeHtml, ma difesa in profondità)
// e per evitare payload abnormi.
function sanitizeText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replace(/<[^>]*>/g, '').trim();
  return stripped.slice(0, maxLen);
}

function sanitizeNickname(raw) {
  const clean = sanitizeText(raw, LIMITS.nicknameMaxLen);
  return clean || null;
}

// Rate limiter minimale in-memory: una entry per (socketId, azione).
function createRateLimiter(cooldownMs) {
  const lastAction = new Map();
  return function allow(socketId, action) {
    const key = socketId + ':' + action;
    const now = Date.now();
    const last = lastAction.get(key) || 0;
    if (now - last < cooldownMs) return false;
    lastAction.set(key, now);
    return true;
  };
}

function pickRandom(array) {
  return array[Math.floor(Math.random() * array.length)];
}

// Timer "pausabile": si comporta come setTimeout ma l'host può congelarlo
// (pause) e farlo ripartire dal punto esatto in cui era rimasto (resume).
// Usato per il countdown di pre-lobby e per i timer di accusa/difesa/voto.
function createPausableTimer(durationMs, onExpire) {
  let remaining = durationMs;
  let startedAt = Date.now();
  let handle = setTimeout(onExpire, durationMs);
  let paused = false;

  return {
    pause() {
      if (paused) return;
      clearTimeout(handle);
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
      paused = true;
    },
    resume() {
      if (!paused) return;
      paused = false;
      startedAt = Date.now();
      handle = setTimeout(onExpire, remaining);
    },
    cancel() {
      clearTimeout(handle);
    },
    isPaused() {
      return paused;
    },
    remainingMs() {
      return paused ? remaining : Math.max(0, remaining - (Date.now() - startedAt));
    },
    endsAt() {
      return paused ? null : Date.now() + this.remainingMs();
    },
  };
}

module.exports = {
  generateCode,
  sanitizeText,
  sanitizeNickname,
  createRateLimiter,
  pickRandom,
  createPausableTimer,
};
