#!/usr/bin/env bash
# Sets up steel-browser on a fresh Ubuntu server, reachable only from your own
# Tailscale devices. Safe to run again, for example after `git pull`.
set -euo pipefail

cd "$(dirname "$0")"

if [ "$(id -u)" -ne 0 ]; then
  exec sudo -- bash "$(pwd)/$(basename "$0")" "$@"
fi

step() { printf '\n==> %s\n' "$1"; }

step "Installing Docker"
if ! docker compose version >/dev/null 2>&1 || ! docker buildx version >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -yq docker.io docker-compose-v2 docker-buildx
fi
command -v jq >/dev/null || { apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -yq jq; }
systemctl enable --now docker

step "Blocking the cloud metadata address from containers"
# Only HTTP: Oracle Cloud serves DNS on the same address.
cat >/etc/systemd/system/steel-block-metadata.service <<'UNIT'
[Unit]
Description=Block the cloud metadata endpoint from Docker containers
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -C DOCKER-USER -d 169.254.169.254 -p tcp --dport 80 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254 -p tcp --dport 80 -j DROP'

[Install]
WantedBy=multi-user.target docker.service
UNIT
systemctl daemon-reload
systemctl enable steel-block-metadata.service
systemctl restart steel-block-metadata.service

step "Connecting this server to your Tailscale network"
if ! command -v tailscale >/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if [ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" != "Running" ]; then
  echo "Open the link below in your browser and sign in."
  tailscale up --hostname="${TS_HOSTNAME:-steel-browser}"
fi

# If HTTPS is off for your Tailscale network, these print a link to turn it on.
tailscale serve --bg --https=443 http://127.0.0.1:3000
tailscale serve --bg --https=9223 http://127.0.0.1:9223

domain="$(tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")')"
if [ -z "$domain" ] || [ "$domain" = "null" ]; then
  echo "Tailscale gave this server no name. Turn on MagicDNS and run this again:" >&2
  echo "https://login.tailscale.com/admin/dns" >&2
  exit 1
fi

cat >.env <<ENV
DOMAIN=$domain
CDP_DOMAIN=$domain:9223
USE_SSL=true
ENV

step "Building and starting steel-browser (the first build takes several minutes)"
docker compose up -d --build --wait

step "Ready"
echo "Open this from a device on your Tailscale network:"
echo "  https://$domain/ui"
