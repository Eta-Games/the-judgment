// Astrae la connessione multiplayer: se l'utente indica un indirizzo server,
// prova a usare il vero Socket.IO; altrimenti (o se la connessione fallisce)
// usa il server finto locale, così la UI è sempre testabile.

const JudgementSocket = (() => {
  let backend = null;
  let mode = 'none'; // 'real' | 'mock'
  let myId = null;
  let clockOffset = 0;      // orologio del server meno orologio locale (ms)
  let syncTimer = null;
  let generation = 0;       // scarta le connessioni superate da un nuovo tentativo
  const handlers = [];      // ascoltatori della UI, riagganciati a ogni nuova connessione
  let scriptWaiters = null;

  const now = () => Date.now() + clockOffset;

  function setBackend(next) {
    if (backend && backend.close) backend.close();
    backend = next;
    handlers.forEach(([event, cb]) => backend.on(event, cb));
  }

  // Tre campioni, vale quello col giro più rapido (il più preciso).
  function syncClock(socket, onPing) {
    let best = Infinity;
    let left = 3;
    (function sample() {
      const t0 = Date.now();
      socket.timeout(3000).emit(JUDGEMENT_CONFIG.EVENTS.TIME_SYNC, (err, serverNow) => {
        if (err) return; // server vecchio o rete ferma: resta l'offset attuale
        const rtt = Date.now() - t0;
        if (rtt < best) { best = rtt; clockOffset = serverNow + rtt / 2 - Date.now(); }
        left -= 1;
        if (left > 0) sample();
        else onPing(best);
      });
    })();
  }

  function loadSocketIoScript(callback) {
    if (window.io) return callback();
    if (scriptWaiters) return scriptWaiters.push(callback);
    scriptWaiters = [callback];
    const done = (failed) => {
      const waiting = scriptWaiters;
      scriptWaiters = null;
      waiting.forEach((cb) => cb(failed));
    };
    const script = document.createElement('script');
    script.src = 'https://cdn.socket.io/4.7.5/socket.io.min.js';
    script.onload = () => done();
    script.onerror = () => {
      console.warn('Impossibile caricare Socket.IO, passo alla modalità demo');
      script.remove();
      done(true);
    };
    document.head.appendChild(script);
  }

  function connect({ serverUrl, nickname, joinCode, pubblica, onStatusChange }) {
    const mine = ++generation;
    clearInterval(syncTimer);

    function useMock(label) {
      mode = 'mock';
      myId = 'me';
      clockOffset = 0;
      onStatusChange(label);
      setBackend(createMockServer());
      backend.connect(nickname);
    }

    if (!serverUrl) return useMock('demo locale');

    loadSocketIoScript((failed) => {
      if (mine !== generation) return;
      if (failed || !window.io) return useMock('demo locale (server non raggiungibile)');
      mode = 'real';
      const E = JUDGEMENT_CONFIG.EVENTS;
      const socket = window.io(serverUrl, { transports: ['websocket', 'polling'], reconnectionAttempts: 10, reconnectionDelay: 500, reconnectionDelayMax: 2000 });
      setBackend({
        on: (event, cb) => socket.on(event, cb),
        emit: (event, payload) => socket.emit(event, payload),
        close: () => { socket.off(); socket.disconnect(); },
      });

      let lobbyCode = null;
      let rejoining = false;
      const measure = () => syncClock(socket, (ping) => onStatusChange(`connesso · ${ping} ms`));
      socket.on(E.LOBBY_JOINED, ({ code }) => { lobbyCode = code; rejoining = false; });
      socket.on(E.ERROR, () => {
        if (!rejoining) return;
        rejoining = false;
        lobbyCode = null;
        UI.showView('home');
      });
      socket.on('connect', () => {
        myId = socket.id;
        onStatusChange('connesso');
        measure();
        clearInterval(syncTimer);
        syncTimer = setInterval(measure, 30000);
        // Dopo una caduta di rete si rientra nella stessa lobby: prima ne
        // veniva creata una nuova, lasciando gli altri da soli.
        if (lobbyCode) { rejoining = true; socket.emit(E.LOBBY_JOIN, { nickname, code: lobbyCode }); }
        else if (joinCode) socket.emit(E.LOBBY_JOIN, { nickname, code: joinCode });
        else socket.emit(E.LOBBY_CREATE, { nickname, pubblica: !!pubblica });
      });
      socket.on('connect_error', () => onStatusChange('errore di connessione'));

      // Foto-prova: il server misura il ping con questo "ping applicativo" (il
      // primo che risponde è il più veloce) e al più veloce chiede di generare
      // l'immagine con Perchance; l'URL torna al server, che lo manda a tutti.
      PerchanceImage.warmUp();
      socket.on(E.TRIAL_FOTO_PREPARE, () => PerchanceImage.warmUp(true));
      socket.on(E.NET_PING, (ack) => { if (typeof ack === 'function') ack(); });
      socket.on(E.TRIAL_FOTO_GENERATE, ({ token, prompt, negativePrompt, seed }) => {
        PerchanceImage.generate({ prompt, negativePrompt, seed })
          .then((imageUrl) => socket.emit(E.TRIAL_FOTO_RESULT, { token, imageUrl }))
          .catch((err) => {
            console.warn('[perchance] generazione fallita:', err.message);
            socket.emit(E.TRIAL_FOTO_RESULT, { token, failed: true });
          });
      });
      socket.on('disconnect', () => onStatusChange('disconnesso'));
    });
  }

  // Verifica rapidamente che il server HTTP sia raggiungibile (anche
  // prima di aprire una connessione Socket.IO), usando l'endpoint /health.
  // Ritorna una Promise che risolve sempre con: { online, latency, message, data?, error? }.
  function checkServerStatus(serverUrl, timeoutMs = 5000) {
    if (!serverUrl) {
      return Promise.resolve({ online: true, latency: 0, message: 'Modalità demo locale' });
    }
    const url = serverUrl.replace(/\/$/, '') + '/health';
    const start = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    return fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal, mode: 'cors' })
      .then(async (res) => {
        clearTimeout(timer);
        const latency = Math.round(performance.now() - start);
        if (!res.ok) {
          return { online: false, latency, message: 'Server non raggiungibile (HTTP ' + res.status + ')', error: 'HTTP ' + res.status };
        }
        const data = await res.json().catch(() => null);
        return {
          online: true,
          latency,
          message: (data && data.name ? data.name : 'Server') + ' online (' + latency + 'ms)',
          data,
        };
      })
      .catch((err) => {
        clearTimeout(timer);
        return {
          online: false,
          latency: 0,
          message: 'Server non raggiungibile: ' + (err.message || 'errore di rete'),
          error: err.message,
        };
      });
  }

  // Richiede l'elenco delle lobby pubbliche attive (usata prima ancora di
  // essere entrati in una lobby, quindi passa da un canale a parte).
  function requestPublicLobbies({ serverUrl, onResult }) {
    if (!serverUrl) {
      const tmp = createMockServer();
      tmp.on(JUDGEMENT_CONFIG.EVENTS.LOBBY_LIST_RESULT, ({ lobbies }) => onResult(lobbies));
      tmp.emit(JUDGEMENT_CONFIG.EVENTS.LOBBY_LIST_PUBLIC, {});
      return;
    }
    loadSocketIoScript((failed) => {
      if (failed || !window.io) return onResult([]);
      const socket = window.io(serverUrl, { transports: ['websocket', 'polling'], reconnectionAttempts: 2 });
      socket.on('connect', () => socket.emit(JUDGEMENT_CONFIG.EVENTS.LOBBY_LIST_PUBLIC, {}));
      socket.on(JUDGEMENT_CONFIG.EVENTS.LOBBY_LIST_RESULT, ({ lobbies }) => { onResult(lobbies); socket.disconnect(); });
      socket.on('connect_error', () => onResult([]));
    });
  }


  function on(event, cb) {
    handlers.push([event, cb]);
    if (backend) backend.on(event, cb);
  }

  function emit(event, payload) {
    if (backend) backend.emit(event, payload);
  }

  function getMode() { return mode; }
  function getMyId() { return myId; }

  // La libreria si scarica subito, non al primo clic.
  loadSocketIoScript(() => {});

  return { now, connect, on, emit, getMode, getMyId, requestPublicLobbies, checkServerStatus };

})();
