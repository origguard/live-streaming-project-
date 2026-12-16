#!/usr/bin/env bash
# ============================================================================
# Ordonnanceur des horaires de diffusion (cron chaque minute, en root).
# v2.1 G0D-PRÆTOR : validation stricte des bornes horaires (rejet 24:01..24:59).
# Pour chaque canal (/etc/stream/channels/<ch>.conf) :
#   - calcule l'état désiré (ENABLED + SCHEDULE + DAYS dans le TIMEZONE du canal)
#   - démarre / arrête les instances stream@<ch>-<destination> en conséquence
# Idempotent et auto-correctif : après un reboot, l'état est réappliqué en < 1 min.
# Fonctions pures (day_ok, in_window) testables : ce fichier peut être sourcé.
# ============================================================================
set -u
CONF_DIR="${CONF_DIR:-/etc/stream}"
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
WARNED="$STREAM_DIR/scheduler.warned"

log() { logger -t stream-scheduler -- "$*" 2>/dev/null || echo "$*"; }
warn_once() {
  local key="$1"; shift
  touch "$WARNED" 2>/dev/null || WARNED=/tmp/stream-scheduler.warned
  touch "$WARNED"
  grep -qxF "$key" "$WARNED" 2>/dev/null || { echo "$key" >> "$WARNED"; log "$*"; }
}

# day_ok <spec> <dow 1..7>  — spec : "*" | "5" | "1-5" | "6,7" | "1-5,7"
day_ok() {
  local spec="$1" d="$2" part lo hi
  [ "$spec" = "*" ] && return 0
  local IFS=','
  for part in $spec; do
    if [[ "$part" == *-* ]]; then
      lo="${part%-*}"; hi="${part#*-}"
      [ "$d" -ge "$lo" ] && [ "$d" -le "$hi" ] && return 0
    else
      [ "$d" = "$part" ] && return 0
    fi
  done
  return 1
}

# in_window <schedule> <days> <now_minutes> <dow>
# Retour : 0 = doit diffuser, 1 = doit être arrêté, 2 = horaire invalide.
# Plage traversant minuit (20:00-02:00) : le jour compte au DÉBUT de la plage.
in_window() {
  local s="$1" days="$2" now="$3" dow="$4"
  case "$s" in
    24/7|always) day_ok "$days" "$dow"; return $? ;;
    off|jamais)  return 1 ;;
  esac
  [[ "$s" =~ ^([0-9]{1,2}):([0-9]{2})-([0-9]{1,2}):([0-9]{2})$ ]] || return 2
  local h1=$((10#${BASH_REMATCH[1]})) m1=$((10#${BASH_REMATCH[2]}))
  local h2=$((10#${BASH_REMATCH[3]})) m2=$((10#${BASH_REMATCH[4]}))
  [ "$m1" -le 59 ] && [ "$m2" -le 59 ] || return 2
  { [ "$h1" -lt 24 ] || { [ "$h1" -eq 24 ] && [ "$m1" -eq 0 ]; }; } || return 2
  { [ "$h2" -lt 24 ] || { [ "$h2" -eq 24 ] && [ "$m2" -eq 0 ]; }; } || return 2
  local start=$((h1*60 + m1)) end=$((h2*60 + m2))
  local yd=$(( (dow+5)%7 + 1 ))   # jour d'hier (1..7)
  if [ "$start" -lt "$end" ]; then
    day_ok "$days" "$dow" && [ "$now" -ge "$start" ] && [ "$now" -lt "$end" ]
  elif [ "$start" -gt "$end" ]; then
    { day_ok "$days" "$dow" && [ "$now" -ge "$start" ]; } \
      || { day_ok "$days" "$yd" && [ "$now" -lt "$end" ]; }
  else
    day_ok "$days" "$dow"   # début == fin : toute la journée des jours autorisés
  fi
}

main() {
  shopt -s nullglob
  local confs=("$CONF_DIR"/channels/*.conf)
  [ "${#confs[@]}" -gt 0 ] || exit 0
  local conf ch
  for conf in "${confs[@]}"; do
    ch="$(basename "$conf" .conf)"
    (
      ENABLED=true; SCHEDULE="24/7"; DAYS="*"; TIMEZONE="Europe/Paris"
      # shellcheck disable=SC1090
      . "$conf"
      local_now=$(( 10#$(TZ="$TIMEZONE" date +%H)*60 + 10#$(TZ="$TIMEZONE" date +%M) ))
      dow="$(TZ="$TIMEZONE" date +%u)"
      desired=1   # 1 = arrêté, 0 = en diffusion
      if [ "${ENABLED,,}" = "true" ]; then
        in_window "$SCHEDULE" "$DAYS" "$local_now" "$dow"; rc=$?
        if [ "$rc" -eq 0 ]; then
          desired=0
        elif [ "$rc" -eq 2 ]; then
          warn_once "sched-$ch-$SCHEDULE" "Horaire invalide pour $ch : '$SCHEDULE' (attendu HH:MM-HH:MM, 24/7 ou off) — canal considéré éteint"
        fi
      fi
      for envf in "$CONF_DIR/channels/$ch"-*.env; do
        out="$(basename "$envf" .env)"; svc="stream@$out"
        active="$(systemctl is-active "$svc" 2>/dev/null || true)"
        if [ "$desired" -eq 0 ]; then
          if grep -q "REMPLACER" "$envf" 2>/dev/null; then
            warn_once "key-$out" "$out : clé de flux non renseignée ($envf) — démarrage ignoré"
            continue
          fi
          if [ "$active" != "active" ] && [ "$active" != "activating" ]; then
            log "$out : démarrage (horaire $SCHEDULE $DAYS, $TIMEZONE)"
            systemctl start "$svc"
          fi
        else
          if [ "$active" = "active" ] || [ "$active" = "activating" ]; then
            log "$out : arrêt (hors plage horaire ou canal désactivé)"
            systemctl stop "$svc"
          fi
        fi
      done
    )
  done
}

# Exécuté seulement si lancé directement (pas si sourcé pour tests/streamctl)
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
