// Configurazione del backend "The Judgement".
// EVENTS e TIMERS devono restare identici a quelli in
// the-judgement-client/js/config.js: se cambi un nome evento o un timer,
// cambialo in entrambi i posti.

require('dotenv').config();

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
  postDifesaDelayMs: 600,
  postImprevistoDelayMs: 1800,
  aiJudgingDelayMs: 1500,
  nextRoundDelayMs: 2500,
};

const LIMITS = {
  nicknameMaxLen: 24,
  accusaMaxLen: 800,
  difesaMaxLen: 1500,
  maxPlayersPerLobby: parseInt(process.env.MAX_PLAYERS_PER_LOBBY || '12', 10),
  minPlayersDefault: parseInt(process.env.MIN_PLAYERS_FOR_TRIAL || '3', 10),
  minPlayersFloor: 2, // non si può scendere sotto questa soglia nelle impostazioni
  // cooldown anti-spam (ms) tra due submit consecutivi dello stesso tipo
  submitCooldownMs: 1500,
};

const SERVER = {
  port: parseInt(process.env.PORT || '3000', 10),
  allowedOrigin: process.env.ALLOWED_ORIGIN || '*',
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
};

module.exports = { EVENTS, TIMERS, TIMER_SETTINGS, LIMITS, SERVER };
