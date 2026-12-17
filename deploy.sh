#!/usr/bin/env bash
# ============================================================================
# StreamKit v2.2 + Studio v4.2 — Déploiement Plug & Play 1-Commande (Ubuntu)
# Idempotent : utilisable sur un VPS vierge ou pour mettre à niveau un VPS existant.
# Usage :
#   curl -fsSL https://raw.githubusercontent.com/origguard/live-streaming-project-/main/deploy.sh | sudo bash
#   sudo bash deploy.sh [--domain mon-domaine.com] [--email moi@domaine.com] [--no-https]
# ============================================================================
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "ERREUR : lancez ce script en root (sudo bash deploy.sh)."; exit 1; }

REPO_URL="${STREAMKIT_REPO_URL:-https://github.com/origguard/live-streaming-project-.git}"
REPO_DIR="/opt/stream/repo"
STUDIO_DIR="/opt/stream/studio"
DOMAIN=""
EMAIL=""
ENABLE_HTTPS="true"

while [ $# -gt 0 ]; do
  case "$1" in
    --domain)    DOMAIN="${2:-}"; shift 2 ;;
    --email)     EMAIL="${2:-}"; shift 2 ;;
    --no-https)  ENABLE_HTTPS="false"; shift ;;
    -h|--help)
      echo "Usage: $0 [--domain DOMAINE] [--email EMAIL] [--no-https]"
      exit 0
      ;;
    *) echo "Option inconnue : $1"; exit 1 ;;
  esac
done

export DEBIAN_FRONTEND=noninteractive

echo "==> [1/6] Dépendances système (git, curl, ufw, Node.js 20+, yt-dlp)"
apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg ufw >/dev/null

NEED_NODE="false"
if ! command -v node >/dev/null 2>&1; then
  NEED_NODE="true"
else
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  [ "${NODE_MAJOR:-0}" -lt 18 ] && NEED_NODE="true"
fi
if [ "$NEED_NODE" = "true" ]; then
  if apt-cache show nodejs 2>/dev/null | grep -qE 'Version: (18|20|22)\.'; then
    apt-get install -y -qq nodejs >/dev/null
  else
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
fi

# Dernier binaire officiel yt-dlp (indispensable pour éviter les blocs YouTube des paquets apt datés)
curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod +x /usr/local/bin/yt-dlp

echo "==> [2/6] Synchronisation du dépôt dans $REPO_DIR"
mkdir -p /opt/stream
if [ -d "$REPO_DIR/.git" ]; then
  git -C "$REPO_DIR" pull --ff-only
else
  git clone --depth 1 "$REPO_URL" "$REPO_DIR"
fi
if [ -d /root/live-streaming/.git ]; then
  git -C /root/live-streaming pull --ff-only || true
fi

echo "==> [3/6] Installation du moteur Zero-Transcode (stream-kit v2.2)"
bash "$REPO_DIR/stream-kit/install.sh"

echo "==> [4/6] Installation de StreamKit Studio v4.2 (systemd)"
mkdir -p "$STUDIO_DIR"
cp -r "$REPO_DIR/studio/"* "$STUDIO_DIR/"
install -m 644 "$REPO_DIR/studio/stream-studio.service" /etc/systemd/system/stream-studio.service
systemctl daemon-reload
systemctl enable --now stream-studio
systemctl restart stream-studio

echo "==> [5/6] Installation de la commande globale 'stream-update'"
cat > /usr/local/bin/stream-update <<'UPDATE_EOF'
#!/usr/bin/env bash
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "ERREUR : lancez stream-update en root (sudo stream-update)."; exit 1; }
REPO_DIR="/opt/stream/repo"
[ -d "$REPO_DIR/.git" ] || { echo "ERREUR : dépôt introuvable dans $REPO_DIR."; exit 1; }

echo "==> Mise à jour StreamKit depuis GitHub..."
git -C "$REPO_DIR" pull --ff-only
[ -d /root/live-streaming/.git ] && git -C /root/live-streaming pull --ff-only || true

for s in run.sh normalize.sh make-playlist.sh add-channel.sh scheduler.sh watchdog.sh; do
  install -m 755 "$REPO_DIR/stream-kit/$s" "/opt/stream/$s"
done
install -m 755 "$REPO_DIR/stream-kit/streamctl" /opt/stream/streamctl
install -m 644 "$REPO_DIR/stream-kit/units/stream@.service" /etc/systemd/system/stream@.service
cp -r "$REPO_DIR/studio/"* /opt/stream/studio/
install -m 644 "$REPO_DIR/studio/stream-studio.service" /etc/systemd/system/stream-studio.service
systemctl daemon-reload
systemctl restart stream-studio
echo "✅ StreamKit mis à jour ($(git -C "$REPO_DIR" rev-parse --short HEAD)) et studio redémarré."
UPDATE_EOF
chmod 755 /usr/local/bin/stream-update

if [ "$ENABLE_HTTPS" = "true" ]; then
  echo "==> [6/6] Configuration HTTPS autonome (Nginx + Certbot + UFW)"
  if [ -z "$DOMAIN" ]; then
    PUBLIC_IP="$(curl -4fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
    [ -n "$PUBLIC_IP" ] || { echo "ERREUR : impossible de détecter l'IP publique ; passez --domain."; exit 1; }
    DOMAIN="${PUBLIC_IP}.sslip.io"
  fi

  systemctl disable --now caddy 2>/dev/null || true
  apt-get install -y -qq nginx certbot python3-certbot-nginx >/dev/null

  CERT_FULL="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
  CERT_KEY="/etc/letsencrypt/live/${DOMAIN}/privkey.pem"

  if [ -f "$CERT_FULL" ] && [ -f "$CERT_KEY" ]; then
    cat > /etc/nginx/sites-available/stream-studio <<NGINX_SSL_EOF
server {
    listen 80;
    server_name ${DOMAIN};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl;
    server_name ${DOMAIN};

    ssl_certificate ${CERT_FULL};
    ssl_certificate_key ${CERT_KEY};
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 10G;
    proxy_request_buffering off;

    location / {
        proxy_pass http://127.0.0.1:4174;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
NGINX_SSL_EOF
    ln -sf /etc/nginx/sites-available/stream-studio /etc/nginx/sites-enabled/stream-studio
    nginx -t && systemctl reload nginx
  else
    cat > /etc/nginx/sites-available/stream-studio <<NGINX_EOF
server {
    listen 80;
    server_name ${DOMAIN};

    client_max_body_size 10G;
    proxy_request_buffering off;

    location / {
        proxy_pass http://127.0.0.1:4174;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
NGINX_EOF
    ln -sf /etc/nginx/sites-available/stream-studio /etc/nginx/sites-enabled/stream-studio
    nginx -t && systemctl reload nginx

    CERT_ARGS=(--nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect)
    if [ -n "$EMAIL" ]; then
      CERT_ARGS+=(--email "$EMAIL")
    else
      CERT_ARGS+=(--register-unsafely-without-email)
    fi
    certbot "${CERT_ARGS[@]}"
  fi

  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  STUDIO_URL="https://${DOMAIN}"
else
  echo "==> [6/6] Mode local uniquement (--no-https)"
  ufw allow OpenSSH >/dev/null
  ufw --force enable >/dev/null
  STUDIO_URL="http://127.0.0.1:4174 (via tunnel SSH : ssh -N -L 4174:127.0.0.1:4174 root@IP_DU_VPS)"
fi

echo ""
echo "============================================================================"
echo " ✅ STREAMKIT PLUG & PLAY INSTALLÉ ET ACTIF ($(systemctl is-active stream-studio))"
echo "============================================================================"
echo " Studio Web       : ${STUDIO_URL}"
echo " Login initial    : admin / admin1234 (assistant de sécurité au 1er login)"
echo " Mise à jour CLI  : stream-update (ou 1-clic dans Admin VPS)"
echo "============================================================================"
