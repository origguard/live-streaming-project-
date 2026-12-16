#!/usr/bin/env bash
# ============================================================================
# Kit streaming v2.2 (G0D-PRÆTOR Ultimate) — Installation (Ubuntu 22.04/24.04)
# Intègre : 720p défaut, horaires, multi-canaux, loudnorm 2 passes linéaire,
#           logo PNG auto-dimensionné + bandeau texte (DejaVu), heartbeat S3,
#           backup S4, systemd durci, rw_timeout RTMP.
# À lancer en root :  sudo bash install.sh
# Idempotent ; migre automatiquement une installation v1/v2 vers le canal ch1.
# ============================================================================
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "ERREUR : lancez ce script avec sudo/root."; exit 1; }
KIT="$(cd "$(dirname "$0")" && pwd)"
STREAM_DIR=/var/lib/stream
CONF_DIR=/etc/stream

echo "==> 1/7 Paquets (ffmpeg, vnstat, curl, cron, python3, fonts-dejavu-core)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ffmpeg vnstat curl cron python3 fonts-dejavu-core >/dev/null

echo "==> 2/7 Utilisateur de service 'stream' + arborescence"
id -u stream &>/dev/null || useradd --system --home-dir "$STREAM_DIR" --shell /usr/sbin/nologin stream
mkdir -p "$STREAM_DIR/channels" "$CONF_DIR/channels" /opt/stream/templates
chown -R stream:stream "$STREAM_DIR"

echo "==> 3/7 Migration v1 -> canal ch1 (si une v1 est détectée)"
if [ -f /etc/systemd/system/stream-youtube.service ] || [ -f /etc/systemd/system/stream-facebook.service ]; then
  systemctl disable --now stream-youtube stream-facebook 2>/dev/null || true
  rm -f /etc/systemd/system/stream-youtube.service /etc/systemd/system/stream-facebook.service
  mkdir -p "$STREAM_DIR/channels/ch1"
  for d in youtube facebook; do
    if [ -f "$CONF_DIR/$d.env" ] && [ ! -f "$CONF_DIR/channels/ch1-$d.env" ]; then
      cp "$CONF_DIR/$d.env" "$CONF_DIR/channels/ch1-$d.env"
      chmod 600 "$CONF_DIR/channels/ch1-$d.env"
      grep -q '^PLAYLIST=' "$CONF_DIR/channels/ch1-$d.env" \
        || echo "PLAYLIST=$STREAM_DIR/channels/ch1/playlist.txt" >> "$CONF_DIR/channels/ch1-$d.env"
      if [ "$d" = facebook ] && ! grep -q '^LIMIT=' "$CONF_DIR/channels/ch1-facebook.env"; then
        echo "LIMIT=28200" >> "$CONF_DIR/channels/ch1-facebook.env"
      fi
      grep -q '^RW_TIMEOUT=' "$CONF_DIR/channels/ch1-$d.env" \
        || echo "RW_TIMEOUT=15000000" >> "$CONF_DIR/channels/ch1-$d.env"
    fi
  done
  for sub in incoming library; do
    if [ -d "$STREAM_DIR/$sub" ] && [ ! -d "$STREAM_DIR/channels/ch1/$sub" ]; then
      mv "$STREAM_DIR/$sub" "$STREAM_DIR/channels/ch1/$sub"
    fi
  done
  if [ -f "$STREAM_DIR/playlist.txt" ] && [ ! -f "$STREAM_DIR/channels/ch1/playlist.txt" ]; then
    sed "s|$STREAM_DIR/library/|$STREAM_DIR/channels/ch1/library/|g" \
      "$STREAM_DIR/playlist.txt" > "$STREAM_DIR/channels/ch1/playlist.txt"
    rm -f "$STREAM_DIR/playlist.txt"
  fi
  chown -R stream:stream "$STREAM_DIR/channels/ch1"
  echo "    v1 migrée : clés et vidéos conservées dans le canal 'ch1'."
fi

echo "==> 4/7 Service template + scripts + modèles"
install -m 644 "$KIT/units/stream@.service" /etc/systemd/system/stream@.service
for s in run.sh normalize.sh make-playlist.sh add-channel.sh scheduler.sh watchdog.sh; do
  install -m 755 "$KIT/$s" "/opt/stream/$s"
done
install -m 755 "$KIT/streamctl" /opt/stream/streamctl
ln -sf /opt/stream/streamctl /usr/local/bin/streamctl
install -m 644 "$KIT/env/"*.example /opt/stream/templates/
[ -f "$KIT/README.md" ] && install -m 644 "$KIT/README.md" /opt/stream/README.md
systemctl daemon-reload

echo "==> 5/7 Configuration (watchdog + canal ch1 par défaut)"
[ -f "$CONF_DIR/watchdog.env" ] || install -m 600 "$KIT/env/watchdog.env.example" "$CONF_DIR/watchdog.env"
if ! ls "$CONF_DIR/channels/"*.conf >/dev/null 2>&1; then
  bash "$KIT/add-channel.sh" ch1
fi

echo "==> 6/7 Cron : horaires (chaque minute) + sonde (5 min)"
rm -f /etc/cron.d/stream-watchdog
install -m 644 "$KIT/stream.cron" /etc/cron.d/stream
systemctl enable --now cron >/dev/null 2>&1 || true

echo "==> 7/7 Services système (trafic + attente réseau au boot)"
systemctl enable --now vnstat >/dev/null 2>&1 || true
systemctl enable systemd-networkd-wait-online.service >/dev/null 2>&1 \
  || systemctl enable NetworkManager-wait-online.service >/dev/null 2>&1 || true
/opt/stream/scheduler.sh || true

cat <<'FIN'

============================================================
 Installation v2.2 (G0D-PRÆTOR Ultimate) terminée.
============================================================
 Étapes suivantes :
  1) Vérifiez le FUSEAU HORAIRE du canal : /etc/stream/channels/ch1.conf
     (TIMEZONE=Europe/Paris par défaut — changez-le si besoin !)
  2) Réglez vos horaires : SCHEDULE=06:00-23:00 (ou 24/7, ou 20:00-02:00...)
  3) Habillage optionnel (S2) :
       Logo    : /var/lib/stream/channels/ch1/logo.png (détecté auto)
       Bandeau : BANNER="EN DIRECT" dans ch1.conf (guillemets obligatoires)
  4) Vidéos -> /var/lib/stream/channels/ch1/incoming/ puis :
       /opt/stream/normalize.sh ch1 && /opt/stream/make-playlist.sh ch1
  5) Clés de flux :
       nano /etc/stream/channels/ch1-youtube.env
       nano /etc/stream/channels/ch1-facebook.env
  6) Tableau de bord :  streamctl status
     Sauvegarde conf :  streamctl backup
     Canal suivant   :  /opt/stream/add-channel.sh ch2

 Sécurité VPS recommandée :
  ufw allow OpenSSH && ufw enable

 Documentation : /opt/stream/README.md
============================================================
FIN
