// Configurazione del backend "The Judgement".
// EVENTS e TIMERS devono restare identici a quelli in
// the-judgement-client/js/config.js: se cambi un nome evento o un timer,
// cambialo in entrambi i posti.

require('dotenv').config();

// Legge un intero dall'ambiente, lo limita a [min, max] e usa il default se
// il valore manca o non è un numero (evita NaN che rompono limiti e timer).
function envInt(name, def, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = parseInt(process.env[name], 10);
  if (Number.isNaN(n)) return def;
  return Math.max(min, Math.min(max, n));
}

const EVENTS = {
  // client -> server
  LOBBY_CREATE: 'lobby:create',
  LOBBY_JOIN: 'lobby:join',
  LOBBY_LIST_PUBLIC: 'lobby:list_public',
  LOBBY_SETTINGS_UPDATE: 'lobby:settings_update',
  LOBBY_START_NOW: 'lobby:start_now',
  LOBBY_PAUSE_TOGGLE: 'lobby:pause_toggle',
  ACCUSA_SUBMIT: 'accusa:submit',
  DIFESA_SUBMIT: 'difesa:submit',
  VOTO_CAST: 'voto:cast',
  IMPREVISTO_GIORNALISTA_SUBMIT: 'imprevisto:giornalista_submit',
  REMATCH_CAST: 'rematch:cast',

  // server -> client
  LOBBY_JOINED: 'lobby:joined',
  LOBBY_PLAYERS: 'lobby:players',
  LOBBY_LIST_RESULT: 'lobby:list_result',
  LOBBY_SETTINGS: 'lobby:settings',
  LOBBY_COUNTDOWN_START: 'lobby:countdown_start',
  LOBBY_COUNTDOWN_CANCEL: 'lobby:countdown_cancel',
  LOBBY_PAUSE_STATE: 'lobby:pause_state',
  MATCH_STARTED: 'match:started',
  ROUND_YOUR_TURN: 'round:your_turn',
  ROUND_WAITING: 'round:waiting',
  TRIAL_STARTED: 'trial:started',
  TRIAL_DEFENSE_SUBMITTED: 'trial:defense_submitted',
  TRIAL_IMPREVISTO_PENDING: 'trial:imprevisto_pending',
  TRIAL_IMPREVISTO_FOTO_PRELOAD: 'trial:imprevisto_foto_preload',
  TRIAL_IMPREVISTO_REVEAL: 'trial:imprevisto_reveal',
  TRIAL_IMPREVISTO_GIORNALISTA_TURN: 'trial:imprevisto_giornalista_turn',
  TRIAL_VOTING_PHASE: 'trial:voting_phase',
  TRIAL_AI_JUDGING: 'trial:ai_judging',
  TRIAL_VERDICT: 'trial:verdict',
  MATCH_ENDED: 'match:ended',
  REMATCH_PHASE: 'match:rematch_phase',
  LOBBY_RETURN: 'lobby:return',
  // Foto-prova generata da UN solo client (quello con il ping più basso):
  TIME_SYNC: 'time:sync', // client -> server con ack: allinea gli orologi
  NET_PING: 'net:ping', // server -> client con ack, per misurare il ping
  TRIAL_FOTO_PREPARE: 'trial:foto_prepare', // server -> client scelto a inizio round: scaldati
  TRIAL_FOTO_GENERATE: 'trial:foto_generate', // server -> client scelto
  TRIAL_FOTO_RESULT: 'trial:foto_result', // client scelto -> server
  ERROR: 'error',
};

// Valori di default e limiti (min/max) per le impostazioni configurabili
// dall'host di ogni lobby. Ogni timer di gioco è espresso in secondi.
const TIMER_SETTINGS = {
  countdownSeconds: { def: 20, min: 5, max: 120 },     // attesa in pre-lobby prima dell'avvio automatico
  accusaTurnoSeconds: { def: 60, min: 15, max: 180 },  // tempo per scrivere l'accusa
  difesaSeconds: { def: 90, min: 20, max: 240 },       // tempo per scrivere la difesa
  votoSeconds: { def: 30, min: 10, max: 120 },         // tempo per votare
  verdictSeconds: { def: 8, min: 3, max: 10 },         // quanto resta visibile il verdetto prima del round successivo
  matchEndSeconds: { def: 10, min: 5, max: 20 },       // quanto resta visibile la classifica prima della prossima partita
  rivinctaSeconds: { def: 15, min: 5, max: 60 },       // tempo per votare la rivincita a fine partita
};

const TIMERS = {
  imprevistoChance: 0.35, // probabilità che scatti un imprevisto dopo la difesa
  imprevistoGiornalistaSeconds: 45, // tempo per il "giornalista" di riempire gli spazi vuoti
  // piccoli ritardi "cinematografici" per far respirare la UI
  postDifesaDelayMs: 100,
  postImprevistoDelayMs: 500, // il reveal resta a schermo anche durante il voto
  aiJudgingDelayMs: 0,        // l'attesa di Groq basta e avanza
  nextRoundDelayMs: 800,
};

const LIMITS = {
  nicknameMaxLen: 24,
  accusaMaxLen: 800,
  difesaMaxLen: 1500,
  maxPlayersPerLobby: envInt('MAX_PLAYERS_PER_LOBBY', 12, { min: 2, max: 50 }),
  // soglia di default per l'avvio automatico (l'host può cambiarla in lobby)
  minPlayersDefault: envInt('MIN_PLAYERS_FOR_TRIAL', 3, { min: 2, max: 50 }),
  minPlayersFloor: 2, // non si può scendere sotto questa soglia nelle impostazioni
  // cooldown anti-spam (ms) tra due submit consecutivi dello stesso tipo
  submitCooldownMs: 1500,

  // --- Anti-abuso (tetti globali e per indirizzo IP) -----------------------
  maxLobbies: envInt('MAX_LOBBIES', 100, { min: 1 }),
  maxLobbiesPerIp: envInt('MAX_LOBBIES_PER_IP', 3, { min: 1 }),
  maxConnections: envInt('MAX_CONNECTIONS', 500, { min: 1 }),
  maxConnectionsPerIp: envInt('MAX_CONNECTIONS_PER_IP', 30, { min: 1 }),
  // tentativi falliti di ingresso (codice sbagliato) per IP, poi blocco di 60 s
  joinFailuresMax: 10,
  joinFailuresWindowMs: 60 * 1000,
  // una lobby senza alcuna attività per questo tempo viene chiusa
  lobbyInactivityCloseMs: envInt('LOBBY_INACTIVITY_MINUTES', 30, { min: 1 }) * 60 * 1000,
};

// --- Origini consentite (CORS + controllo Origin del WebSocket) ------------
// ALLOWED_ORIGIN: lista separata da virgole; spazi e "/" finali sono ignorati.
const rawOrigins = (process.env.ALLOWED_ORIGIN || '*')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)
  // L'header Origin del browser è solo schema+host(+porta), senza percorso:
  // "https://utente.github.io/progetto/" diventa "https://utente.github.io".
  .map((o) => {
    if (o === '*') return o;
    try { return new URL(o).origin; } catch { return o.replace(/\/+$/, ''); }
  });
const allowAnyOrigin = rawOrigins.length === 0 || rawOrigins.includes('*');

const IMAGE_PROVIDERS = ['perchance', 'pollinations', 'none'];
const requestedProvider = (process.env.IMAGE_PROVIDER || 'perchance').trim().toLowerCase();

const SERVER = {
  port: envInt('PORT', 3000, { min: 1, max: 65535 }),
  // Indirizzo di ascolto. Vuoto = tutte le interfacce (sviluppo locale).
  // Dietro Tailscale Funnel imposta HOST=127.0.0.1: il server non è
  // raggiungibile direttamente dalla LAN, solo tramite il Funnel.
  host: (process.env.HOST || '').trim(),
  production: process.env.NODE_ENV === 'production',
  allowAnyOrigin,
  allowedOrigins: allowAnyOrigin ? [] : rawOrigins,
  groqApiKey: (process.env.GROQ_API_KEY || '').trim(),
  groqModel: (process.env.GROQ_MODEL || 'openai/gpt-oss-120b')
    .trim()
    // Modello spento da Groq il 16/08/2026: chi lo ha ancora nel .env passa al sostituto.
    .replace(/^llama-3\.3-70b-versatile$/, 'openai/gpt-oss-120b'),
  // Provider per le immagini della foto-prova:
  //  - 'perchance'    : il server manda il prompt, il CLIENT genera l'immagine
  //                     con l'API browser di Perchance (iframe + postMessage)
  //  - 'pollinations' : il server costruisce un URL immagine (vecchio metodo)
  //  - 'none'         : nessuna immagine, solo la descrizione scritta
  imageProvider: IMAGE_PROVIDERS.includes(requestedProvider) ? requestedProvider : 'perchance',
  imageProviderInvalid: !IMAGE_PROVIDERS.includes(requestedProvider) ? requestedProvider : null,
  // Solo per 'pollinations': true = lascia il filtro di Pollinations attivo.
  // Host da cui sono ammessi gli URL immagine mandati dal client che genera
  // (l'URL viene rigirato a tutti i giocatori: niente host arbitrari).
  imageHosts: (process.env.PERCHANCE_IMAGE_HOSTS || 'uploads.dev,perchance.org')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  pollinationsSafe: (process.env.POLLINATIONS_SAFE || 'true').toLowerCase() !== 'false',
};

module.exports = { EVENTS, TIMERS, TIMER_SETTINGS, LIMITS, SERVER, envInt };
