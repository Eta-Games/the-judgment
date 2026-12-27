// Gestore centrale dello stato di gioco. Il server è l'autorità sulle regole:
//
//   pre-lobby (in attesa) -> countdown -> partita (round a rotazione,
//   uno per giocatore, ognuno accusato una volta) -> fine partita con
//   classifica -> voto rivincita -> nuova partita (classifica mantenuta)
//   oppure chiusura della lobby per inattività.
//
// L'host può regolare i timer di gioco (countdown, accusa, difesa, voto,
// rivincita) e mettere in pausa il timer attivo in qualsiasi momento.
// Il client resta "dumb": si limita a mostrare quello che il server manda.

const { EVENTS, TIMERS, TIMER_SETTINGS, LIMITS, SERVER } = require('./config');
const { generateCode, sanitizeText, sanitizeNickname, nameKey, allowCooldown, pickRandom, createPausableTimer, withTimeout } = require('./utils');
const groqJudge = require('./groqJudge');
const { pickGiornalistaTemplate, composeGiornalistaText } = require('./imprevisti');
const { prepareEvidenceImage, validateImageUrl } = require('./imageGen');
const { aggiornaFoto, riceviBozza } = require('./bozza');
const crypto = require('crypto');

function shuffle(array) {
  const arr = array.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Cosa del risultato immagine viene mandato ai client: solo i dati utili a
// mostrarla/generarla, mai campi interni.
function publicImage(image) {
  if (!image) return null;
  if (image.provider === 'perchance') {
    return { provider: 'perchance' }; // il prompt lo riceve solo il client che genera
  }
  return { provider: image.provider };
}

// Forma pubblica di un imprevisto (reveal e verdetto): niente id interni dei
// socket, niente template.
function publicImprevisto(imp) {
  if (!imp) return null;
  if (imp.tipo === 'foto') {
    return { tipo: 'foto', testo: imp.testo, imageUrl: imp.imageUrl || null, censored: !!imp.censored, image: publicImage(imp.image) };
  }
  return { tipo: 'giornalista', testo: imp.testo, autore: imp.autore };
}

function defaultSettings() {
  const s = { minPlayers: LIMITS.minPlayersDefault };
  for (const [key, cfg] of Object.entries(TIMER_SETTINGS)) s[key] = cfg.def;
  return s;
}

function clampSetting(key, value, fallback) {
  const cfg = TIMER_SETTINGS[key];
  const n = parseInt(value, 10);
  if (!cfg || Number.isNaN(n)) return fallback;
  return Math.max(cfg.min, Math.min(cfg.max, n));
}

function createLobbyManager(io) {
  /** @type {Map<string, Lobby>} */
  const lobbies = new Map();
  // ip -> { count, resetAt }: tentativi di ingresso con codice sbagliato
  const joinFailures = new Map();

  function isJoinBlocked(ip) {
    const e = joinFailures.get(ip);
    return !!e && e.count >= LIMITS.joinFailuresMax && Date.now() < e.resetAt;
  }

  function registerJoinFailure(ip) {
    const now = Date.now();
    const e = joinFailures.get(ip);
    if (!e || now >= e.resetAt) joinFailures.set(ip, { count: 1, resetAt: now + LIMITS.joinFailuresWindowMs });
    else e.count += 1;
  }

  function countLobbiesByIp(ip) {
    let n = 0;
    for (const l of lobbies.values()) if (l.creatorIp === ip) n += 1;
    return n;
  }

  function nameTaken(lobby, nickname) {
    const key = nameKey(nickname);
    for (const p of lobby.players.values()) if (nameKey(p.nome) === key) return true;
    return false;
  }

  // ---------------------------------------------------------------------
  // Helper di stato/broadcast
  // ---------------------------------------------------------------------

  function publicLobbiesSnapshot() {
    return [...lobbies.values()]
      .filter((l) => l.pubblica && l.state === 'lobby')
      .slice(0, 50)
      .map((l) => ({
        code: l.code,
        host: l.players.get(l.hostId)?.nome || '???',
        playerCount: l.players.size,
        minPlayers: l.settings.minPlayers,
      }));
  }

  function playersArray(lobby) {
    return [...lobby.players.values()].map((p) => ({ id: p.id, nome: p.nome }));
  }

  function broadcastPlayers(lobby) {
    io.to(lobby.code).emit(EVENTS.LOBBY_PLAYERS, playersArray(lobby));
  }

  function broadcastSettings(lobby) {
    io.to(lobby.code).emit(EVENTS.LOBBY_SETTINGS, { ...lobby.settings, hostId: lobby.hostId });
  }

  function sendError(socket, message) {
    socket.emit(EVENTS.ERROR, { message });
  }

  function newLobby(pubblica, creatorIp) {
    const code = generateCode(lobbies);
    const lobby = {
      code,
      creatorIp: creatorIp || null,
      lastActivity: Date.now(),
      pubblica: !!pubblica,
      hostId: null,
      players: new Map(), // socketId -> {id, nome}
      state: 'lobby', // 'lobby' | 'countdown' | 'match' | 'match_end' | 'rematch_vote'
      settings: defaultSettings(),
      activeTimer: null,      // riferimento generico al timer pausabile in corso (per il toggle pausa)
      activePhase: null,      // 'countdown' | 'accusa' | 'difesa' | 'voto' | 'verdetto' | 'match_end'
      scoreboard: new Map(), // nome -> { nome, matches: ['assolto'|'colpevole', ...] }
      matchNumber: 0,
      match: null, // { order: [socketId,...], roundIndex }
      trial: null,
    };
    lobbies.set(code, lobby);
    return lobby;
  }

  function joinSocketToLobby(socket, lobby, nickname, isHost) {
    socket.join(lobby.code);
    socket.data.lobbyCode = lobby.code;
    socket.data.nickname = nickname;
    lobby.players.set(socket.id, { id: socket.id, nome: nickname });
    if (isHost) lobby.hostId = socket.id;

    socket.emit(EVENTS.LOBBY_JOINED, { code: lobby.code, players: playersArray(lobby) });
    broadcastPlayers(lobby);
    broadcastSettings(lobby);
    maybeStartCountdown(lobby);
  }

  function currentLobby(socket) {
    const code = socket.data.lobbyCode;
    return code ? lobbies.get(code) : null;
  }

  function setActiveTimer(lobby, phase, timer) {
    lobby.activePhase = phase;
    lobby.activeTimer = timer;
  }

  function clearActiveTimer(lobby) {
    if (lobby.activeTimer) lobby.activeTimer.cancel();
    lobby.activeTimer = null;
    lobby.activePhase = null;
  }

  // ---------------------------------------------------------------------
  // Pre-lobby: creazione, join, impostazioni, countdown automatico
  // ---------------------------------------------------------------------

  function handleCreate(socket, payload = {}) {
    const nickname = sanitizeNickname(payload.nickname);
    if (!nickname) return sendError(socket, 'Nome non valido.');
    if (socket.data.lobbyCode) return sendError(socket, 'Sei già in un tribunale.');

    if (lobbies.size >= LIMITS.maxLobbies) return sendError(socket, 'Il server è pieno: riprova tra qualche minuto.');
    const ip = socket.data.ip;
    if (ip && countLobbiesByIp(ip) >= LIMITS.maxLobbiesPerIp) return sendError(socket, 'Hai già troppi tribunali aperti.');
    if (!allowCooldown(socket, 'create', 2000)) return sendError(socket, 'Rallenta un attimo.');

    const lobby = newLobby(!!payload.pubblica, ip);
    joinSocketToLobby(socket, lobby, nickname, true);
  }

  function handleJoin(socket, payload = {}) {
    const nickname = sanitizeNickname(payload.nickname);
    const code = typeof payload.code === 'string' ? payload.code.trim().toUpperCase() : '';
    if (!nickname) return sendError(socket, 'Nome non valido.');
    if (socket.data.lobbyCode) return sendError(socket, 'Sei già in un tribunale.');

    // Il codice è la "password" delle lobby private: limitiamo i tentativi
    // sbagliati per indirizzo, così non si può indovinare a forza bruta.
    const ip = socket.data.ip || 'unknown';
    if (isJoinBlocked(ip)) return sendError(socket, 'Troppi tentativi: riprova tra un minuto.');

    const lobby = lobbies.get(code);
    if (!lobby) {
      registerJoinFailure(ip);
      return sendError(socket, 'Codice tribunale non trovato.');
    }
    if (lobby.state !== 'lobby' && lobby.state !== 'countdown') {
      return sendError(socket, 'Il processo è già in corso: non puoi entrare a metà partita.');
    }
    if (lobby.players.size >= LIMITS.maxPlayersPerLobby) {
      return sendError(socket, 'Questo tribunale ha già raggiunto il numero massimo di giocatori.');
    }
    // Nomi unici: la classifica è per nome e nell'accusa/verdetto un nome
    // doppio permetterebbe di spacciarsi per un altro giocatore.
    if (nameTaken(lobby, nickname)) {
      return sendError(socket, 'Esiste già un giocatore con questo nome: scegline un altro.');
    }

    joinSocketToLobby(socket, lobby, nickname, false);
  }

  function handleListPublic(socket) {
    if (!allowCooldown(socket, 'list', 500)) return;
    socket.emit(EVENTS.LOBBY_LIST_RESULT, { lobbies: publicLobbiesSnapshot() });
  }

  function handleSettingsUpdate(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby) return sendError(socket, 'Non sei in nessun tribunale.');
    if (lobby.hostId !== socket.id) return sendError(socket, 'Solo l\'host può cambiare le impostazioni.');

    const canEditDuringMatch = lobby.state === 'match' && lobby.activeTimer && lobby.activeTimer.isPaused();
    if (lobby.state !== 'lobby' && lobby.state !== 'countdown' && !canEditDuringMatch) {
      return sendError(socket, 'Metti in pausa (⏸) prima di cambiare le impostazioni a partita in corso.');
    }

    if (payload.minPlayers !== undefined) {
      lobby.settings.minPlayers = Math.max(
        LIMITS.minPlayersFloor,
        Math.min(LIMITS.maxPlayersPerLobby, parseInt(payload.minPlayers, 10) || lobby.settings.minPlayers)
      );
    }
    for (const key of Object.keys(TIMER_SETTINGS)) {
      if (payload[key] !== undefined) {
        lobby.settings[key] = clampSetting(key, payload[key], lobby.settings[key]);
      }
    }

    broadcastSettings(lobby);
    maybeStartCountdown(lobby); // ricontrolla: magari la nuova soglia è già raggiunta
  }

  function maybeStartCountdown(lobby) {
    if (lobby.state !== 'lobby') return;
    if (lobby.players.size < lobby.settings.minPlayers) return;

    lobby.state = 'countdown';
    const timer = createPausableTimer(lobby.settings.countdownSeconds * 1000, () => startMatch(lobby));
    setActiveTimer(lobby, 'countdown', timer);
    io.to(lobby.code).emit(EVENTS.LOBBY_COUNTDOWN_START, { endsAt: timer.endsAt() });
  }

  function cancelCountdownIfNeeded(lobby) {
    if (lobby.state !== 'countdown') return;
    if (lobby.players.size >= lobby.settings.minPlayers) return;
    clearActiveTimer(lobby);
    lobby.state = 'lobby';
    io.to(lobby.code).emit(EVENTS.LOBBY_COUNTDOWN_CANCEL, {});
  }

  function handleStartNow(socket) {
    const lobby = currentLobby(socket);
    if (!lobby) return sendError(socket, 'Non sei in nessun tribunale.');
    if (lobby.hostId !== socket.id) return sendError(socket, 'Solo l\'host può avviare subito.');
    if (lobby.state !== 'lobby' && lobby.state !== 'countdown') return;
    if (lobby.players.size < LIMITS.minPlayersFloor) {
      return sendError(socket, `Servono almeno ${LIMITS.minPlayersFloor} giocatori per iniziare.`);
    }
    clearActiveTimer(lobby);
    startMatch(lobby);
  }

  function handlePauseToggle(socket) {
    const lobby = currentLobby(socket);
    if (!lobby) return sendError(socket, 'Non sei in nessun tribunale.');
    if (lobby.hostId !== socket.id) return sendError(socket, 'Solo l\'host può mettere in pausa.');
    if (!lobby.activeTimer) return sendError(socket, 'Nessun timer attivo da mettere in pausa.');

    const timer = lobby.activeTimer;
    if (timer.isPaused()) {
      timer.resume();
      io.to(lobby.code).emit(EVENTS.LOBBY_PAUSE_STATE, { paused: false, phase: lobby.activePhase, endsAt: timer.endsAt() });
    } else {
      timer.pause();
      io.to(lobby.code).emit(EVENTS.LOBBY_PAUSE_STATE, { paused: true, phase: lobby.activePhase, remainingMs: timer.remainingMs() });
    }
  }

  // ---------------------------------------------------------------------
  // Partita: sequenza di round a rotazione, uno per giocatore
  // ---------------------------------------------------------------------

  function startMatch(lobby) {
    clearActiveTimer(lobby);
    lobby.state = 'match';
    lobby.matchNumber += 1;
    lobby.match = { order: shuffle([...lobby.players.keys()]), roundIndex: 0 };

    io.to(lobby.code).emit(EVENTS.MATCH_STARTED, {
      totalRounds: lobby.match.order.length,
      matchNumber: lobby.matchNumber,
    });

    startRound(lobby);
  }

  function startRound(lobby) {
    const match = lobby.match;
    if (!match || lobbies.get(lobby.code) !== lobby) return;

    if (match.roundIndex >= match.order.length) {
      endMatch(lobby);
      return;
    }

    const imputatoId = match.order[match.roundIndex];
    const imputato = lobby.players.get(imputatoId);
    if (!imputato) {
      // il giocatore si è disconnesso prima del suo turno: salta il round
      match.roundIndex += 1;
      return startRound(lobby);
    }

    const candidates = [...lobby.players.keys()].filter((id) => id !== imputatoId);
    if (candidates.length === 0) {
      match.roundIndex += 1;
      return startRound(lobby);
    }
    const accusatoreId = pickRandom(candidates);

    lobby.trial = { imputatoId, accusatoreId, accusa: null, difesa: null, votes: new Map(), imprevisto: null, imprevistoPlan: null, fotoPrefetch: null };

    // Imprevisto e (se è una foto) giocatore che la genererà si decidono ORA,
    // a inizio round: il giocatore più veloce viene scelto e "scaldato" subito,
    // così quando l'accusa è pronta il prompt parte senza altre attese e
    // l'immagine si genera in parallelo a tutta la fase di difesa.
    lobby.trial.imprevistoPlan = decideImprevistoPlan(lobby, lobby.trial);
    if (lobby.trial.imprevistoPlan.tipo === 'foto' && SERVER.imageProvider === 'perchance') {
      reserveFotoGenerator(lobby, lobby.trial);
    }

    const roundNumber = match.roundIndex + 1;
    const totalRounds = match.order.length;

    const timer = createPausableTimer(lobby.settings.accusaTurnoSeconds * 1000, () => {
      submitAccusa(lobby, "(nessuna accusa presentata in tempo: il tribunale procede comunque)");
    });
    setActiveTimer(lobby, 'accusa', timer);

    io.to(lobby.code).emit(EVENTS.ROUND_WAITING, { roundNumber, totalRounds });
    io.to(accusatoreId).emit(EVENTS.ROUND_YOUR_TURN, { imputato: imputato.nome, roundNumber, totalRounds, endsAt: timer.endsAt() });
  }

  function submitAccusa(lobby, text) {
    const trial = lobby.trial;
    if (!trial || lobby.activePhase !== 'accusa') return;
    clearActiveTimer(lobby);
    trial.accusa = text;

    // L'imprevisto è già deciso da startRound. Se è una foto, ora che c'è
    // l'accusa parte la scena di Lia e subito dopo la generazione
    // dell'immagine sul giocatore già scelto, in parallelo alla difesa.
    if (trial.imprevistoPlan && trial.imprevistoPlan.tipo === 'foto') {
      aggiornaFoto(trial, text, (testo) => prefetchFoto(lobby, trial, testo));
    }

    const imputato = lobby.players.get(trial.imputatoId);
    const timer = createPausableTimer(lobby.settings.difesaSeconds * 1000, () => {
      submitDifesa(lobby, trial.imputatoId, "(l'imputato non ha presentato una difesa in tempo)");
    });
    setActiveTimer(lobby, 'difesa', timer);

    io.to(lobby.code).emit(EVENTS.TRIAL_STARTED, {
      imputato: imputato ? imputato.nome : '???',
      accusa: text,
      endsAt: timer.endsAt(),
      // niente "accusatore": l'accusa resta anonima per tutti
    });
  }

  // Estrae a sorte se ci sarà un imprevisto in questo processo e, se sì, di
  // che tipo. Chiamata una volta sola, appena l'accusa viene depositata.
  function decideImprevistoPlan(lobby, trial) {
    const chance = typeof TIMERS.imprevistoChance === 'number' ? TIMERS.imprevistoChance : 0.35;
    const cronisti = [...lobby.players.keys()].filter((id) => id !== trial.imputatoId);
    if (Math.random() >= chance || cronisti.length === 0) return { happens: false, tipo: null };
    const tipo = Math.random() < 0.5 ? 'foto' : 'giornalista';
    return { happens: true, tipo };
  }

  // ---------------------------------------------------------------------
  // Foto-prova generata da UN solo client
  // ---------------------------------------------------------------------
  // Il primo giocatore che risponde al ping è quello con la latenza più
  // bassa: genera l'immagine con Perchance (nel suo browser) e manda
  // l'URL al server, che lo rigira a tutti. Se fallisce o non risponde si
  // passa al successivo (max 3 tentativi), altrimenti resta il solo testo.
  const FOTO_GEN_TIMEOUT_MS = 50000;
  const FOTO_GEN_MAX_ATTEMPTS = 3;

  function pickFastestPlayer(lobby, exclude) {
    return new Promise((resolve) => {
      let pending = 0;
      let done = false;
      for (const id of lobby.players.keys()) {
        if (exclude.has(id)) continue;
        const s = io.sockets.sockets.get(id);
        if (!s) continue;
        pending += 1;
        s.timeout(2000).emit(EVENTS.NET_PING, (err) => {
          pending -= 1;
          if (done) return;
          if (!err) { done = true; resolve(id); } else if (pending === 0) resolve(null);
        });
      }
      if (pending === 0) resolve(null);
    });
  }

  function finishFoto(trial, url) {
    const gen = trial.fotoGen;
    if (!gen || gen.done) return;
    gen.done = true;
    clearTimeout(gen.timer);
    gen.resolve(url);
  }

  async function assignFotoGenerator(lobby, trial) {
    const gen = trial.fotoGen;
    if (!gen || gen.done || lobby.trial !== trial) return;
    clearTimeout(gen.timer);
    if (gen.attempts >= FOTO_GEN_MAX_ATTEMPTS) return finishFoto(trial, null);
    if (gen.reserving) await gen.reserving; // scelta fatta a inizio round
    if (gen.done || lobby.trial !== trial) return;
    let id;
    if (gen.reserved && !gen.tried.has(gen.reserved) && lobby.players.has(gen.reserved)) {
      id = gen.reserved; // il più veloce, già scelto e scaldato
    } else {
      id = await pickFastestPlayer(lobby, gen.tried);
    }
    if (gen.done || lobby.trial !== trial) return;
    if (!id) return finishFoto(trial, null);
    gen.attempts += 1;
    gen.tried.add(id);
    gen.socketId = id;
    gen.token = crypto.randomBytes(8).toString('hex');
    io.to(id).emit(EVENTS.TRIAL_FOTO_GENERATE, {
      token: gen.token, prompt: gen.image.prompt, negativePrompt: gen.image.negativePrompt, seed: gen.image.seed,
    });
    gen.timer = setTimeout(() => assignFotoGenerator(lobby, trial), FOTO_GEN_TIMEOUT_MS);
    return undefined;
  }

  function newFotoGen(trial) {
    const gen = { image: null, tried: new Set(), attempts: 0, socketId: null, token: null, timer: null, done: false, resolve: null, reserved: null, reserving: null };
    trial.fotoGen = gen;
    trial.fotoImagePromise = new Promise((resolve) => { gen.resolve = resolve; });
    return gen;
  }

  // A inizio round: sceglie il giocatore più veloce e gli dice di prepararsi.
  function reserveFotoGenerator(lobby, trial) {
    const gen = newFotoGen(trial);
    gen.reserving = pickFastestPlayer(lobby, gen.tried).then((id) => {
      gen.reserved = id;
      if (id && lobby.trial === trial) io.to(id).emit(EVENTS.TRIAL_FOTO_PREPARE, {});
    });
  }

  // Quando il prompt è pronto: se il giocatore era già stato scelto, parte subito.
  function startFotoGeneration(lobby, trial, image) {
    if (!image || image.provider !== 'perchance') return;
    const gen = trial.fotoGen || newFotoGen(trial);
    if (gen.image) return; // già partita
    gen.image = image;
    assignFotoGenerator(lobby, trial);
  }

  function handleFotoResult(socket, payload) {
    const lobby = currentLobby(socket);
    const trial = lobby && lobby.trial;
    const gen = trial && trial.fotoGen;
    if (!gen || gen.done || gen.socketId !== socket.id || payload.token !== gen.token) return;
    const url = payload.failed ? null : validateImageUrl(payload.imageUrl);
    if (!url) return assignFotoGenerator(lobby, trial); // prossimo giocatore più veloce
    finishFoto(trial, url);
    // Gli altri client scaricano l'immagine in background, in attesa del reveal.
    io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_FOTO_PRELOAD, { imageUrl: url });
    return undefined;
  }

  // Fa partire subito, senza attendere il resto del round, la generazione
  // della foto-prova (testo di Lia via Groq + URL dell'immagine). Appena
  // pronta, manda ai client un evento "silenzioso" di preload: il browser
  // scarica già l'immagine in background (senza mostrarla), così quando
  // arriva la vera rivelazione l'immagine è già in cache e appare istantanea.
  function prefetchFoto(lobby, trial, testo) {
    return withTimeout(groqJudge.describePhoto({ accusa: testo, difesa: null }), 30000, null)
      .then((risultato) => {
        if (!lobby.trial || lobby.trial !== trial || trial.bozza !== testo) return risultato;
        const image = risultato && risultato.image;
        if (image && image.imageUrl) {
          io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_FOTO_PRELOAD, { imageUrl: image.imageUrl });
        } else {
          // Perchance: l'immagine parte subito, durante la difesa.
          startFotoGeneration(lobby, trial, image);
        }
        return risultato;
      })
      .catch((err) => {
        console.error('Errore nel prefetch della foto-prova:', err);
        return null;
      });
  }

  function submitDifesa(lobby, submitterId, text) {
    const trial = lobby.trial;
    if (!trial || lobby.activePhase !== 'difesa') return;
    clearActiveTimer(lobby);
    trial.difesa = text;

    io.to(lobby.code).emit(EVENTS.TRIAL_DEFENSE_SUBMITTED, { difesa: text });

    setTimeout(() => {
      if (!lobby.trial || lobby.trial !== trial) return;
      maybeStartImprevisto(lobby, trial);
    }, TIMERS.postDifesaDelayMs);
  }

  // ---------------------------------------------------------------------------
  // IMPREVISTI: dopo la difesa, con una certa probabilità, irrompe in aula un
  // colpo di scena prima del voto. Due tipi:
  //   - 'foto'        -> descrizione di una foto-prova scritta SEMPRE da Lia (AI)
  //   - 'giornalista' -> un giocatore casuale (mai l'imputato) riempie gli spazi
  //                      vuoti di un titolo di giornale già scritto
  // Il contenuto dell'imprevisto finisce negli atti e viene passato al giudice.
  // ---------------------------------------------------------------------------
  function startVotingPhase(lobby, trial) {
    if (!lobby.trial || lobby.trial !== trial) return;
    const timer = createPausableTimer(lobby.settings.votoSeconds * 1000, () => finalizeVoting(lobby));
    setActiveTimer(lobby, 'voto', timer);
    io.to(lobby.code).emit(EVENTS.TRIAL_VOTING_PHASE, { endsAt: timer.endsAt() });
  }

  function maybeStartImprevisto(lobby, trial) {
    const plan = trial.imprevistoPlan;
    if (!plan || !plan.happens) return startVotingPhase(lobby, trial);

    if (plan.tipo === 'foto') return startImprevistoFoto(lobby, trial);

    // Il pool di cronisti possibili va ricontrollato ora: qualcuno potrebbe
    // essersi disconnesso tra l'accusa (quando il piano è stato deciso) e ora.
    const cronisti = [...lobby.players.keys()].filter((id) => id !== trial.imputatoId);
    if (cronisti.length === 0) return startVotingPhase(lobby, trial);
    return startImprevistoGiornalista(lobby, trial, pickRandom(cronisti));
  }

  async function startImprevistoFoto(lobby, trial) {
    lobby.activePhase = 'imprevisto';
    io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_PENDING, { tipo: 'foto' });

    let risultato;
    try {
      // La generazione è già partita appena depositata l'accusa (vedi
      // prefetchFoto): qui, nella stragrande maggioranza dei casi, la
      // promise è già risolta e questo await è istantaneo.
      risultato = trial.fotoPrefetch
        ? await trial.fotoPrefetch
        : await withTimeout(groqJudge.describePhoto({ accusa: trial.accusa, difesa: trial.difesa }), 30000, null);
    } catch (err) {
      console.error('Errore generando la foto-prova:', err);
      risultato = null;
    }
    if (!lobby.trial || lobby.trial !== trial) return;

    const testo = (risultato && risultato.testo) || 'La foto depositata agli atti è troppo sfocata: non si distingue nulla di utile.';
    const image = (risultato && risultato.image) || (await prepareEvidenceImage(testo));
    if (lobby.trial !== trial) return;
    let imageUrl = image.imageUrl || null;
    startFotoGeneration(lobby, trial, image); // no-op se è già partita nel prefetch
    if (trial.fotoGen) {
      imageUrl = await withTimeout(trial.fotoImagePromise, 30000, null);
      finishFoto(trial, imageUrl); // se è scaduto il tempo, ferma i tentativi
      if (lobby.trial !== trial) return;
    }
    trial.imprevisto = { tipo: 'foto', testo, imageUrl, censored: !!image.censored, image };
    io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_REVEAL, publicImprevisto(trial.imprevisto));
    setTimeout(() => startVotingPhase(lobby, trial), TIMERS.postImprevistoDelayMs || 1800);
  }

  function startImprevistoGiornalista(lobby, trial, cronistaId) {
    const cronista = lobby.players.get(cronistaId);
    if (!cronista) return startVotingPhase(lobby, trial);

    const template = pickGiornalistaTemplate();
    trial.imprevisto = { tipo: 'giornalista', testo: null, autore: cronista.nome, cronistaId, template };

    const seconds = TIMERS.imprevistoGiornalistaSeconds || 45;
    const timer = createPausableTimer(seconds * 1000, () => submitGiornalista(lobby, cronistaId, []));
    setActiveTimer(lobby, 'imprevisto', timer);

    io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_PENDING, { tipo: 'giornalista', autore: cronista.nome, endsAt: timer.endsAt() });
    io.to(cronistaId).emit(EVENTS.TRIAL_IMPREVISTO_GIORNALISTA_TURN, {
      parts: template.parts,
      blanks: template.blanks,
      endsAt: timer.endsAt(),
    });
  }

  function submitGiornalista(lobby, submitterId, blanks) {
    const trial = lobby.trial;
    if (!trial || lobby.activePhase !== 'imprevisto') return;
    const imprevisto = trial.imprevisto;
    if (!imprevisto || imprevisto.tipo !== 'giornalista' || imprevisto.cronistaId !== submitterId || imprevisto.testo) return;

    clearActiveTimer(lobby);
    const puliti = (Array.isArray(blanks) ? blanks : []).map((b) => sanitizeText(String(b || ''), 120));
    imprevisto.testo = composeGiornalistaText(imprevisto.template.parts, puliti);

    io.to(lobby.code).emit(EVENTS.TRIAL_IMPREVISTO_REVEAL, {
      tipo: 'giornalista',
      testo: imprevisto.testo,
      autore: imprevisto.autore,
    });
    setTimeout(() => startVotingPhase(lobby, trial), TIMERS.postImprevistoDelayMs || 1800);
  }

  function handleGiornalistaSubmit(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby || !lobby.trial) return sendError(socket, 'Nessun processo in corso.');
    if (lobby.activePhase !== 'imprevisto') return sendError(socket, 'Non è il momento di pubblicare.');
    const imprevisto = lobby.trial.imprevisto;
    if (!imprevisto || imprevisto.cronistaId !== socket.id) return sendError(socket, 'Non sei tu il cronista di questo round.');
    if (!allowCooldown(socket, 'giornalista', LIMITS.submitCooldownMs)) return sendError(socket, 'Rallenta un attimo.');
    submitGiornalista(lobby, socket.id, payload.blanks);
  }

  function jurySize(lobby) {
    return [...lobby.players.keys()].filter((id) => id !== lobby.trial.imputatoId).length;
  }

  async function finalizeVoting(lobby) {
    const trial = lobby.trial;
    if (!trial || lobby.activePhase !== 'voto') return;
    clearActiveTimer(lobby);

    io.to(lobby.code).emit(EVENTS.TRIAL_AI_JUDGING, {});

    // I voti della giuria sono solo un orientamento: vengono passati al giudice,
    // che emette la sentenza definitiva.
    const votiGiuria = [...trial.votes.entries()].map(([socketId, decisione]) => ({
      giocatore: lobby.players.get(socketId)?.nome || '???',
      decisione,
    }));

    let aiResult;
    try {
      aiResult = await withTimeout(
        groqJudge.judge({ accusa: trial.accusa, difesa: trial.difesa, votiGiuria, imprevisto: trial.imprevisto }),
        30000,
        null
      );
    } catch (err) {
      console.error('Errore imprevisto nel giudice AI:', err);
      aiResult = null;
    }
    if (!aiResult) {
      aiResult = { votoAI: 'assolvi', motivazioneAI: 'Il giudice AI non è riuscito a pronunciarsi: beneficio del dubbio concesso.' };
    }

    // Mentre il giudice ragionava il round può essere cambiato (imputato
    // disconnesso, lobby chiusa): un verdetto vecchio non deve mai finire
    // attribuito al processo successivo.
    if (!lobby.trial || lobby.trial !== trial) return;
    setTimeout(() => revealVerdict(lobby, trial, aiResult), TIMERS.aiJudgingDelayMs);
  }

  function revealVerdict(lobby, trial, aiResult) {
    if (!trial || lobby.trial !== trial || trial.revealed || lobbies.get(lobby.code) !== lobby) return;
    trial.revealed = true;

    const allVotes = [...trial.votes.entries()].map(([socketId, decisione]) => ({
      socketId,
      giocatore: lobby.players.get(socketId)?.nome || '???',
      decisione,
    }));

    // Il giudice ha l'ultima parola: la sua sentenza E' l'esito finale,
    // anche contro la maggioranza della giuria.
    const condanne = allVotes.filter((v) => v.decisione === 'condanna').length;
    const assoluzioni = allVotes.filter((v) => v.decisione === 'assolvi').length;
    const orientamentoGiuria = condanne > assoluzioni ? 'colpevole' : assoluzioni > condanne ? 'assolto' : 'parita';
    const esitoFinale = aiResult.votoAI === 'condanna' ? 'colpevole' : 'assolto';
    const ribaltamento = orientamentoGiuria !== 'parita' && orientamentoGiuria !== esitoFinale;

    if (lobby.match) {
      lobby.match.roundIndex += 1;
      const durationMs = lobby.settings.verdictSeconds * 1000;
      const verdictTimer = createPausableTimer(durationMs, () => {
        lobby.trial = null;
        startRound(lobby);
      });
      setActiveTimer(lobby, 'verdetto', verdictTimer);

      for (const [socketId] of lobby.players) {
        const votiGiuriaPerDestinatario = allVotes
          .filter((v) => v.socketId !== socketId)
          .map(({ giocatore, decisione }) => ({ giocatore, decisione }));

        io.to(socketId).emit(EVENTS.TRIAL_VERDICT, {
          accusa: trial.accusa,
          difesa: trial.difesa,
          imprevisto: publicImprevisto(trial.imprevisto),
          votiGiuria: votiGiuriaPerDestinatario,
          votoAI: aiResult.votoAI,
          motivazioneAI: aiResult.motivazioneAI,
          esitoFinale,
          orientamentoGiuria,
          ribaltamento,
          endsAt: verdictTimer.endsAt(),
        });
      }
    }

    // registra il risultato in classifica (per nome, sopravvive alle riconnessioni)
    const imputato = lobby.players.get(trial.imputatoId);
    if (imputato) {
      recordScore(lobby, imputato.nome, esitoFinale);
    }
  }

  function handleVotoCast(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby || !lobby.trial) return sendError(socket, 'Nessun processo in corso.');
    const trial = lobby.trial;
    if (lobby.activePhase !== 'voto') return sendError(socket, 'Non è il momento di votare.');
    if (trial.imputatoId === socket.id) return sendError(socket, 'L\'imputato non può votare su se stesso.');
    if (trial.votes.has(socket.id)) return;

    const decisione = payload.decisione === 'assolvi' ? 'assolvi' : payload.decisione === 'condanna' ? 'condanna' : null;
    if (!decisione) return sendError(socket, 'Voto non valido.');

    trial.votes.set(socket.id, decisione);
    if (trial.votes.size >= jurySize(lobby)) finalizeVoting(lobby);
  }

  function handleAccusaSubmit(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby || !lobby.trial) return sendError(socket, 'Non è il momento di depositare un\'accusa.');
    if (lobby.activePhase !== 'accusa') return sendError(socket, 'L\'accusa di questo round è già stata depositata.');
    if (lobby.trial.accusatoreId !== socket.id) return sendError(socket, 'Non è il tuo turno di accusare.');
    if (!allowCooldown(socket, 'accusa', LIMITS.submitCooldownMs)) return sendError(socket, 'Aspetta qualche secondo prima di reinviare.');

    const text = sanitizeText(payload.text, LIMITS.accusaMaxLen);
    if (!text) return sendError(socket, 'Scrivi un\'accusa prima di inviarla.');

    submitAccusa(lobby, text);
  }

  function handleDifesaSubmit(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby || !lobby.trial) return sendError(socket, 'Nessun processo in corso.');
    if (lobby.trial.imputatoId !== socket.id) return sendError(socket, 'Solo l\'imputato può presentare la difesa.');
    if (lobby.activePhase !== 'difesa') return sendError(socket, 'Fase della difesa già conclusa.');
    if (!allowCooldown(socket, 'difesa', LIMITS.submitCooldownMs)) return;

    const text = sanitizeText(payload.text, LIMITS.difesaMaxLen) || "(l'imputato non ha presentato una difesa)";
    submitDifesa(lobby, socket.id, text);
  }

  // ---------------------------------------------------------------------
  // Classifica, fine partita, rivincita
  // ---------------------------------------------------------------------

  function recordScore(lobby, nome, esito) {
    if (!lobby.scoreboard.has(nome)) {
      lobby.scoreboard.set(nome, { nome, matches: [] });
    }
    const entry = lobby.scoreboard.get(nome);
    while (entry.matches.length < lobby.matchNumber - 1) entry.matches.push(null);
    entry.matches[lobby.matchNumber - 1] = esito;
  }

  function scoreboardSnapshot(lobby) {
    return [...lobby.scoreboard.values()].map((e) => ({ nome: e.nome, matches: e.matches.slice() }));
  }

  function endMatch(lobby) {
    lobby.state = 'match_end';
    lobby.match = null;
    lobby.trial = null;

    const timer = createPausableTimer(lobby.settings.matchEndSeconds * 1000, () => startRematchVote(lobby));
    setActiveTimer(lobby, 'match_end', timer);

    io.to(lobby.code).emit(EVENTS.MATCH_ENDED, {
      matchNumber: lobby.matchNumber,
      scoreboard: scoreboardSnapshot(lobby),
      endsAt: timer.endsAt(),
    });
  }

  // Quando il timer della classifica arriva a zero, si apre SEMPRE una
  // breve finestra di voto per la rivincita: il timer non scade mai "nel
  // vuoto" senza che succeda niente. Chi non vota entro lo scadere del
  // tempo (o se nessuno vota affatto) si considera favorevole a
  // continuare, così il loop prosegue automaticamente in un tavolo
  // affiatato senza costringere nessuno a votare ogni volta.
  function startRematchVote(lobby) {
    clearActiveTimer(lobby);
    lobby.state = 'rematch_vote';
    lobby.rematchVotes = new Map();

    const timer = createPausableTimer(lobby.settings.rivinctaSeconds * 1000, () => finalizeRematch(lobby));
    setActiveTimer(lobby, 'rivincita', timer);

    io.to(lobby.code).emit(EVENTS.REMATCH_PHASE, { endsAt: timer.endsAt() });
  }

  function handleRematchCast(socket, payload = {}) {
    const lobby = currentLobby(socket);
    if (!lobby || lobby.state !== 'rematch_vote') return sendError(socket, 'Non c\'è nessun voto per la rivincita in corso.');

    const vuole = payload.vuole === 'no' ? 'no' : 'si';
    lobby.rematchVotes.set(socket.id, vuole);

    if (lobby.rematchVotes.size >= lobby.players.size) finalizeRematch(lobby);
  }

  // Esito del voto rivincita: se restano troppo pochi giocatori, o se la
  // maggioranza di chi ha votato preferisce fermarsi, si torna in
  // pre-lobby ad aspettare altri partecipanti (mai la lobby resta bloccata
  // senza transizione). Altrimenti riparte subito una nuova partita, e il
  // loop "classifica -> voto rivincita -> nuova partita" continua
  // all'infinito finché il tavolo lo desidera.
  function finalizeRematch(lobby) {
    clearActiveTimer(lobby);

    const votes = [...lobby.rematchVotes.values()];
    lobby.rematchVotes = null;
    const contrari = votes.filter((v) => v === 'no').length;
    const favorevoli = votes.filter((v) => v === 'si').length;

    const abbastanzaGiocatori = lobby.players.size >= LIMITS.minPlayersFloor;
    const siContinua = abbastanzaGiocatori && contrari <= favorevoli;

    if (siContinua) {
      startMatch(lobby);
    } else {
      lobby.state = 'lobby';
      io.to(lobby.code).emit(EVENTS.LOBBY_RETURN, {
        code: lobby.code,
        players: playersArray(lobby),
        settings: { ...lobby.settings, hostId: lobby.hostId },
      });
    }
  }

  // ---------------------------------------------------------------------
  // Disconnessioni
  // ---------------------------------------------------------------------

  function handleDisconnect(socket) {
    const lobby = currentLobby(socket);
    if (!lobby) return;

    lobby.players.delete(socket.id);
    socket.leave(lobby.code);
    // Il voto di chi è uscito non deve più contare: altrimenti "voti ricevuti"
    // può raggiungere la dimensione della giuria prima che tutti i presenti
    // abbiano votato e il processo si chiuderebbe in anticipo.
    if (lobby.trial) lobby.trial.votes.delete(socket.id);
    if (lobby.rematchVotes) lobby.rematchVotes.delete(socket.id);
    // Se usciva il giocatore che stava generando la foto, passa al successivo.
    const gen = lobby.trial && lobby.trial.fotoGen;
    if (gen && !gen.done && gen.socketId === socket.id) assignFotoGenerator(lobby, lobby.trial);

    if (lobby.players.size === 0) {
      clearActiveTimer(lobby);
      lobbies.delete(lobby.code);
      lobby.trial = null; // ferma i setTimeout ancora in coda
      lobby.match = null;
      return;
    }

    if (lobby.hostId === socket.id) {
      lobby.hostId = lobby.players.keys().next().value;
      broadcastSettings(lobby);
    }

    // Il round si interrompe solo se chi esce serve ancora: l'imputato prima del
    // verdetto, l'accusatore finché non ha depositato l'accusa.
    const perso = lobby.trial && !lobby.trial.revealed
      && (lobby.trial.imputatoId === socket.id
        || (lobby.trial.accusatoreId === socket.id && lobby.activePhase === 'accusa'));
    if (perso) {
      clearActiveTimer(lobby);
      lobby.trial = null;
      io.to(lobby.code).emit(EVENTS.ERROR, {
        message: 'Il round è stato interrotto perché un partecipante chiave si è disconnesso: si passa al prossimo.',
      });
      if (lobby.players.size < LIMITS.minPlayersFloor) {
        lobby.match = null;
        lobby.state = 'lobby';
        io.to(lobby.code).emit(EVENTS.LOBBY_RETURN, {
          code: lobby.code,
          players: playersArray(lobby),
          settings: { ...lobby.settings, hostId: lobby.hostId },
        });
      } else if (lobby.match) {
        lobby.match.roundIndex += 1;
        setTimeout(() => startRound(lobby), TIMERS.nextRoundDelayMs);
      }
    } else if (lobby.trial && lobby.activePhase === 'imprevisto'
      && lobby.trial.imprevisto && lobby.trial.imprevisto.cronistaId === socket.id
      && !lobby.trial.imprevisto.testo) {
      // il cronista è sparito: la notizia non viene pubblicata, si vota comunque
      clearActiveTimer(lobby);
      const trial = lobby.trial;
      trial.imprevisto = null;
      startVotingPhase(lobby, trial);
    } else if (lobby.trial && lobby.activePhase === 'voto') {
      if (lobby.trial.votes.size >= jurySize(lobby)) finalizeVoting(lobby);
    } else if (lobby.state === 'rematch_vote' && lobby.rematchVotes && lobby.rematchVotes.size >= lobby.players.size) {
      finalizeRematch(lobby);
    }

    cancelCountdownIfNeeded(lobby);
    broadcastPlayers(lobby);
  }

  // Avvolge ogni handler in un try/catch: se qualcosa va storto (input
  // inatteso, stato incoerente, bug non previsto) l'errore resta isolato
  // a quella singola azione invece di far cadere l'intero processo Node
  // (che disconnetterebbe TUTTI i giocatori di TUTTE le lobby).
  function safe(socket, label, fn) {
    return (...args) => {
      try {
        const lobby = currentLobby(socket);
        if (lobby) lobby.lastActivity = Date.now();
        // Il payload deve essere un oggetto semplice: null, stringhe, array o
        // numeri diventano {} (i default dei parametri coprono solo undefined).
        const first = args[0];
        if (first === null || typeof first !== 'object' || Array.isArray(first)) args[0] = {};
        fn(...args);
      } catch (err) {
        console.error(`[The Judgement] Errore gestendo '${label}':`, err);
        sendError(socket, 'Si è verificato un problema imprevisto. Riprova.');
      }
    };
  }

  function attach(socket) {
    socket.on(EVENTS.LOBBY_CREATE, safe(socket, EVENTS.LOBBY_CREATE, (payload) => handleCreate(socket, payload)));
    socket.on(EVENTS.LOBBY_JOIN, safe(socket, EVENTS.LOBBY_JOIN, (payload) => handleJoin(socket, payload)));
    socket.on(EVENTS.LOBBY_LIST_PUBLIC, safe(socket, EVENTS.LOBBY_LIST_PUBLIC, () => handleListPublic(socket)));
    socket.on(EVENTS.LOBBY_SETTINGS_UPDATE, safe(socket, EVENTS.LOBBY_SETTINGS_UPDATE, (payload) => handleSettingsUpdate(socket, payload)));
    socket.on(EVENTS.LOBBY_START_NOW, safe(socket, EVENTS.LOBBY_START_NOW, () => handleStartNow(socket)));
    socket.on(EVENTS.LOBBY_PAUSE_TOGGLE, safe(socket, EVENTS.LOBBY_PAUSE_TOGGLE, () => handlePauseToggle(socket)));
    socket.on(EVENTS.ACCUSA_SUBMIT, safe(socket, EVENTS.ACCUSA_SUBMIT, (payload) => handleAccusaSubmit(socket, payload)));
    socket.on('accusa:bozza', safe(socket, 'accusa:bozza', (payload) => {
      const lobby = currentLobby(socket);
      riceviBozza(lobby, socket.id, payload, (testo) => prefetchFoto(lobby, lobby.trial, testo));
    }));
    socket.on(EVENTS.DIFESA_SUBMIT, safe(socket, EVENTS.DIFESA_SUBMIT, (payload) => handleDifesaSubmit(socket, payload)));
    socket.on(EVENTS.IMPREVISTO_GIORNALISTA_SUBMIT, safe(socket, EVENTS.IMPREVISTO_GIORNALISTA_SUBMIT, (payload) => handleGiornalistaSubmit(socket, payload)));
    socket.on(EVENTS.TRIAL_FOTO_RESULT, safe(socket, EVENTS.TRIAL_FOTO_RESULT, (payload) => handleFotoResult(socket, payload)));
    socket.on(EVENTS.VOTO_CAST, safe(socket, EVENTS.VOTO_CAST, (payload) => handleVotoCast(socket, payload)));
    socket.on(EVENTS.REMATCH_CAST, safe(socket, EVENTS.REMATCH_CAST, (payload) => handleRematchCast(socket, payload)));
    socket.on('disconnect', safe(socket, 'disconnect', () => handleDisconnect(socket)));
  }

  // ---------------------------------------------------------------------
  // Pulizia periodica: lobby inattive e contatori scaduti
  // ---------------------------------------------------------------------

  function closeLobby(lobby, message) {
    clearActiveTimer(lobby);
    lobbies.delete(lobby.code); // prima di disconnettere: handleDisconnect non trova più la lobby
    io.to(lobby.code).emit(EVENTS.ERROR, { message });
    for (const id of [...lobby.players.keys()]) {
      const s = io.sockets.sockets.get(id);
      if (s) {
        s.data.lobbyCode = null;
        s.leave(lobby.code);
        s.disconnect(true);
      }
    }
    lobby.players.clear();
    lobby.trial = null;
    lobby.match = null;
  }

  function sweep() {
    const now = Date.now();
    for (const lobby of [...lobbies.values()]) {
      if (now - lobby.lastActivity > LIMITS.lobbyInactivityCloseMs) {
        closeLobby(lobby, 'Il tribunale è stato chiuso per inattività.');
      }
    }
    for (const [ip, e] of joinFailures) {
      if (now >= e.resetAt) joinFailures.delete(ip);
    }
  }

  const sweeper = setInterval(sweep, 60 * 1000);
  sweeper.unref(); // non tiene in vita il processo

  return { attach, lobbies, sweep };
}

module.exports = { createLobbyManager };
