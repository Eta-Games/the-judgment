// Test della logica di gioco e delle protezioni, SENZA rete e senza
// socket.io: usa un "io" finto in memoria. Uso: npm run test:logic
//
// Copre: sanitizzazione, nomi unici, anti brute-force dei codici, tetti per
// IP, voti di chi esce, verdetti "orfani", chiusura lobby inattive, provider
// immagini.

process.env.IMAGE_PROVIDER = 'perchance';
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { EVENTS, TIMERS, LIMITS, SERVER } = require(path.join(ROOT, 'src/config'));
const utils = require(path.join(ROOT, 'src/utils'));
const groqJudge = require(path.join(ROOT, 'src/groqJudge'));
const { createLobbyManager } = require(path.join(ROOT, 'src/lobbyManager'));
const { prepareEvidenceImage } = require(path.join(ROOT, 'src/imageGen'));

// Timer veloci per i test
Object.assign(TIMERS, { postDifesaDelayMs: 5, postImprevistoDelayMs: 5, aiJudgingDelayMs: 5, nextRoundDelayMs: 20, imprevistoChance: 0 });

// ---------- io / socket finti ----------
function createFakeIo() {
  const sockets = new Map();
  const io = {
    sockets: { sockets },
    to(room) {
      return {
        emit(event, data) {
          for (const s of sockets.values()) if (s.rooms.has(room)) s.received.push({ event, data });
        },
      };
    },
  };
  return io;
}
let nextId = 1;
function createSocket(io, ip = '1.1.1.1') {
  const id = 's' + nextId++;
  const handlers = {};
  const s = {
    id, data: { ip }, rooms: new Set([id]), received: [], handlers, disconnected: false,
    join(r) { s.rooms.add(r); },
    leave(r) { s.rooms.delete(r); },
    emit(event, data) { s.received.push({ event, data }); },
    on(event, fn) { handlers[event] = fn; },
    send(event, payload) { handlers[event](payload); },
    pingDelay: null, // ms di risposta al ping; null = non risponde
    timeout() {
      return { emit(event, cb) {
        if (s.pingDelay == null) return setTimeout(() => cb(new Error('timeout')), 40);
        return setTimeout(() => cb(null), s.pingDelay);
      } };
    },
    disconnect() { if (s.disconnected) return; s.disconnected = true; if (handlers.disconnect) handlers.disconnect(); },
    last(event) { return [...s.received].reverse().find((m) => m.event === event); },
    all(event) { return s.received.filter((m) => m.event === event); },
  };
  io.sockets.sockets.set(id, s);
  return s;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; }
}

function setup() {
  const io = createFakeIo();
  const lm = createLobbyManager(io);
  const mk = (ip) => { const s = createSocket(io, ip); lm.attach(s); return s; };
  return { io, lm, mk };
}

// Avvia una lobby con N giocatori e porta il processo alla fase di voto.
async function toVoting(n, opts = {}) {
  const { io, lm, mk } = setup();
  const players = [];
  for (let i = 0; i < n; i++) players.push(mk('2.2.2.' + i));
  players[0].send(EVENTS.LOBBY_CREATE, { nickname: 'P0' });
  const code = players[0].last(EVENTS.LOBBY_JOINED).data.code;
  for (let i = 1; i < n; i++) players[i].send(EVENTS.LOBBY_JOIN, { nickname: 'P' + i, code });
  players[0].send(EVENTS.LOBBY_SETTINGS_UPDATE, { minPlayers: 50 }); // niente countdown automatico
  if (opts.pings) players.forEach((p, i) => { p.pingDelay = opts.pings[i]; });
  const realRandom = Math.random;
  if (opts.forceFoto) { TIMERS.imprevistoChance = 1; Math.random = () => 0; }
  players[0].send(EVENTS.LOBBY_START_NOW);
  Math.random = realRandom; TIMERS.imprevistoChance = 0;
  const accuser = players.find((p) => p.last(EVENTS.ROUND_YOUR_TURN));
  accuser.send(EVENTS.ACCUSA_SUBMIT, { text: 'Ha rubato la pizza.' });
  const imputatoName = players[0].last(EVENTS.TRIAL_STARTED).data.imputato;
  const imputato = players.find((p) => lm.lobbies.get(code).players.get(p.id).nome === imputatoName);
  if (opts.beforeDefense) await opts.beforeDefense({ players, lobby: lm.lobbies.get(code), imputato, accuser });
  imputato.send(EVENTS.DIFESA_SUBMIT, { text: 'Ero al cinema con tre testimoni e lo scontrino.' });
  await wait(opts.afterDefenseWait || 40);
  assert.ok(players[0].last(EVENTS.TRIAL_VOTING_PHASE), 'fase di voto non partita');
  return { io, lm, players, code, imputato, accuser, lobby: lm.lobbies.get(code) };
}

(async () => {
  console.log('utils');
  await test('sanitizeText toglie tag, bidi e zero-width', () => {
    const out = utils.sanitizeText('ciao <b>mondo</b>\u202E\u200B!', 100);
    assert.strictEqual(out, 'ciao mondo!');
  });
  await test('sanitizeText taglia per caratteri, non a metà emoji', () => {
    const out = utils.sanitizeText('😀😀😀😀', 3);
    assert.strictEqual(Array.from(out).length, 3);
    assert.ok(!/[\uD800-\uDBFF]$/.test(out));
  });
  await test('sanitizeNickname su una riga e vuoto -> null', () => {
    assert.strictEqual(utils.sanitizeNickname('Ma\nrio'), 'Ma rio');
    assert.strictEqual(utils.sanitizeNickname('<i></i>  '), null);
  });
  await test('clientIp: X-Forwarded-For creduto solo da loopback, ultimo valore', () => {
    const viaProxy = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } };
    assert.strictEqual(utils.clientIp(viaProxy), '203.0.113.9');
    const spoof = { socket: { remoteAddress: '198.51.100.7' }, headers: { 'x-forwarded-for': '1.2.3.4' } };
    assert.strictEqual(utils.clientIp(spoof), '198.51.100.7');
    const junk = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': 'non-un-ip' } };
    assert.strictEqual(utils.clientIp(junk), '127.0.0.1');
  });
  await test('event guard: scarta le raffiche e poi espelle', () => {
    const g = utils.createEventGuard({ capacity: 3, refillPerSec: 0, maxDrops: 2 });
    assert.deepStrictEqual([g(), g(), g(), g(), g(), g()], ['ok', 'ok', 'ok', 'drop', 'drop', 'kick']);
  });
  await test('codici lobby: 6 caratteri dall\'alfabeto sicuro', () => {
    const code = utils.generateCode(new Map());
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  });

  console.log('lobby');
  await test('payload non oggetto (null, stringa, array) non manda in crash', () => {
    const { mk } = setup();
    const s = mk();
    s.send(EVENTS.LOBBY_CREATE, null);
    s.send(EVENTS.LOBBY_CREATE, 'ciao');
    s.send(EVENTS.LOBBY_JOIN, [1, 2]);
    assert.ok(s.last(EVENTS.ERROR));
  });
  await test('nomi unici (anche con maiuscole/forme Unicode diverse)', () => {
    const { mk } = setup();
    const a = mk(); const b = mk();
    a.send(EVENTS.LOBBY_CREATE, { nickname: 'Mario' });
    const code = a.last(EVENTS.LOBBY_JOINED).data.code;
    b.send(EVENTS.LOBBY_JOIN, { nickname: ' mARIO ', code });
    assert.match(b.last(EVENTS.ERROR).data.message, /già un giocatore/);
    assert.ok(!b.last(EVENTS.LOBBY_JOINED));
  });
  await test('brute-force del codice: dopo troppi errori l\'IP è bloccato', () => {
    const { mk } = setup();
    const a = mk('9.9.9.9');
    for (let i = 0; i < LIMITS.joinFailuresMax; i++) a.send(EVENTS.LOBBY_JOIN, { nickname: 'X', code: 'AAAAAA' });
    a.send(EVENTS.LOBBY_JOIN, { nickname: 'X', code: 'AAAAAA' });
    assert.match(a.last(EVENTS.ERROR).data.message, /Troppi tentativi/);
  });
  await test('tetto di lobby per IP', async () => {
    const { mk } = setup();
    const results = [];
    for (let i = 0; i < LIMITS.maxLobbiesPerIp + 1; i++) {
      const s = mk('8.8.8.8');
      s.send(EVENTS.LOBBY_CREATE, { nickname: 'N' + i });
      results.push(!!s.last(EVENTS.LOBBY_JOINED));
    }
    assert.deepStrictEqual(results, [...Array(LIMITS.maxLobbiesPerIp).fill(true), false]);
  });
  await test('voto di chi esce non conta: niente chiusura anticipata del voto', async () => {
    const { players, lobby, imputato, accuser } = await toVoting(4);
    const [leaver, other] = players.filter((p) => p !== imputato && p !== accuser);
    leaver.send(EVENTS.VOTO_CAST, { decisione: 'condanna' });
    leaver.disconnect();
    accuser.send(EVENTS.VOTO_CAST, { decisione: 'condanna' });
    await wait(30);
    assert.strictEqual(accuser.all(EVENTS.TRIAL_AI_JUDGING).length, 0, 'il voto si è chiuso senza aspettare il terzo giurato');
    assert.strictEqual(lobby.trial.votes.size, 1);
  });
  await test('verdetto "orfano": se l\'imputato esce mentre il giudice ragiona, nessun verdetto sul round dopo', async () => {
    const original = groqJudge.judge;
    groqJudge.judge = () => new Promise((r) => setTimeout(() => r({ votoAI: 'condanna', motivazioneAI: 'x' }), 150));
    try {
      const { players, imputato } = await toVoting(3);
      for (const p of players.filter((x) => x !== imputato)) p.send(EVENTS.VOTO_CAST, { decisione: 'condanna' });
      await wait(20); // il giudice sta ragionando
      imputato.disconnect();
      await wait(300); // il giudice risponde, nel frattempo è partito un nuovo round
      const rimasti = players.filter((p) => p !== imputato);
      assert.strictEqual(rimasti.flatMap((p) => p.all(EVENTS.TRIAL_VERDICT)).length, 0, 'verdetto del round vecchio mostrato nel nuovo');
    } finally { groqJudge.judge = original; }
  });
  await test('lobby inattive vengono chiuse e i giocatori scollegati', () => {
    const { lm, mk } = setup();
    const a = mk();
    a.send(EVENTS.LOBBY_CREATE, { nickname: 'Solo' });
    const lobby = [...lm.lobbies.values()][0];
    lobby.lastActivity = Date.now() - LIMITS.lobbyInactivityCloseMs - 1000;
    lm.sweep();
    assert.strictEqual(lm.lobbies.size, 0);
    assert.ok(a.disconnected);
    assert.strictEqual(a.data.lobbyCode, null);
  });
  await test('il verdetto non rivela dettagli tecnici se Groq non è configurata', async () => {
    const saved = SERVER.groqApiKey; SERVER.groqApiKey = '';
    try {
      const r = await groqJudge.judge({ accusa: 'a', difesa: 'b', votiGiuria: [] });
      assert.ok(!/GROQ|API|chiave|errore/i.test(r.motivazioneAI), r.motivazioneAI);
    } finally { SERVER.groqApiKey = saved; }
  });

  await test('se esce l\'accusatore dopo l\'accusa, il processo continua', async () => {
    const { players, lobby, accuser } = await toVoting(4);
    const trial = lobby.trial;
    accuser.disconnect();
    assert.strictEqual(lobby.trial, trial);
    assert.ok(players.length === 4);
  });

  console.log('foto-prova: un solo generatore');
  const GOOD = 'https://user.uploads.dev/foto.png';
  await test('genera solo il giocatore col ping più basso, poi l\'URL arriva a tutti', async () => {
    SERVER.imageProvider = 'perchance';
    let gen, all;
    const { players } = await toVoting(3, {
      pings: [30, 5, 15], forceFoto: true,
      beforeDefense: async ({ players }) => {
        await wait(80);
        all = players;
        gen = players.filter((p) => p.last(EVENTS.TRIAL_FOTO_GENERATE));
        assert.strictEqual(gen.length, 1, 'deve generare un solo giocatore');
        assert.strictEqual(gen[0], players[1], 'doveva essere quello con il ping minore');
        assert.ok(players[1].last(EVENTS.TRIAL_FOTO_PREPARE), 'il giocatore doveva essere scelto e avvisato a inizio round');
        assert.ok(!players[0].last(EVENTS.TRIAL_FOTO_PREPARE) && !players[2].last(EVENTS.TRIAL_FOTO_PREPARE));
        const job = gen[0].last(EVENTS.TRIAL_FOTO_GENERATE).data;
        assert.ok(job.prompt && job.token);
        players[2].send(EVENTS.TRIAL_FOTO_RESULT, { token: job.token, imageUrl: GOOD }); // impostore
        gen[0].send(EVENTS.TRIAL_FOTO_RESULT, { token: job.token, imageUrl: GOOD });
      },
    });
    for (const p of all) {
      assert.strictEqual(p.last(EVENTS.TRIAL_IMPREVISTO_PRELOAD || EVENTS.TRIAL_IMPREVISTO_FOTO_PRELOAD).data.imageUrl, GOOD);
      const reveal = p.last(EVENTS.TRIAL_IMPREVISTO_REVEAL).data;
      assert.strictEqual(reveal.imageUrl, GOOD);
      assert.ok(!('prompt' in (reveal.image || {})), 'il prompt non va rimandato a tutti');
    }
  });
  await test('URL da host non consentito: scartato, tocca al giocatore successivo', async () => {
    SERVER.imageProvider = 'perchance';
    let players2;
    await toVoting(3, {
      pings: [30, 5, 15], forceFoto: true,
      beforeDefense: async ({ players }) => {
        players2 = players;
        await wait(80);
        const first = players[1].last(EVENTS.TRIAL_FOTO_GENERATE).data;
        players[1].send(EVENTS.TRIAL_FOTO_RESULT, { token: first.token, imageUrl: 'https://evil.example/x.png' });
        await wait(80);
        const second = players[2].last(EVENTS.TRIAL_FOTO_GENERATE);
        assert.ok(second, 'il secondo più veloce doveva ricevere il lavoro');
        assert.ok(!players[0].last(EVENTS.TRIAL_FOTO_GENERATE), 'il più lento non doveva ancora essere coinvolto');
        players[2].send(EVENTS.TRIAL_FOTO_RESULT, { token: second.data.token, imageUrl: GOOD });
      },
    });
    assert.strictEqual(players2[0].last(EVENTS.TRIAL_IMPREVISTO_REVEAL).data.imageUrl, GOOD);
  });
  await test('validateImageUrl: solo https e host consentiti', () => {
    const { validateImageUrl } = require(path.join(ROOT, 'src/imageGen'));
    assert.ok(validateImageUrl('https://user.uploads.dev/a.png'));
    assert.strictEqual(validateImageUrl('http://user.uploads.dev/a.png'), null);
    assert.strictEqual(validateImageUrl('https://uploads.dev.evil.com/a.png'), null);
    assert.strictEqual(validateImageUrl('https://u:p@user.uploads.dev/a.png'), null);
    assert.strictEqual(validateImageUrl('javascript:alert(1)'), null);
  });

  console.log('immagini');
  await test('perchance: il server manda prompt+seed, non genera nulla', async () => {
    SERVER.imageProvider = 'perchance';
    const img = await prepareEvidenceImage('a man under a street lamp');
    assert.strictEqual(img.provider, 'perchance');
    assert.match(img.prompt, /street lamp/);
    assert.ok(Number.isInteger(img.seed) && img.negativePrompt && img.imageUrl === null);
  });
  await test('none: nessuna immagine', async () => {
    SERVER.imageProvider = 'none';
    const img = await prepareEvidenceImage('x');
    assert.strictEqual(img.provider, 'none');
    SERVER.imageProvider = 'perchance';
  });

  console.log(`\n${passed} test passati${process.exitCode ? ', ALCUNI FALLITI' : ''}`);
  process.exit(process.exitCode || 0);
})();
