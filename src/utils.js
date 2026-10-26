const crypto = require('crypto');
const net = require('net');
const { LIMITS } = require('./config');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // niente 0/O/1/I ambigui

// Il codice lobby è l'unica "password" di una lobby privata: va generato con
// un generatore crittografico, non con Math.random (che è prevedibile).
function generateCode(existingCodes) {
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    }
    if (!existingCodes.has(code)) return code;
  }
}

// Caratteri di controllo e "invisibili" che servono solo a ingannare: zero
// width, inversione della direzione del testo (bidi override, usata per far
// sembrare un nome un altro), BOM. Newline e tab restano consentiti.
const INVISIBLE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

// Pulisce il testo dei giocatori: normalizza, toglie caratteri invisibili e
// tag HTML, e limita la lunghezza in caratteri reali (non in unità UTF-16,
// che taglierebbero a metà un'emoji producendo testo invalido).
// Il client resta comunque responsabile di fare escape all'output.
function sanitizeText(raw, maxLen, { multiline = true } = {}) {
  if (typeof raw !== 'string') return '';
  let s = raw.normalize('NFC').replace(INVISIBLE_CHARS, '');
  s = s.replace(/<[^>]*>/g, '').replace(/[<>]/g, '');
  s = s.replace(/\r\n?/g, '\n');
  s = multiline ? s.replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  s = s.trim();
  return Array.from(s).slice(0, maxLen).join('');
}

function sanitizeNickname(raw) {
  const clean = sanitizeText(raw, LIMITS.nicknameMaxLen, { multiline: false });
  return clean || null;
}

// Chiave di confronto per i nomi: due nomi che differiscono solo per
// maiuscole/minuscole o forme Unicode equivalenti sono lo stesso nome.
function nameKey(name) {
  return String(name || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Cooldown per (socket, azione). Lo stato vive in socket.data, quindi sparisce
// da solo quando il socket si disconnette (niente Map globali che crescono).
function allowCooldown(socket, action, cooldownMs) {
  const store = socket.data.cooldowns || (socket.data.cooldowns = {});
  const now = Date.now();
  if (now - (store[action] || 0) < cooldownMs) return false;
  store[action] = now;
  return true;
}

// Limite generale sul numero di eventi per socket (token bucket): chi inonda
// il server di eventi viene prima ignorato e poi disconnesso.
function createEventGuard({ capacity = 20, refillPerSec = 5, maxDrops = 100 } = {}) {
  let tokens = capacity;
  let last = Date.now();
  let drops = 0;
  return function consume() {
    const now = Date.now();
    tokens = Math.min(capacity, tokens + ((now - last) / 1000) * refillPerSec);
    last = now;
    if (tokens >= 1) {
      tokens -= 1;
      return 'ok';
    }
    drops += 1;
    return drops > maxDrops ? 'kick' : 'drop';
  };
}

// IP del client. Dietro Tailscale Funnel il server vede solo 127.0.0.1 (il
// Funnel è un proxy locale) e l'IP vero arriva in X-Forwarded-For. L'header
// è creduto SOLO se la connessione arriva da loopback, e si usa l'ultimo
// valore (quello aggiunto dal proxy fidato): i valori a sinistra possono
// essere inventati dal client.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function clientIp(req) {
  const peer = (req.socket && req.socket.remoteAddress) || '';
  if (LOOPBACK.has(peer)) {
    const parts = String((req.headers && req.headers['x-forwarded-for']) || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && net.isIP(last)) return last;
  }
  return peer || 'unknown';
}

// Se la promise non si risolve entro `ms`, restituisce `fallback` invece di
// restare appesa (un servizio esterno lento non deve bloccare il processo).
function withTimeout(promise, ms, fallback = null) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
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
  nameKey,
  allowCooldown,
  createEventGuard,
  clientIp,
  withTimeout,
  pickRandom,
  createPausableTimer,
};
