#!/usr/bin/env bash
# Sets up (or updates) the Malaysia Digital Atlas on an Ubuntu 24.04 server.
# Usage:  bash azure-setup.sh <domain>
#   e.g.  bash azure-setup.sh malaysia-atlas.southeastasia.cloudapp.azure.com
# Run it again at any time to pull the latest code and restart.
# server/.env and the saved chats/feedback in server/data are kept.
set -euo pipefail

DOMAIN="${1:?Give the server domain, e.g. bash azure-setup.sh myatlas.southeastasia.cloudapp.azure.com}"
REPO="https://github.com/roujunn/FYP_Malaysia_Digital_Atlas.git"
APP_DIR="/opt/atlas"
APP="$APP_DIR/MapMalaysiaAtlas"

echo "== 1/6 Swap (extra safety memory)"
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

echo "== 2/6 Node.js 22, git and Caddy (HTTPS)"
if ! command -v node >/dev/null || ! node --version | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
fi
sudo apt-get install -y nodejs git caddy

echo "== 3/6 Code"
sudo mkdir -p "$APP_DIR"
sudo chown "$USER" "$APP_DIR"
if [ -d "$APP_DIR/.git" ]; then git -C "$APP_DIR" pull --ff-only; else git clone "$REPO" "$APP_DIR"; fi

echo "== 4/6 Install and build"
cd "$APP"
npm ci
npm run build
cd "$APP/server"
npm ci --omit=dev

echo "== 5/6 Settings (server/.env)"
if [ ! -f .env ]; then
  cat > .env <<EOF
PORT=5000
ADMIN_REVIEW_TOKEN=$(openssl rand -hex 32)
LLM_PROVIDER=anthropic
ANTHROPIC_MODEL=claude-haiku-5-5
ANTHROPIC_API_KEY=
EOF
  chmod 600 .env
  echo "Created server/.env. Add your LLM API key with: nano $APP/server/.env"
fi

echo "== 6/6 Background service and HTTPS"
sudo tee /etc/systemd/system/atlas.service >/dev/null <<EOF
[Unit]
Description=Malaysia Digital Atlas
After=network-online.target

[Service]
User=$USER
WorkingDirectory=$APP/server
ExecStart=/usr/bin/node index.js
Restart=always
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=3072

[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
  reverse_proxy 127.0.0.1:5000
}
EOF
sudo systemctl daemon-reload
sudo systemctl enable atlas
sudo systemctl restart atlas
sudo systemctl reload caddy || sudo systemctl restart caddy

echo
echo "Done. The server needs about a minute to load the data, then open: https://$DOMAIN"
echo "Logs: journalctl -u atlas -f"
