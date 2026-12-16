#!/usr/bin/env bash
# ============================================================================
# Génère la playlist d'UN CANAL à partir de ses vidéos normalisées, triées
# par nom (préfixes 01_, 02_... pour choisir l'ordre), PUIS pré-muxe la
# boucle complète dans loop.ts (couture unique par cycle, audio continu).
# Usage : /opt/stream/make-playlist.sh [canal]     (défaut : ch1)
# Variables : ABITRATE   (défaut 160k — bitrate audio du loop.ts)
#             LOOP_AUDIO=copy  (remux pur sans réencodage audio, plus rapide
#                               mais conserve les micro-coutures AAC)
# Après modification, la playlist/loop est relu au prochain (re)démarrage :
#   streamctl restart <canal>   (ou attendez le prochain créneau horaire)
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CH="${1:-ch1}"
BASE="$STREAM_DIR/channels/$CH"
OUT="$BASE/library"
PL="$BASE/playlist.txt"
LOOP="$BASE/loop.ts"
ABITRATE="${ABITRATE:-160k}"
[ -d "$OUT" ] || { echo "ERREUR : canal '$CH' inconnu ($OUT absent)"; exit 1; }
shopt -s nullglob
files=("$OUT"/*.mp4)
if [ "${#files[@]}" -eq 0 ]; then
  echo "ERREUR : aucune vidéo dans $OUT — lancez d'abord : /opt/stream/normalize.sh $CH"
  exit 1
fi
tmp="$(mktemp)"
printf '%s\n' "${files[@]}" | sort -V | while IFS= read -r f; do
  esc="$(printf '%s' "$f" | sed "s/'/'\\\\''/g")"
  printf "file '%s'\n" "$esc" >> "$tmp"
done
mv "$tmp" "$PL"
chmod 644 "$PL"
[ "${EUID:-1}" -eq 0 ] && chown stream:stream "$PL" 2>/dev/null || true
echo "Playlist écrite : $PL ($(grep -c '^file' "$PL") vidéo(s))"
grep '^file' "$PL" | sed 's/^/   /'

# --- Pré-mux loop.ts : une seule jointure par cycle de boucle ----------------
# Pourquoi : -f concat -c copy accumule le priming/padding AAC (~1024
# échantillons par fichier) à chaque jointure -> micro-trous audio et dérive
# A/V qui s'accumulent sur des jours de boucle 24/7. loop.ts concatène toute
# la bibliothèque UNE fois (vidéo copiée, audio réencodé en timeline continue) ;
# run.sh ne boucle plus que sur ce fichier : 1 couture par cycle au lieu de N.
total=0
for f in "${files[@]}"; do
  sz="$(stat -c %s "$f")"
  total=$((total + sz))
done
need=$(( total + total / 10 + 10485760 ))   # taille bibliothèque + 10 % + 10 Mio
avail="$(df -B1 --output=avail "$BASE" | tail -1 | tr -d ' ')"
if [ "$avail" -lt "$need" ]; then
  echo "AVERTISSEMENT : espace disque insuffisant pour loop.ts (~$((need / 1048576)) Mio requis, $((avail / 1048576)) Mio libres)." >&2
  echo "                La diffusion utilisera la playlist concat (fallback)." >&2
  exit 0
fi
a_args=(-c:a aac -b:a "$ABITRATE" -ar 48000 -ac 2)
if [ "${LOOP_AUDIO:-aac}" = "copy" ]; then
  a_args=(-c:a copy)
fi
tmp_loop="$(mktemp "$BASE/.loop.ts.XXXXXX")"
trap 'rm -f "$tmp_loop"' EXIT
echo "Pré-mux de la boucle : $LOOP (audio : ${LOOP_AUDIO:-aac réencodé continu})"
if ffmpeg -hide_banner -loglevel error -nostdin -y -f concat -safe 0 -i "$PL" \
     -map 0:v:0 -map 0:a:0 -c:v copy "${a_args[@]}" -f mpegts "$tmp_loop"; then
  mv "$tmp_loop" "$LOOP"
  chmod 644 "$LOOP"
  [ "${EUID:-1}" -eq 0 ] && chown stream:stream "$LOOP" 2>/dev/null || true
  echo "Boucle prête : $LOOP ($(du -h "$LOOP" | cut -f1)) — une seule jointure par cycle."
  echo "Appliquez : streamctl restart $CH"
else
  rm -f "$tmp_loop"
  echo "AVERTISSEMENT : échec du pré-mux loop.ts — la diffusion utilisera la playlist concat (fallback)." >&2
fi
