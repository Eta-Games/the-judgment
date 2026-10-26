# The Judgement — server

Backend multiplayer per **The Judgement**, compatibile 1:1 con il contratto
eventi definito in `the-judgement-client/js/config.js`. Il client (statico,
per GitHub Pages) resta invariato: basta inserire l'indirizzo di questo
server nel campo "server" della home.

## Struttura

```
server.js              entry point: Express + Socket.IO
src/
  config.js             EVENTS, TIMERS, LIMITS (allineati al client)
  lobbyManager.js        stato di gioco: lobby, turni, timer, verdetto
  groqJudge.js            giudice AI via API Groq
  utils.js                codici lobby, sanitizzazione, rate limiting
test/
  e2e.js                 test automatico dell'intero flusso di gioco
deploy/
  deploy.sh               installer per Arch Linux + Tailscale Funnel
  systemd/                 template del servizio systemd (con hardening)
```

## Avvio in locale (sviluppo)

```bash
cp .env.example .env      # poi inserisci la tua GROQ_API_KEY
npm install
npm start                 # oppure: npm run dev (restart automatico)
```

Il server ascolta di default su `http://localhost:3000`. Nel client, lascia
il campo "server" vuoto per la demo locale, oppure inserisci
`http://localhost:3000` per collegarti a questo backend reale.

## Test end-to-end

```bash
npm test
```

Simula due giocatori con `socket.io-client`: crea lobby, invia un'accusa,
scrive una difesa, vota, e verifica che il giudice AI produca un verdetto
(usa un verdetto di fallback locale se `GROQ_API_KEY` non è impostata, senza
bisogno di rete esterna).

## Come funziona il game loop

1. **Pre-lobby**: i giocatori entrano, l'host può regolare "giocatori minimi"
   e "secondi di attesa" (`lobby:settings_update`). Quando si raggiunge la
   soglia parte un countdown automatico (annullato se qualcuno esce e si
   scende sotto soglia); l'host può anche avviare subito.
2. **Partita**: l'ordine dei round è casuale ma ogni giocatore viene accusato
   **esattamente una volta** a partita. Ad ogni round, il server sceglie a
   caso anche l'accusatore (chiunque tranne l'imputato di turno) e gli manda
   un evento privato (`round:your_turn`): solo lui vede il form per scrivere
   l'accusa. **L'identità dell'accusatore non viene mai comunicata agli
   altri**, nemmeno all'imputato.
3. **Fine partita**: quando tutti sono stati accusati una volta, il server
   manda `match:ended` con la classifica cumulativa (una colonna per ogni
   partita giocata in questa lobby) e apre un voto per la rivincita
   (`rematch:vote_start`, maggioranza semplice, timeout configurato in
   `TIMERS.rematchVote`).
4. **Rivincita o chiusura**: se la maggioranza vota sì, riparte subito una
   nuova partita mantenendo la classifica. Altrimenti la lobby resta aperta
   ma si autodistrugge dopo `TIMERS.lobbyInactivityCloseMs` di inattività.

## Come funziona il giudice AI (Groq)

`src/groqJudge.js` chiama l'endpoint `POST /openai/v1/chat/completions` di
Groq con un prompt che chiede un JSON `{"votoAI": "assolvi"|"condanna",
"motivazioneAI": "..."}`. Se la chiave manca, la chiamata fallisce, va in
timeout o la risposta non è JSON valido, il server ricade su un verdetto
neutro generato localmente: il processo si conclude comunque, non resta mai
bloccato in attesa dell'AI.

Il modello è configurabile via `GROQ_MODEL` in `.env`: controlla
https://console.groq.com/docs/models per l'elenco aggiornato dei modelli
disponibili, dato che Groq li aggiorna periodicamente.

## Autorità sulle regole di gioco

Il server è l'unica fonte di verità: assegna l'imputato a caso tra i
giocatori diversi dall'accusatore, gestisce i timer di difesa (90s) e voto
(30s) definiti in `src/config.js`, ignora voti doppi o fuori fase, e calcola
`esitoFinale` (già usato per una eventuale evoluzione del client). Il client
attuale calcola comunque in locale lo stesso esito per compatibilità con la
UI esistente — vedi il commento in `app.js` del client.

## Sicurezza / anti-abuso incluse

- Sanitizzazione e limiti di lunghezza su nickname, accuse e difese.
- Rate limiting per socket sulle azioni di invio (accusa/difesa).
- Solo l'imputato può inviare la difesa; solo i giurati (non l'imputato)
  possono votare; un voto per giocatore per round.
- CORS/Socket.IO ristretti a `ALLOWED_ORIGIN` (da impostare col dominio del
  tuo GitHub Pages in produzione — evita `*`).
- Header di sicurezza di base via `helmet`.
- Il servizio systemd gira con un utente dedicato non privilegiato
  (`judgement`), con codice in sola lettura e sandbox systemd (`ProtectSystem=strict`, ecc.).
- Dietro Tailscale Funnel il server ascolta solo su `127.0.0.1` (`HOST`): nessuna
  porta esposta in LAN né sul router.

## Espandibilità

- `lobbyManager.js` è isolato dal trasporto (Socket.IO) tramite `attach()`:
  puoi aggiungere altri canali (es. REST admin, metriche) senza toccare la
  logica di gioco.
- `groqJudge.js` espone una singola funzione `judge()`: puoi sostituire il
  provider AI o aggiungere un secondo giudice senza toccare `lobbyManager.js`.
- Aggiungere persistenza (storico processi) richiede solo di leggere/scrivere
  in `revealVerdict()` senza cambiare il contratto eventi col client.

## Deploy su Arch Linux con Tailscale Funnel

Vedi `deploy/README.md` per i dettagli. In breve, sul server:

```bash
sudo bash deploy/deploy.sh install
```

L'installer installa Node.js, Tailscale e il resto con `pacman`, crea un utente di
sistema dedicato e un servizio systemd (riavvio automatico), poi pubblica il
server con **Tailscale Funnel** su un indirizzo HTTPS fisso del tipo
`https://<nodo>.<tailnet>.ts.net:8443`. Nessuna porta da aprire sul router,
funziona anche dietro CG-NAT, e convive con eventuali Funnel che hai già (usa
una porta libera tra 443/8443/10000). Debian/Ubuntu restano supportati come
ripiego.

## Immagini (Perchance)

L'API immagini di Perchance è un'API **da browser** (iframe + `postMessage`, senza
chiavi): non si può chiamare da Node. Quindi la foto-prova funziona così, con
`IMAGE_PROVIDER=perchance` (default):

1. Dopo l'accusa Lia scrive la scena (italiano per i giocatori, inglese per il generatore).
2. Il server manda un ping (`net:ping`, con ack) a tutti i giocatori: il **primo a
   rispondere**, cioè quello con la latenza più bassa, riceve `trial:foto_generate`
   con il prompt.
3. Il suo browser genera l'immagine e risponde con `trial:foto_result { token, imageUrl }`.
4. Il server controlla l'URL (solo `https` e host in `PERCHANCE_IMAGE_HOSTS`, default
   `uploads.dev,perchance.org`) e lo manda a tutti (`trial:imprevisto_foto_preload`, poi
   `trial:imprevisto_reveal` e `trial:verdict`): tutti vedono la **stessa** foto.
5. Se il giocatore scelto fallisce, esce o non risponde entro 50 s si passa al
   successivo (max 3 tentativi); se nessuno ce la fa, resta solo il testo.

Se l'immagine non appare, guarda i log del server: se dice "URL immagine rifiutato:
host 'xyz'", aggiungi quell'host a `PERCHANCE_IMAGE_HOSTS`. Lato client i dettagli
dell'API sono in `js/perchance.js` (da verificare, vedi il commento in cima).

Il prompt di Lia (`FOTO_SYSTEM_PROMPT` in `src/groqJudge.js`) non ha più restrizioni
sui contenuti (nudità e violenza incluse) tranne una: mai minorenni in contesti
sessuali, nudi o di pericolo.

## Sicurezza (cosa è protetto)

- Origine WebSocket controllata (`ALLOWED_ORIGIN`), non solo CORS.
- Limiti: connessioni totali e per IP, lobby totali e per IP, eventi per
  secondo per socket, tentativi di ingresso sbagliati per IP (anti brute-force
  dei codici, generati con `crypto`), messaggi max 16 KB.
- Nomi unici per lobby, testo ripulito da caratteri invisibili/bidi e tag.
- Prompt injection: testi dei giocatori delimitati e dichiarati "non fidati"
  nei prompt dell'AI. Non è una garanzia assoluta, ma riduce molto i trucchi.
- Nessun dettaglio tecnico (chiave mancante, errori API) arriva ai giocatori.
- Lobby inattive chiuse dopo `LOBBY_INACTIVITY_MINUTES` (default 30).
- Servizio systemd sandboxed, codice in sola lettura, `.env` `640`.

Test senza rete: `npm run test:logic` (poi `npm test` per quello end-to-end).
Dopo il primo `npm install` fai il commit di `package-lock.json`: l'installer
lo usa con `npm ci` per versioni bloccate.
