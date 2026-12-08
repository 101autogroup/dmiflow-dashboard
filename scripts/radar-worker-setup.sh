#!/usr/bin/env bash
# One-time setup of the Buyer Radar worker on an Ubuntu server (run as root):
#   curl -fsSL https://raw.githubusercontent.com/101autogroup/dmiflow-dashboard/main/scripts/radar-worker-setup.sh | bash
# Safe to run again (updates code, keeps .env).
set -euo pipefail
DIR=/opt/radar-worker

# Node 22 if missing or older than 20
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
command -v git >/dev/null || apt-get install -y git

if [ -d "$DIR/.git" ]; then git -C "$DIR" pull -q --ff-only
else git clone -q --depth 1 https://github.com/101autogroup/dmiflow-dashboard "$DIR"; fi
cd "$DIR" && npm ci --omit=dev --no-audit --no-fund --silent

if [ ! -f "$DIR/.env" ]; then
  cat > "$DIR/.env" <<'EOF'
# Copy these 3 values from Vercel > auto-shop-receptionist > Settings > Environment Variables
MONGODB_URI=
AUDIENCELAB_API_KEY=
GHL_API_TOKEN=
APP_URL=https://my.emilytix.com
PUBLIC_BASE_URL=https://my.emilytix.com
EOF
  chmod 600 "$DIR/.env"
fi

cat > /etc/systemd/system/radar-worker.service <<EOF
[Unit]
Description=Emilytix Buyer Radar daily worker
After=network-online.target
[Service]
Type=oneshot
WorkingDirectory=$DIR
ExecStartPre=/bin/bash -c 'git -C $DIR pull -q --ff-only && (git -C $DIR diff --quiet HEAD@{1} HEAD -- package-lock.json 2>/dev/null || npm ci --omit=dev --no-audit --no-fund --silent) || true'
ExecStart=/usr/bin/node $DIR/scripts/radar-worker.js
Nice=10
EOF

# 3am Pacific, then every hour until 9am: picks up where it stopped; exits at once when today is done
cat > /etc/systemd/system/radar-worker.timer <<'EOF'
[Unit]
Description=Run the Buyer Radar worker every morning
[Timer]
OnCalendar=*-*-* 03..09:00:00 America/Los_Angeles
Persistent=true
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now radar-worker.timer
echo
echo "Installed. Next: nano $DIR/.env  (paste the 3 keys), then test:"
echo "  systemctl start --no-block radar-worker && journalctl -u radar-worker -f"
