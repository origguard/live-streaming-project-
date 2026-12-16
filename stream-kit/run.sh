#!/usr/bin/env bash
# ============================================================================
# Lanceur ffmpeg — appelé par stream@.service (v2.2 G0D-PRÆTOR, rév. loop.ts).
# La configuration arrive par l'environnement (EnvironmentFile lu par systemd) :
#   RTMP_URL   : destination (rtmp:// YouTube ou rtmps:// Facebook)
#   PLAYLIST   : chemin du playlist.txt du canal
#   LOOP       : chemin du loop.ts pré-muxé (défaut : à côté de PLAYLIST)
#   LIMIT      : durée max en secondes (28200 pour Facebook ; 0 = illimité)
#   RW_TIMEOUT : timeout réseau en microsecondes (défaut : 15000000 = 15 s)
# LIMIT et RW_TIMEOUT sont validés strictement (entiers) : une valeur invalide
# échoue bruyamment au lieu de désactiver silencieusement l'arrêt/le timeout.
# Entrée préférée : loop.ts pré-muxé par make-playlist.sh (1 seule jointure
# par cycle, audio continu -> pas de dérive A/V). Fallback automatique sur la
# playlist concat si loop.ts est absent ou périmé (playlist régénérée sans loop).
# ============================================================================
set -eu
: "${RTMP_URL:?RTMP_URL non défini — vérifiez EnvironmentFile du service}"
INSTANCE="${1:-manual}"
CH="${INSTANCE%%-*}"
PLAYLIST="${PLAYLIST:-/var/lib/stream/channels/$CH/playlist.txt}"
LOOP="${LOOP:-$(dirname "$PLAYLIST")/loop.ts}"
LIMIT="${LIMIT:-0}"
RW_TIMEOUT="${RW_TIMEOUT:-15000000}"
FFMPEG_BIN="${FFMPEG_BIN:-/usr/bin/ffmpeg}"

# Validation stricte : une valeur non numérique (ex : "28200s") doit échouer
# bruyamment, pas désactiver silencieusement l'arrêt propre Facebook (LIMIT)
# ou le timeout réseau (RW_TIMEOUT).
for v in LIMIT RW_TIMEOUT; do
  val="${!v}"
  case "$val" in
    ''|*[!0-9]*)
      echo "ERREUR : $v invalide ('$val') — entier attendu (secondes pour LIMIT, microsecondes pour RW_TIMEOUT ; 0 = désactivé)" >&2
      exit 1 ;;
  esac
done

if [ ! -s "$PLAYLIST" ]; then
  echo "ERREUR : playlist vide ou absente : $PLAYLIST" >&2
  echo "Lancez : /opt/stream/normalize.sh $CH && /opt/stream/make-playlist.sh $CH" >&2
  exit 1
fi

if [ -s "$LOOP" ] && [ ! "$PLAYLIST" -nt "$LOOP" ]; then
  echo "Entrée : $LOOP (loop.ts pré-muxé — couture unique par cycle)"
  input_args=(-i "$LOOP")
else
  if [ -s "$LOOP" ]; then
    echo "NOTE : playlist plus récente que loop.ts — régénérez : /opt/stream/make-playlist.sh $CH" >&2
  fi
  echo "Entrée : $PLAYLIST (playlist concat — fallback)"
  input_args=(-f concat -safe 0 -i "$PLAYLIST")
fi

out_extra=()
if [ "$LIMIT" -gt 0 ]; then
  out_extra+=(-t "$LIMIT")
fi
if [ "$RW_TIMEOUT" -gt 0 ]; then
  out_extra+=(-rw_timeout "$RW_TIMEOUT")
fi

exec "$FFMPEG_BIN" -hide_banner -loglevel warning -nostdin -re -stream_loop -1 \
  "${input_args[@]}" -c copy "${out_extra[@]}" \
  -flvflags no_duration_filesize -f flv "$RTMP_URL"
