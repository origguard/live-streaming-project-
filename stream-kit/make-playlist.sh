#!/usr/bin/env bash
# ============================================================================
# Génère la playlist d'UN CANAL à partir de ses vidéos normalisées, triées
# par nom (préfixes 01_, 02_... pour choisir l'ordre).
# Usage : /opt/stream/make-playlist.sh [canal]     (défaut : ch1)
# Après modification, la playlist est relue au prochain (re)démarrage du flux :
#   streamctl restart <canal>   (ou attendez le prochain créneau horaire)
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CH="${1:-ch1}"
BASE="$STREAM_DIR/channels/$CH"
OUT="$BASE/library"
PL="$BASE/playlist.txt"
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
