#!/usr/bin/env bash
# ============================================================================
#  Installer del server "The Judgement" per Arch Linux
#          (e derivate: Manjaro, EndeavourOS, CachyOS...; Debian/Ubuntu
#          supportati come ripiego)
# ============================================================================
#
# Uso:
#   sudo bash deploy/deploy.sh install     Installa/configura tutto da zero
#   sudo bash deploy/deploy.sh update      Aggiorna il codice e riavvia
#   sudo bash deploy/deploy.sh uninstall   Rimuove servizio, Funnel e file
#   sudo bash deploy/deploy.sh status      Stato del servizio, del Funnel, health
#   sudo bash deploy/deploy.sh url         Stampa l'indirizzo pubblico da usare nel client
#   (status e url vogliono sudo perché il .env è leggibile solo da root)
#
# Accesso da internet: Tailscale Funnel (HTTPS, nessuna porta da aprire sul
# router, funziona anche dietro CG-NAT). Il server ascolta solo su
# 127.0.0.1 e il Funnel gli inoltra il traffico.
#
# Funnel può convivere con altri Funnel già attivi sullo stesso nodo: sono
# ammesse le porte pubbliche 443, 8443 e 10000, una per servizio. L'installer usa
# 8443 di default e NON tocca le porte già occupate (non usa mai
# `tailscale funnel reset`).
#
# Variabili d'ambiente opzionali (installazione non interattiva):
#   DEPLOY_NONINTERACTIVE=1
#   DEPLOY_PORT=3000                       porta locale del server Node
#   DEPLOY_FUNNEL_PORT=8443                porta pubblica del Funnel (443|8443|10000)
#   DEPLOY_GROQ_API_KEY=...
#   DEPLOY_GROQ_MODEL=llama-3.3-70b-versatile
#   DEPLOY_ALLOWED_ORIGIN=https://tuonome.github.io
#   DEPLOY_LAN=1                           ascolta anche in LAN (HOST=0.0.0.0)
#   DEPLOY_INSTALL_DIR=/opt/the-judgement-server
# ============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_SOURCE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_DIR="${DEPLOY_INSTALL_DIR:-/opt/the-judgement-server}"
SERVICE_NAME="the-judgement"
SERVICE_USER="judgement"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
NONINTERACTIVE="${DEPLOY_NONINTERACTIVE:-0}"
PKG=""

log()  { echo -e "[deploy] $*"; }
warn() { echo -e "[deploy] ATTENZIONE: $*" >&2; }
die()  { echo -e "[deploy] ERRORE: $*" >&2; exit 1; }

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "questo comando richiede i permessi di root. Rilancia con: sudo bash deploy/deploy.sh $*"
  fi
}

yes_answer() {
  case "${1:-}" in s|S|si|Si|SI|y|Y|yes|Yes) return 0 ;; *) return 1 ;; esac
}

prompt() {
  # prompt <variabile> <domanda> <default>
  local __var="$1" __question="$2" __default="$3" __answer=""
  if [ "$NONINTERACTIVE" = "1" ]; then
    printf -v "$__var" '%s' "$__default"
    return
  fi
  read -r -p "[deploy] $__question [$__default]: " __answer || true
  printf -v "$__var" '%s' "${__answer:-$__default}"
}

env_get() {
  # env_get CHIAVE -> valore dal .env installato (vuoto se assente)
  grep -E "^$1=" "$INSTALL_DIR/.env" 2>/dev/null | head -n1 | cut -d= -f2- || true
}

# ---------------------------------------------------------------------------
# Rilevamento distribuzione
# ---------------------------------------------------------------------------

detect_os() {
  [ -f /etc/os-release ] || die "manca /etc/os-release: distribuzione non riconosciuta."
  command -v systemctl >/dev/null 2>&1 || die "serve systemd (systemctl non trovato)."

  local ids pretty
  ids="$(. /etc/os-release; echo " ${ID:-} ${ID_LIKE:-} ")"
  pretty="$(. /etc/os-release; echo "${PRETTY_NAME:-${NAME:-Linux}}")"

  case "$ids" in
    *" arch "*)
      PKG="pacman"
      log "Distribuzione rilevata: ${pretty} (Arch Linux o derivata)"
      ;;
    *" debian "*|*" ubuntu "*)
      PKG="apt"
      log "Distribuzione rilevata: ${pretty} (ripiego Debian/Ubuntu)"
      ;;
    *)
      die "distribuzione '${pretty}' non supportata. L'installer è pensato per Arch Linux (pacman); Debian/Ubuntu come ripiego."
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Dipendenze
# ---------------------------------------------------------------------------

install_dependencies() {
  log "Installo le dipendenze di sistema..."
  case "$PKG" in
    pacman)
      # Nessun `pacman -Sy` da solo: sull'Arch aggiornare solo i database
      # senza aggiornare il sistema può causare "partial upgrade".
      pacman -S --needed --noconfirm nodejs npm rsync curl jq tailscale \
        || die "installazione pacchetti fallita. Se i database sono vecchi esegui prima: sudo pacman -Syu"
      ;;
    apt)
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y
      apt-get install -y --no-install-recommends curl ca-certificates rsync jq
      apt-get install -y --no-install-recommends nodejs npm
      command -v tailscale >/dev/null 2>&1 \
        || die "Tailscale non è installato. Installalo da https://tailscale.com/download/linux e rilancia."
      ;;
  esac

  command -v node >/dev/null 2>&1 || die "Node.js non trovato dopo l'installazione."
  local major
  major="$(node -v | sed 's/v//' | cut -d. -f1)"
  [ "$major" -ge 18 ] || die "serve Node.js >= 18 (trovato $(node -v)): installa una versione recente dai repository della tua distribuzione o da nodejs.org."
  log "Node.js $(node -v), Tailscale $(tailscale version 2>/dev/null | head -n1)"
}

# ---------------------------------------------------------------------------
# Tailscale / Funnel
# ---------------------------------------------------------------------------

ensure_tailscale() {
  log "Controllo Tailscale..."
  systemctl enable --now tailscaled >/dev/null 2>&1 || true

  local state
  state="$(tailscale status --json 2>/dev/null | jq -r '.BackendState // empty' || true)"
  if [ "$state" != "Running" ]; then
    die "Tailscale non è connesso (stato: ${state:-sconosciuto}). Esegui 'sudo tailscale up' e rilancia."
  fi
}

ts_dns_name() {
  tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//' || true
}

public_url() {
  local dns fport
  dns="$(ts_dns_name)"
  fport="$(env_get TS_FUNNEL_PORT)"
  fport="${fport:-443}"
  [ -n "$dns" ] || return 1
  if [ "$fport" = "443" ]; then
    echo "https://${dns}"
  else
    echo "https://${dns}:${fport}"
  fi
}

valid_funnel_port() {
  case "$1" in 443|8443|10000) return 0 ;; *) return 1 ;; esac
}

funnel_port_busy() {
  # Vero se la porta HTTPS pubblica è già configurata (serve/funnel) sul nodo.
  # Nel JSON di `tailscale serve status` le porte compaiono come chiavi
  # della sezione "TCP", ad es. {"TCP":{"443":{"HTTPS":true}}}.
  tailscale serve status --json 2>/dev/null | grep -Eq "\"$1\"[[:space:]]*:"
}

choose_funnel_port() {
  # choose_funnel_port <preferita> -> stampa la prima porta libera tra
  # la preferita, 8443, 10000 e 443. Esce con 1 se sono tutte occupate.
  local preferred="$1" p
  for p in "$preferred" 8443 10000 443; do
    if ! funnel_port_busy "$p"; then
      echo "$p"
      return 0
    fi
  done
  return 1
}

setup_funnel() {
  local port fport current
  port="$(env_get PORT)"; port="${port:-3000}"
  current="$(env_get TS_FUNNEL_PORT)"

  if [ -n "$current" ] && valid_funnel_port "$current"; then
    # Reinstallazione: la porta è già nostra, la riapplichiamo senza controlli.
    fport="$current"
    log "Riuso la porta Funnel ${fport} (già assegnata a questo server)."
  else
    local preferred="${DEPLOY_FUNNEL_PORT:-8443}"
    valid_funnel_port "$preferred" || die "DEPLOY_FUNNEL_PORT deve essere 443, 8443 o 10000 (limite di Tailscale Funnel)."
    log "Funnel già attivi sul nodo (non verranno toccati):"
    tailscale funnel status 2>&1 | sed 's/^/[deploy]   /' || true
    fport="$(choose_funnel_port "$preferred")" \
      || die "le porte Funnel 443, 8443 e 10000 sono tutte occupate. Libera una porta oppure monta questo server su un percorso della porta esistente (vedi deploy/README.md)."
    if [ "$fport" != "$preferred" ]; then
      warn "la porta Funnel ${preferred} è occupata da un altro servizio: uso ${fport}."
    fi
    echo "TS_FUNNEL_PORT=${fport}" >> "$INSTALL_DIR/.env"
  fi

  log "Configuro Tailscale Funnel: https pubblico porta ${fport} -> http://127.0.0.1:${port}"
  tailscale funnel --bg --https="$fport" "http://127.0.0.1:${port}" \
    || die "tailscale funnel ha fallito. Verifica che Funnel sia abilitato per questo nodo (admin console: HTTPS + attributo 'funnel') e rilancia."
}

# ---------------------------------------------------------------------------
# Utente, file, npm
# ---------------------------------------------------------------------------

create_service_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    log "L'utente '$SERVICE_USER' esiste già."
    return
  fi
  log "Creo l'utente di sistema '$SERVICE_USER' (senza login, senza home)..."
  local nologin
  nologin="$(command -v nologin || echo /usr/bin/nologin)"
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell "$nologin" "$SERVICE_USER"
}

sync_project_files() {
  case "$INSTALL_DIR" in
    /home/*) warn "$INSTALL_DIR è sotto /home: il servizio usa ProtectHome=true e non partirà. Usa una cartella come /opt." ;;
  esac
  [ "$(readlink -f "$INSTALL_DIR")" != "$(readlink -f "$PROJECT_SOURCE_DIR")" ] \
    || die "la cartella di installazione coincide con quella sorgente: lancia lo script da una copia del progetto, non da $INSTALL_DIR."
  log "Copio i file del server in $INSTALL_DIR ..."
  mkdir -p "$INSTALL_DIR"
  rsync -a --delete \
    --exclude 'node_modules' \
    --exclude '.env' \
    --exclude '.git' \
    "$PROJECT_SOURCE_DIR"/ "$INSTALL_DIR"/
}

install_npm_dependencies() {
  log "Installo le dipendenze npm (solo produzione)..."
  if [ -f "$INSTALL_DIR/package-lock.json" ]; then
    (cd "$INSTALL_DIR" && npm ci --omit=dev --no-audit --no-fund)
  else
    warn "manca package-lock.json: le versioni delle dipendenze non sono bloccate. Esegui 'npm install' nel progetto e committa il lockfile."
    (cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund)
  fi
}

set_permissions() {
  # Il codice è di root e sola lettura per il servizio: se il server venisse
  # compromesso non potrebbe riscrivere i propri file.
  chown -R root:"$SERVICE_USER" "$INSTALL_DIR"
  chmod -R u=rwX,g=rX,o= "$INSTALL_DIR"
  if [ -f "$INSTALL_DIR/.env" ]; then
    chmod 640 "$INSTALL_DIR/.env"
  fi
}

safe_value() {
  # Rifiuta valori con a-capo o caratteri che romperebbero il file .env.
  case "$1" in *$'\n'*|*$'\r'*|*'"'*|*"'"*|*'`'*|*'$'*) die "valore non valido per $2: niente a-capo, virgolette, \$ o apici inversi." ;; esac
}

write_env_file() {
  local env_path="$INSTALL_DIR/.env"
  if [ -f "$env_path" ]; then
    log "Trovato .env esistente in $INSTALL_DIR, lo mantengo (cancellalo per riconfigurare da zero)."
    return
  fi

  log "Configurazione del server (premi invio per accettare i valori proposti)."
  local port groq_key groq_model origin lan host

  prompt port "Porta locale del server Node" "${DEPLOY_PORT:-3000}"
  prompt groq_model "Modello Groq per il giudice AI" "${DEPLOY_GROQ_MODEL:-llama-3.3-70b-versatile}"
  prompt origin "Origine consentita (URL GitHub Pages, es. https://tuonome.github.io — o * per test)" "${DEPLOY_ALLOWED_ORIGIN:-*}"
  # L'Origin del browser non ha percorso: tolgo tutto dopo l'host.
  [ "$origin" = "*" ] || origin="$(printf '%s' "$origin" | sed -E 's#^(https?://[^/]+).*#\1#')"
  safe_value "$origin" ALLOWED_ORIGIN
  safe_value "$groq_model" GROQ_MODEL
  if [ "$origin" = "*" ]; then
    warn "ALLOWED_ORIGIN=* accetta connessioni da qualunque sito: va bene per provare, non per produzione."
  fi

  if [ -n "${DEPLOY_GROQ_API_KEY:-}" ]; then
    groq_key="$DEPLOY_GROQ_API_KEY"
  elif [ "$NONINTERACTIVE" = "1" ]; then
    groq_key=""
    warn "nessuna GROQ_API_KEY fornita: il giudice AI userà verdetti di fallback finché non la imposti in $env_path"
  else
    read -r -s -p "[deploy] Chiave API Groq (https://console.groq.com/keys), invio per configurarla dopo: " groq_key || true
    echo
  fi

  safe_value "${groq_key:-}" GROQ_API_KEY
  prompt lan "Vuoi poter giocare anche direttamente in LAN (senza passare dal Funnel)? (s/n)" "${DEPLOY_LAN:-n}"
  if yes_answer "$lan"; then host="0.0.0.0"; else host="127.0.0.1"; fi

  (
    umask 027
    cat > "$env_path" <<EOF
PORT=${port}
HOST=${host}
GROQ_API_KEY=${groq_key}
GROQ_MODEL=${groq_model}
ALLOWED_ORIGIN=${origin}
IMAGE_PROVIDER=perchance
MAX_PLAYERS_PER_LOBBY=12
MIN_PLAYERS_FOR_TRIAL=2
EOF
  )
  log "File .env creato in $env_path"
}

configure_firewall_lan() {
  # Serve solo se il server ascolta in LAN (HOST=0.0.0.0). Con HOST=127.0.0.1
  # + Funnel non c'è nessuna porta da aprire.
  [ "$(env_get HOST)" = "0.0.0.0" ] || { log "Server in ascolto solo su 127.0.0.1: nessuna regola firewall necessaria."; return; }
  local port; port="$(env_get PORT)"; port="${port:-3000}"

  local net
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    log "UFW attivo: consento ${port}/tcp solo dalle reti private (LAN)..."
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
      ufw allow from "$net" to any port "$port" proto tcp >/dev/null 2>&1 || true
    done
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    log "firewalld attivo: consento ${port}/tcp solo dalle reti private (LAN)..."
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
      firewall-cmd --permanent --add-rich-rule="rule family=\"ipv4\" source address=\"$net\" port port=\"$port\" protocol=\"tcp\" accept" >/dev/null 2>&1 || true
    done
    firewall-cmd --reload >/dev/null 2>&1 || true
  else
    log "Nessun firewall attivo rilevato (ufw/firewalld): nulla da aprire."
  fi
}

install_systemd_service() {
  log "Installo il servizio systemd '${SERVICE_NAME}'..."
  local node_bin
  node_bin="$(command -v node)"
  sed \
    -e "s#__SERVICE_USER__#${SERVICE_USER}#g" \
    -e "s#__INSTALL_DIR__#${INSTALL_DIR}#g" \
    -e "s#__NODE_BIN__#${node_bin}#g" \
    "$INSTALL_DIR/deploy/systemd/the-judgement.service.template" > "$SERVICE_FILE"

  systemctl daemon-reload
  systemctl enable "$SERVICE_NAME" >/dev/null 2>&1
  systemctl restart "$SERVICE_NAME"
}

wait_for_health() {
  local port; port="$(env_get PORT)"; port="${port:-3000}"
  local i
  # Su macchine lente (NAS) il primo avvio di Node può richiedere decine di secondi.
  for i in $(seq 1 60); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      log "Il server risponde su http://127.0.0.1:${port}/health"
      return 0
    fi
    sleep 1
  done
  warn "il server non risponde ancora. Controlla: sudo journalctl -u ${SERVICE_NAME} -n 50"
  return 1
}

print_summary() {
  local port url lan_ip host
  port="$(env_get PORT)"; port="${port:-3000}"
  host="$(env_get HOST)"
  url="$(public_url || true)"

  echo
  log "==================================================================="
  log " Installazione completata!"
  log "==================================================================="
  if [ -n "$url" ]; then
    log " Indirizzo pubblico (da mettere nel campo 'server' del client):"
    log "   ${url}"
    log " È fisso: non cambia ai riavvii, non serve nessun Gist."
    log " (Se il test da questo stesso PC fallisce ma funziona da un altro"
    log "  dispositivo, è il DNS locale di Tailscale: non è un problema.)"
  else
    warn "impossibile ricavare il nome Tailscale del nodo. Controlla: tailscale status"
  fi
  if [ "$host" = "0.0.0.0" ]; then
    lan_ip="$(hostname -i 2>/dev/null | awk '{print $1}' || true)"
    log " In LAN:  http://${lan_ip:-<ip-del-server>}:${port}"
  fi
  log
  log " Comandi utili:"
  log "   sudo systemctl status ${SERVICE_NAME}      stato del server"
  log "   sudo journalctl -u ${SERVICE_NAME} -f      log del server"
  log "   tailscale funnel status                     tutti i Funnel del nodo"
  log "   sudo bash deploy/deploy.sh status | url       stato / indirizzo pubblico"
  log "   sudo bash deploy/deploy.sh update             aggiorna il server"
  log "   sudo bash deploy/deploy.sh uninstall          disinstalla (solo il SUO Funnel)"
  log "==================================================================="
}

# ---------------------------------------------------------------------------
# Comandi
# ---------------------------------------------------------------------------

cmd_install() {
  require_root install
  detect_os
  install_dependencies
  ensure_tailscale
  create_service_user
  sync_project_files
  install_npm_dependencies
  write_env_file
  set_permissions
  configure_firewall_lan
  install_systemd_service
  setup_funnel
  wait_for_health || true

  local url
  url="$(public_url || true)"
  if [ -n "$url" ]; then
    log "Provo l'indirizzo pubblico ${url}/health (il DNS di un Funnel nuovo può metterci un po')..."
    curl -fsS --max-time 10 "${url}/health" >/dev/null 2>&1 \
      && log "Raggiungibile da internet." \
      || warn "non raggiungibile da qui (normale se il DNS non si è ancora propagato). Riprova tra un minuto, meglio da un altro dispositivo."
  fi
  print_summary
}

cmd_update() {
  require_root update
  [ -d "$INSTALL_DIR" ] || die "nessuna installazione trovata in $INSTALL_DIR. Esegui prima 'install'."
  detect_os

  log "Aggiorno i file del server (mantengo .env)..."
  sync_project_files
  install_npm_dependencies
  set_permissions
  install_systemd_service
  wait_for_health || true
  log "Aggiornamento completato (il Funnel non è stato toccato)."
  systemctl --no-pager status "$SERVICE_NAME" || true
}

cmd_uninstall() {
  require_root uninstall
  if [ "$NONINTERACTIVE" != "1" ]; then
    read -r -p "[deploy] Confermi la disinstallazione (servizio, Funnel di questo server, ${INSTALL_DIR})? [s/N]: " ans || true
    yes_answer "${ans:-}" || { log "Disinstallazione annullata."; exit 0; }
  fi

  local fport lan port
  fport="$(env_get TS_FUNNEL_PORT)"
  lan="$(env_get HOST)"
  port="$(env_get PORT)"

  log "Fermo e disabilito il servizio..."
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  systemctl disable "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$SERVICE_FILE"
  systemctl daemon-reload

  if [ -n "$fport" ] && command -v tailscale >/dev/null 2>&1; then
    log "Rimuovo SOLO il Funnel sulla porta pubblica ${fport} (gli altri Funnel restano)..."
    tailscale funnel --https="$fport" off >/dev/null 2>&1 || warn "non sono riuscito a rimuovere il Funnel ${fport}: controlla con 'tailscale funnel status'."
  fi

  if [ "$lan" = "0.0.0.0" ] && [ -n "$port" ]; then
    local net
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
      command -v ufw >/dev/null 2>&1 && ufw delete allow from "$net" to any port "$port" proto tcp >/dev/null 2>&1 || true
      if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
        firewall-cmd --permanent --remove-rich-rule="rule family=\"ipv4\" source address=\"$net\" port port=\"$port\" protocol=\"tcp\" accept" >/dev/null 2>&1 || true
      fi
    done
    command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --reload >/dev/null 2>&1 || true
  fi

  log "Rimuovo $INSTALL_DIR ..."
  rm -rf "$INSTALL_DIR"
  userdel "$SERVICE_USER" 2>/dev/null || true
  log "Disinstallazione completata. Tailscale e Node.js restano installati."
}

need_env_readable() {
  [ -r "$INSTALL_DIR/.env" ] || die "non riesco a leggere $INSTALL_DIR/.env (è riservato a root): rilancia con sudo."
}

cmd_status() {
  need_env_readable
  systemctl list-unit-files 2>/dev/null | grep -q "${SERVICE_NAME}.service" \
    || die "il servizio non risulta installato. Esegui: sudo bash deploy/deploy.sh install"
  systemctl --no-pager status "$SERVICE_NAME" || true
  echo
  local port url
  port="$(env_get PORT)"; port="${port:-3000}"
  log "Healthcheck locale su http://127.0.0.1:${port}/health ..."
  curl -fsS --max-time 3 "http://127.0.0.1:${port}/health" || warn "il server non risponde."
  echo
  echo
  log "Funnel attivi su questo nodo:"
  tailscale funnel status 2>&1 | sed 's/^/[deploy]   /' || true
  url="$(public_url || true)"
  if [ -n "$url" ]; then
    echo
    log "Indirizzo pubblico di questo server: ${url}"
  fi
}

cmd_url() {
  need_env_readable
  public_url || die "indirizzo non disponibile (Tailscale non connesso o server non installato)."
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    install)   cmd_install ;;
    update)    cmd_update ;;
    uninstall) cmd_uninstall ;;
    status)    cmd_status ;;
    url)       cmd_url ;;
    *)
      echo "Uso: $0 {install|update|uninstall|status|url}"
      exit 1
      ;;
  esac
}

main "$@"
