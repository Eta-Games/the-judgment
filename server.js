const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const { SERVER, LIMITS, EVENTS } = require('./src/config');
const { createLobbyManager } = require('./src/lobbyManager');
const { checkGroq } = require('./src/groqJudge');
const { clientIp, createEventGuard } = require('./src/utils');

const app = express();
app.disable('x-powered-by');
// Dietro Tailscale Funnel (reverse proxy su loopback) l'IP reale del client
// arriva in X-Forwarded-For: ci fidiamo solo del proxy locale.
app.set('trust proxy', 'loopback');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: SERVER.allowAnyOrigin ? true : SERVER.allowedOrigins }));
// Nessun body parser: il server non ha rotte POST, tutto passa da Socket.IO.

// Healthcheck minimo per verificare che il server sia raggiungibile (in
// locale o dall'indirizzo pubblico). Non rivela nulla sul server.
app.get('/health', (req, res) => {
  res.json({ ok: true });
});

app.use((req, res) => res.status(404).end());
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[The Judgement] Errore HTTP:', err);
  res.status(500).end();
});

const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  serveClient: false, // non serviamo il bundle client: il client è su GitHub Pages
  maxHttpBufferSize: 16 * 1024, // i payload di gioco sono piccoli: niente messaggi da 1 MB
  connectTimeout: 10000,
  cors: {
    origin: SERVER.allowAnyOrigin ? true : SERVER.allowedOrigins,
    methods: ['GET', 'POST'],
  },
  // CORS non protegge i WebSocket: l'header Origin va controllato a mano,
  // altrimenti un sito qualsiasi potrebbe far collegare i browser dei suoi
  // visitatori a questo server (cross-site WebSocket hijacking). Le richieste
  // senza Origin (script, test) non sono un attacco da browser e passano.
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    if (!SERVER.allowAnyOrigin && origin && !SERVER.allowedOrigins.includes(origin)) {
      return callback('Origine non consentita', false);
    }
    if (io.engine.clientsCount >= LIMITS.maxConnections) {
      return callback('Server pieno', false);
    }
    return callback(null, true);
  },
});

const lobbyManager = createLobbyManager(io);
const connectionsByIp = new Map();

io.on('connection', (socket) => {
  const ip = clientIp(socket.request);
  socket.data.ip = ip;

  const open = connectionsByIp.get(ip) || 0;
  if (open >= LIMITS.maxConnectionsPerIp) {
    socket.emit(EVENTS.ERROR, { message: 'Troppe connessioni da questo indirizzo.' });
    socket.disconnect(true);
    return;
  }
  connectionsByIp.set(ip, open + 1);
  socket.on('disconnect', () => {
    const left = (connectionsByIp.get(ip) || 1) - 1;
    if (left <= 0) connectionsByIp.delete(ip);
    else connectionsByIp.set(ip, left);
  });

  // Limite generale sugli eventi: chi manda raffiche viene prima ignorato e
  // poi disconnesso.
  const guard = createEventGuard();
  socket.use((packet, next) => {
    const verdict = guard();
    if (verdict === 'ok') return next();
    if (verdict === 'kick') {
      socket.disconnect(true);
      return undefined;
    }
    socket.emit(EVENTS.ERROR, { message: 'Troppi messaggi: rallenta.' });
    return undefined; // pacchetto scartato
  });

  socket.on(EVENTS.TIME_SYNC, (ack) => {
    if (typeof ack === 'function') ack(Date.now());
  });

  lobbyManager.attach(socket);
});

// Reti di sicurezza globali: senza queste, un'eccezione non prevista in
// QUALSIASI punto del codice (anche in una libreria di terze parti) fa
// terminare l'intero processo Node, disconnettendo tutti i giocatori in
// tutte le lobby. Logghiamo l'errore e andiamo avanti: nel peggiore dei
// casi si perde una singola partita, non l'intero server.
process.on('uncaughtException', (err) => {
  console.error('[The Judgement] Eccezione non gestita (il server resta comunque attivo):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[The Judgement] Promise rifiutata senza catch (il server resta comunque attivo):', reason);
});

// Spegnimento pulito: systemd manda SIGTERM su `stop`/`restart`. Chiudiamo
// socket e server HTTP invece di troncare di colpo le connessioni.
function shutdown(signal) {
  console.log(`[The Judgement] ${signal} ricevuto, chiudo il server...`);
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

httpServer.listen(SERVER.port, SERVER.host || undefined, () => {
  const where = SERVER.host ? `${SERVER.host}:${SERVER.port}` : `porta ${SERVER.port}`;
  console.log(`[The Judgement] server in ascolto su ${where} (immagini: ${SERVER.imageProvider})`);
  if (!SERVER.groqApiKey) {
    console.warn('[The Judgement] ATTENZIONE: GROQ_API_KEY non impostata, il giudice AI userà un verdetto di fallback.');
  }
  checkGroq(); // esito nei log: chiave valida? modello esistente? rete raggiungibile?
  if (SERVER.imageProviderInvalid) {
    console.warn(`[The Judgement] IMAGE_PROVIDER '${SERVER.imageProviderInvalid}' non valido: uso 'perchance'.`);
  }
  if (SERVER.production && SERVER.allowAnyOrigin) {
    console.warn("[The Judgement] ATTENZIONE: ALLOWED_ORIGIN=* in produzione. Imposta l'origine del tuo sito (es. https://tuonome.github.io).");
  }
  if (SERVER.production && !SERVER.host) {
    console.warn('[The Judgement] ATTENZIONE: HOST non impostato, il server ascolta su tutte le interfacce. Dietro Funnel usa HOST=127.0.0.1.');
  }
});
