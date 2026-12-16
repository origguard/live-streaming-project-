#!/usr/bin/env bash
# ============================================================================
# Sonde de surveillance (cron toutes les 5 min, en root) — v2.2 G0D-PRÆTOR.
# Parcourt TOUTES les sorties configurées (/etc/stream/channels/*.env) :
#  1) flux FIGÉ (process vivant mais 0 CPU depuis 5 min) -> restart + alerte
#  2) redémarrages répétés (NRestarts en hausse)          -> alerte
#  3) trafic sortant mensuel proche du quota (vnstat)     -> alerte
#  4) S3 : heartbeat « serveur mort » (HEARTBEAT_URL)     -> ping de vie
#  5) loop.ts absent/périmé pendant la diffusion          -> alerte fallback
#     concat (dérive A/V possible en 24/7) -> make-playlist.sh à relancer
# Les services arrêtés HORS plage horaire sont normaux : aucune alerte.
# Alertes : journal (journalctl -t stream-watchdog) + Telegram si configuré.
# Anti-spam : ALERT_COOLDOWN_S (défaut 3600 s) limite les envois Telegram par
# type d'alerte ; le journal, lui, conserve TOUTES les alertes.
# ============================================================================
set -u
CONF_DIR="${CONF_DIR:-/etc/stream}"
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
STATE="$STREAM_DIR/watchdog.state"
BW_LIMIT_GB=7500
HEARTBEAT_URL=""
HEALTHCHECK_URL=""
# shellcheck disable=SC1090
[ -r "$CONF_DIR/watchdog.env" ] && . "$CONF_DIR/watchdog.env"
HB_URL="${HEARTBEAT_URL:-${HEALTHCHECK_URL:-}}"
ALERT_COOLDOWN_S="${ALERT_COOLDOWN_S:-3600}"
[[ "$ALERT_COOLDOWN_S" =~ ^[0-9]+$ ]] || ALERT_COOLDOWN_S=3600

log()   { logger -t stream-watchdog -- "$*" 2>/dev/null || echo "$*"; }

touch "$STATE" 2>/dev/null || STATE=/tmp/stream-watchdog.state
touch "$STATE"
get_state() { awk -v k="$1" '$1 == k { line=$0 } END { print line }' "$STATE" 2>/dev/null; }
set_state() {
  local tmp
  tmp="$(mktemp "${STATE}.XXXXXX")"
  awk -v k="$1" '$1 != k' "$STATE" > "$tmp" 2>/dev/null || true
  printf '%s %s %s %s\n' "$1" "$2" "$3" "$4" >> "$tmp"
  mv "$tmp" "$STATE"
}

# alert <clé> <message> : journal toujours ; Telegram au plus 1 envoi par clé
# toutes les ALERT_COOLDOWN_S secondes (anti-spam en cas de crash-loop).
alert() {
  local key="$1"; shift
  log "ALERTE : $*"
  [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ] || return 0
  local now last
  now="$(date +%s)"
  last="$(get_state "alert:$key" | awk '{print $2}')"
  [[ "$last" =~ ^[0-9]+$ ]] || last=0
  if [ "$((now - last))" -lt "$ALERT_COOLDOWN_S" ]; then
    return 0
  fi
  if curl -fsS -m 15 -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
    --data-urlencode "text=[$(hostname)] $*" >/dev/null 2>&1; then
    set_state "alert:$key" "$now" 0 0
  else
    log "envoi Telegram échoué"
  fi
}

# Retire d'éventuels guillemets autour d'une valeur lue dans un .env
unquote() { local v="$1"; v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"; printf '%s' "$v"; }

shopt -s nullglob
for envf in "$CONF_DIR"/channels/*.env; do
  s="stream@$(basename "$envf" .env)"
  active="$(systemctl is-active "$s" 2>/dev/null || true)"
  pid="$(systemctl show -p MainPID --value "$s" 2>/dev/null || echo 0)"
  nr="$(systemctl show -p NRestarts --value "$s" 2>/dev/null || echo 0)"
  prev="$(get_state "$s")"
  prev_pid="$(echo "$prev" | awk '{print $2}')"
  prev_cpu="$(echo "$prev" | awk '{print $3}')"
  prev_nr="$(echo "$prev" | awk '{print $4}')"

  if [ "$active" != "active" ]; then
    set_state "$s" 0 0 "$nr"   # arrêt normal (hors horaire) : pas d'alerte
    continue
  fi

  # loop.ts absent/périmé pendant la diffusion -> run.sh utilise le fallback
  # playlist concat (dérive A/V possible en 24/7) : le rendre visible.
  out="$(basename "$envf" .env)"; ch="${out%%-*}"
  pl="$(unquote "$(sed -n 's/^PLAYLIST=//p' "$envf" | tail -n1)")"
  pl="${pl:-$STREAM_DIR/channels/$ch/playlist.txt}"
  lp="$(unquote "$(sed -n 's/^LOOP=//p' "$envf" | tail -n1)")"
  lp="${lp:-$(dirname "$pl")/loop.ts}"
  if [ ! -s "$lp" ] || [ "$pl" -nt "$lp" ]; then
    alert "loop-$ch" "$out : loop.ts absent ou périmé -> fallback playlist concat (dérive A/V possible en 24/7). Régénérez : /opt/stream/make-playlist.sh $ch puis streamctl restart $ch"
  fi

  # Extraction robuste de utime+stime (champs 14+15, soit 12+13 après ") ")
  cpu="$(awk -F') ' '{print $2}' "/proc/$pid/stat" 2>/dev/null | awk '{print $12+$13}' 2>/dev/null || echo 0)"
  [ -n "$cpu" ] || cpu=0
  # Flux figé : même PID, compteur CPU strictement identique au contrôle précédent
  if [ -n "$prev_pid" ] && [ "$pid" = "$prev_pid" ] \
     && [ -n "$prev_cpu" ] && [ "$cpu" = "$prev_cpu" ] && [ "$prev_cpu" != "0" ]; then
    alert "frozen-$s" "Flux figé détecté sur $s (aucune activité CPU depuis 5 min) -> redémarrage"
    systemctl restart "$s"
  fi
  if [ -n "$prev_nr" ] && [ "$nr" -gt "$prev_nr" ] 2>/dev/null; then
    alert "restarts-$s" "$s a redémarré $((nr - prev_nr)) fois depuis le dernier contrôle"
  fi
  set_state "$s" "$pid" "$cpu" "$nr"
done

# --- Trafic sortant mensuel (vnstat >= 2.6 : JSON en octets) -----------------
if command -v vnstat >/dev/null 2>&1; then
  iface="$(ip route show default 2>/dev/null | awk '{print $5; exit}')"
  txgb="$(vnstat --json m 2>/dev/null | python3 -c '
import json, sys, datetime
try:
    d = json.load(sys.stdin)
    now = datetime.date.today()
    for i in d["interfaces"]:
        if i["name"] != sys.argv[1]:
            continue
        for m in i["traffic"]["month"]:
            dt = m.get("date", {})
            if dt.get("year") == now.year and dt.get("month") == now.month:
                print(m["tx"] // 10**9)
                break
except Exception:
    pass
' "$iface" 2>/dev/null || true)"
  if [ -n "$txgb" ] && [ "$txgb" -ge "$BW_LIMIT_GB" ] 2>/dev/null; then
    alert "quota" "Trafic sortant du mois : ${txgb} GB (seuil : ${BW_LIMIT_GB} GB) — surveillez le quota Hostinger"
  fi
fi

# --- S3 : Heartbeat « serveur mort » (healthchecks.io / Uptime Kuma) ---------
if [ -n "$HB_URL" ]; then
  curl -fsS -m 10 "$HB_URL" >/dev/null 2>&1 || log "ping HEARTBEAT_URL échoué"
fi
exit 0
