#!/usr/bin/env bash
# ============================================================================
# Crée un canal : arborescence vidéo + conf horaires + 2 sorties (YouTube,
# Facebook). Sans effet sur l'existant (idempotent).
# Usage : /opt/stream/add-channel.sh ch2
# Noms autorisés : lettres minuscules et chiffres, SANS tiret (le tiret sépare
# le canal de la destination dans stream@ch2-youtube).
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CONF_DIR="${CONF_DIR:-/etc/stream}"
KIT="$(cd "$(dirname "$0")" && pwd)"
TPL="$KIT/env"; [ -d "$TPL" ] || TPL="/opt/stream/templates"

CH="${1:-}"
if ! [[ "$CH" =~ ^[a-z0-9]{1,20}$ ]]; then
  echo "Usage : add-channel.sh <nom>  (minuscules/chiffres, sans tiret — ex : ch1, ch2, music)"
  exit 1
fi

mkdir -p "$STREAM_DIR/channels/$CH/incoming" "$STREAM_DIR/channels/$CH/library" "$CONF_DIR/channels"

conf="$CONF_DIR/channels/$CH.conf"
if [ -e "$conf" ]; then
  echo "Le canal '$CH' existe déjà — fichiers conservés."
else
  sed "s/__CH__/$CH/g" "$TPL/channel.conf.example" > "$conf"
  chmod 644 "$conf"
  echo "créé : $conf  (horaires, fuseau, qualité vidéo)"
fi
for dest in youtube facebook; do
  f="$CONF_DIR/channels/$CH-$dest.env"
  if [ ! -e "$f" ]; then
    sed -e "s/__CH__/$CH/g" -e "s|/var/lib/stream|$STREAM_DIR|g" "$TPL/$dest.env.example" > "$f"
    chmod 600 "$f"
    echo "créé : $f  (clé de flux à renseigner)"
  fi
done
chown -R stream:stream "$STREAM_DIR/channels/$CH" 2>/dev/null || true

cat <<FIN

Canal '$CH' prêt. Étapes :
  1) Vidéos sources  -> $STREAM_DIR/channels/$CH/incoming/
  2) /opt/stream/normalize.sh $CH && /opt/stream/make-playlist.sh $CH
  3) Clés de flux    -> $CONF_DIR/channels/$CH-youtube.env et $CH-facebook.env
  4) Horaires        -> $CONF_DIR/channels/$CH.conf  (SCHEDULE, DAYS, TIMEZONE)
  L'ordonnanceur démarre/arrête tout seul selon l'horaire (vérif chaque minute).
FIN
