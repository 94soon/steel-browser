#!/bin/sh
# Starts everything and opens the MCP server to the internet at a temporary address, so that
# claude.ai can reach it. Run it again to see the address. Works on macOS and Linux.
set -eu
cd "$(dirname "$0")"

if ! docker info >/dev/null 2>&1; then
  echo "Docker에 연결할 수 없어요. Docker Desktop을 켠 뒤 다시 실행하세요." >&2
  exit 1
fi

if [ ! -f .env ]; then
  (umask 077 && echo "API_KEY=$(openssl rand -hex 32)" >.env)
fi

# A tunnel that was stopped still has its old address in its log. A running one keeps its address.
docker compose --profile tunnel rm -f tunnel >/dev/null 2>&1 || true

echo "준비하고 있어요. 처음에는 10분 넘게 걸릴 수 있어요."
docker compose --profile tunnel up -d --build

# Asking for the address before it works would make this computer remember that it doesn't, so
# this reads the tunnel's own log instead.
url=""
tries=0
while [ "$tries" -lt 60 ]; do
  log=$(docker compose --profile tunnel logs --no-log-prefix tunnel 2>/dev/null || true)
  url=$(printf '%s\n' "$log" | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' |
    grep -v '//api\.' | tail -n 1 || true)
  if [ -n "$url" ] && printf '%s\n' "$log" | grep -q 'Registered tunnel connection'; then
    break
  fi
  url=""
  tries=$((tries + 1))
  sleep 1
done
if [ -z "$url" ]; then
  echo "임시 주소를 만들지 못했어요. 이 명령으로 이유를 볼 수 있어요: docker compose logs tunnel" >&2
  exit 1
fi

cat <<EOF

준비됐어요. claude.ai의 [Customize > Connectors > Add custom connector]에 넣으세요.

  주소:    $url/mcp
  비밀 키: $(sed -n 's/^API_KEY=//p' .env)

비밀 키는 연결할 때 열리는 승인 페이지에만 입력하세요. 대화에는 붙여 넣지 마세요.

  관리 페이지 (이 컴퓨터에서만): http://localhost:$(sed -n 's/^PORT=//p' .env | grep . || echo 3000)
  인터넷 주소 닫기:              docker compose stop tunnel
  모두 끄기:                     docker compose --profile tunnel down
EOF
