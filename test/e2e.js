// Test end-to-end del game loop: pre-lobby -> countdown -> round a
// rotazione -> verdetto -> fine partita -> voto rivincita -> nuova partita.
// Uso: npm test

process.env.PORT = process.env.TEST_PORT || '3999';
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const server = spawn('node', ['server.js'], { cwd: ROOT, env: process.env, stdio: 'inherit' });

let exited = false;
function finish(code) {
  if (exited) return;
  exited = true;
  server.kill();
  process.exit(code);
}

setTimeout(() => {
  const { EVENTS } = require(path.join(ROOT, 'src/config'));
  const url = `http://localhost:${process.env.PORT}`;

  const a = io(url, { transports: ['websocket'] });
  const b = io(url, { transports: ['websocket'], autoConnect: false });

  const seen = { countdown: false, matchStarted: false, roundsFinished: 0, matchEnded: false, secondMatchStarted: false };
  let imputatoSocket = null;

  function log(...args) { console.log('[test]', ...args); }

  a.on('connect', () => a.emit(EVENTS.LOBBY_CREATE, { nickname: 'Mario', pubblica: true }));

  a.on(EVENTS.LOBBY_JOINED, (d) => {
    log('lobby creata', d.code);
    // soglia bassa e timer rapidi per velocizzare il test
    a.emit(EVENTS.LOBBY_SETTINGS_UPDATE, {
      minPlayers: 2, countdownSeconds: 1, accusaTurnoSeconds: 15,
      difesaSeconds: 15, votoSeconds: 10, verdictSeconds: 3, matchEndSeconds: 3,
      rivinctaSeconds: 5,
    });
    b.on('connect', () => b.emit(EVENTS.LOBBY_JOIN, { nickname: 'Luigi', code: d.code }));
    b.connect();
  });

  a.on(EVENTS.LOBBY_COUNTDOWN_START, () => { seen.countdown = true; log('countdown avviato'); });

  a.on(EVENTS.MATCH_STARTED, (d) => {
    if (!seen.matchStarted) { seen.matchStarted = true; log('prima partita avviata, round totali:', d.totalRounds); }
    else if (d.matchNumber === 2) { seen.secondMatchStarted = true; log('SECONDA partita avviata dopo il voto rivincita!'); }
  });

  a.on(EVENTS.REMATCH_PHASE, () => {
    log('fase di voto rivincita aperta, voto sì per entrambi');
    a.emit(EVENTS.REMATCH_CAST, { vuole: 'si' });
    b.emit(EVENTS.REMATCH_CAST, { vuole: 'si' });
  });

  function bindTurn(sock) {
    sock.on(EVENTS.ROUND_YOUR_TURN, (d) => {
      setTimeout(() => sock.emit(EVENTS.ACCUSA_SUBMIT, { text: 'Ha rubato la pizza dal frigo condiviso.' }), 50);
    });
  }
  bindTurn(a);
  bindTurn(b);

  a.on(EVENTS.TRIAL_STARTED, (d) => {
    imputatoSocket = d.imputato === 'Mario' ? a : b;
    setTimeout(() => imputatoSocket.emit(EVENTS.DIFESA_SUBMIT, { text: 'Ero al lavoro, ho testimoni.' }), 50);
  });

  a.on(EVENTS.TRIAL_VOTING_PHASE, () => { if (imputatoSocket !== a) a.emit(EVENTS.VOTO_CAST, { decisione: 'assolvi' }); });
  b.on(EVENTS.TRIAL_VOTING_PHASE, () => { if (imputatoSocket !== b) b.emit(EVENTS.VOTO_CAST, { decisione: 'assolvi' }); });

  b.on(EVENTS.TRIAL_VERDICT, (d) => {
    if (seen.roundsFinished < 2) { seen.roundsFinished += 1; log('verdetto round', seen.roundsFinished, '->', d.esitoFinale); }
  });

  b.on(EVENTS.MATCH_ENDED, (d) => {
    seen.matchEnded = true;
    log('prima partita finita, classifica:', JSON.stringify(d.scoreboard), '- attendo il riavvio automatico...');
  });

  b.on(EVENTS.ROUND_YOUR_TURN, () => {
    // primo round della seconda partita: se arriviamo qui con secondMatchStarted true, il ciclo infinito funziona
    if (seen.secondMatchStarted) {
      console.log('\nRisultato test:', 'PASS', JSON.stringify(seen));
      finish(0);
    }
  });
  a.on(EVENTS.ROUND_YOUR_TURN, () => {
    if (seen.secondMatchStarted) {
      console.log('\nRisultato test:', 'PASS', JSON.stringify(seen));
      finish(0);
    }
  });

  a.on(EVENTS.ERROR, (d) => log('ERRORE server:', d.message));
  b.on(EVENTS.ERROR, (d) => log('ERRORE server:', d.message));
}, 800);

setTimeout(() => { console.error('TIMEOUT: il flusso di test non si è concluso in tempo.'); finish(1); }, 30000);
