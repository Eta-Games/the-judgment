# Installer del server "The Judgement" per Arch Linux

L'installer configura tutto sul server: dipendenze, utente dedicato, servizio
systemd e accesso da internet tramite **Tailscale Funnel**. Pensato per Arch
Linux e derivate (Manjaro, EndeavourOS, CachyOS…); Debian/Ubuntu funzionano
come ripiego.

## Requisiti

- Arch Linux (o derivata) con systemd e accesso `sudo`.
- Tailscale già connesso al tuo tailnet (`sudo tailscale up`) con **Funnel
  abilitato** per il nodo (admin console: MagicDNS + HTTPS attivi e attributo
  `funnel` consentito). Se hai già un Funnel funzionante sul server, è già tutto a posto.
- Connessione internet in uscita (pacchetti, npm, API Groq).

## Installazione

```bash
cd the-judgement-server        # la cartella con package.json
sudo bash deploy/deploy.sh install
```

Domande (premi invio per i valori proposti): porta locale, modello Groq,
origine CORS (l'URL del tuo GitHub Pages, es. `https://tuonome.github.io`),
chiave Groq (puoi lasciarla vuota e metterla dopo in
`/opt/the-judgement-server/.env`, poi `sudo systemctl restart the-judgement`)
e se vuoi giocare anche in LAN.

Cosa fa, in ordine:

1. **Dipendenze** — `pacman -S --needed nodejs npm rsync curl jq tailscale`.
   Non fa `pacman -Sy` da solo (evita i partial upgrade): se i database sono
   vecchi, esegui prima `sudo pacman -Syu`.
2. **Controllo Tailscale** — verifica che `tailscaled` sia attivo e connesso.
3. **Utente dedicato** — `judgement`, senza login e senza home.
4. **File** — copia in `/opt/the-judgement-server` (cambia con
   `DEPLOY_INSTALL_DIR`), `npm install --omit=dev`. Il codice è di root e sola
   lettura per il servizio; `.env` è `640 root:judgement`.
5. **Servizio systemd** — `the-judgement.service`, con riavvio automatico e
   sandbox (`ProtectSystem=strict`, `PrivateDevices`, niente capability…).
6. **Funnel** — `tailscale funnel --bg --https=<porta> http://127.0.0.1:3000`.
   Il Funnel resta configurato anche dopo i riavvii, non serve un secondo servizio.
7. Healthcheck locale e pubblico, e riepilogo con l'indirizzo da usare.

L'indirizzo pubblico è **fisso** (`https://<nodo>.<tailnet>.ts.net:8443`):
lo inserisci una volta sola nel campo "server" del client. Non servono più
Gist, token GitHub o `SERVER_DISCOVERY_URL`.

## Posso usare due Funnel insieme?

Sì. Un nodo può avere più Funnel attivi contemporaneamente, ma le porte
HTTPS pubbliche ammesse sono solo tre: **443, 8443 e 10000**, e ogni porta
ha la sua configurazione. Stesso nome host, porte diverse:

```
https://nodo.tailnet.ts.net        -> il tuo Funnel esistente (443)
https://nodo.tailnet.ts.net:8443   -> The Judgement
```

L'installer controlla `tailscale serve status` e sceglie una porta **libera**
(preferenza `DEPLOY_FUNNEL_PORT`, default 8443; poi 10000, poi 443). Non tocca
mai quelle occupate. Alcune accortezze:

- **Non eseguire mai `tailscale funnel reset`**: cancella la configurazione di
  *tutti* i Funnel, compreso il tuo esistente. Per togliere solo questo
  server usa `sudo bash deploy/deploy.sh uninstall` oppure
  `sudo tailscale funnel --https=8443 off`.
- Se le tre porte sono tutte occupate, puoi montare questo server su un
  percorso della porta esistente (`tailscale funnel --bg --https=443
  --set-path=/judgement http://127.0.0.1:3000`), ma il client Socket.IO
  andrebbe configurato con quel percorso: usa questa strada solo se serve.
- Il Funnel su una porta diversa da 443 funziona normalmente nei browser: basta
  includere `:8443` nell'URL.

## Comandi

```bash
sudo bash deploy/deploy.sh install      # installazione/configurazione iniziale
sudo bash deploy/deploy.sh update       # aggiorna il codice e riavvia (non tocca il Funnel)
sudo bash deploy/deploy.sh uninstall    # rimuove servizio, il SUO Funnel e i file
sudo bash deploy/deploy.sh status       # servizio, healthcheck, Funnel attivi
sudo bash deploy/deploy.sh url          # stampa l'indirizzo pubblico
```

(`status` e `url` richiedono `sudo` perché il `.env` è riservato.)

## Installazione non interattiva

```bash
sudo DEPLOY_NONINTERACTIVE=1 \
     DEPLOY_PORT=3000 \
     DEPLOY_FUNNEL_PORT=8443 \
     DEPLOY_GROQ_API_KEY=gsk_xxx \
     DEPLOY_ALLOWED_ORIGIN=https://tuonome.github.io \
     bash deploy/deploy.sh install
```

## Sicurezza

- Con Funnel il server ascolta **solo su `127.0.0.1`** (`HOST` nel `.env`):
  nessuna porta aperta su firewall o router. Con "gioco in LAN" = sì, `HOST`
  diventa `0.0.0.0` e L'installer apre la porta su UFW o firewalld se attivi.
- Un Funnel è pubblico: chiunque conosca l'indirizzo può raggiungere il
  server. Il server ha rate limiting e validazione, ma imposta sempre
  `ALLOWED_ORIGIN` sul tuo dominio GitHub Pages (CORS: protegge dai browser
  di altri siti, non da client non-browser).
- La chiave Groq sta solo nel `.env`, con permessi ristretti.

## Risoluzione problemi

- `tailscale funnel ha fallito`: Funnel non è abilitato per il nodo → admin
  console Tailscale (HTTPS + attributo `funnel`).
- Raggiungibile da altri dispositivi ma non dal server stesso: è il DNS
  locale di Tailscale, non un errore.
- Log: `sudo journalctl -u the-judgement -f`.
