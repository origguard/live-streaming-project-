#!/usr/bin/env bash
# ============================================================================
# Lanceur ffmpeg — appelé par stream@.service (v2.1 G0D-PRÆTOR).
# La configuration arrive par l'environnement (EnvironmentFile lu par systemd) :
#   RTMP_URL   : destination (rtmp:// YouTube ou rtmps:// Facebook)
#   PLAYLIST   : chemin du playlist.txt du canal
#   LIMIT      : durée max en secondes (28200 pour Facebook ; 0 = illimité)
#   RW_TIMEOUT : timeout réseau en microsecondes (défaut : 15000000 = 15 s)
# ============================================================================
set -eu
: "${RTMP_URL:?RTMP_URL non défini — vérifiez EnvironmentFile du service}"
INSTANCE="${1:-manual}"
CH="${INSTANCE%%-*}"
PLAYLIST="${PLAYLIST:-/var/lib/stream/channels/$CH/playlist.txt}"
LIMIT="${LIMIT:-0}"
RW_TIMEOUT="${RW_TIMEOUT:-15000000}"
FFMPEG_BIN="${FFMPEG_BIN:-/usr/bin/ffmpeg}"

if [ ! -s "$PLAYLIST" ]; then
  echo "ERREUR : playlist vide ou absente : $PLAYLIST" >&2
  echo "Lancez : /opt/stream/normalize.sh $CH && /opt/stream/make-playlist.sh $CH" >&2
  exit 1
fi

out_extra=()
if [ "$LIMIT" -gt 0 ] 2>/dev/null; then
  out_extra+=(-t "$LIMIT")
fi
if [ "$RW_TIMEOUT" -gt 0 ] 2>/dev/null; then
  out_extra+=(-rw_timeout "$RW_TIMEOUT")
fi

exec "$FFMPEG_BIN" -hide_banner -loglevel warning -nostdin -re -stream_loop -1 \
  -f concat -safe 0 -i "$PLAYLIST" -c copy "${out_extra[@]}" \
  -flvflags no_duration_filesize -f flv "$RTMP_URL"
