#!/bin/sh
# Gives new browsers the newest Chrome, or one that was used before. Open browsers keep theirs, and
# the server goes on running. Works on macOS and Linux.
#
#   ./update-chrome.sh                   the newest Chrome
#   ./update-chrome.sh list              the versions that are kept here
#   ./update-chrome.sh 156.0.8078.159    back to one of them
set -eu
cd "$(dirname "$0")"

browser=steel-session-browser
chrome=steel-session-chrome
override=compose.override.yml
mark="# Written by update-chrome.sh. Delete this file to build with any Chrome again."
kept=3

fail() {
  echo "$1" >&2
  exit 1
}
version_of() {
  docker run --rm --network none --entrypoint chromium "$1" --version |
    sed -n 's/^Chromium \([0-9.]*\).*/\1/p'
}
versions() {
  docker image ls "$chrome" --format '{{.Tag}}' | grep '^[0-9]' | sort -t . -k 1,1nr -k 2,2nr -k 3,3nr -k 4,4nr
}

docker info >/dev/null 2>&1 || fail "Docker에 연결할 수 없어요. Docker를 켠 뒤 다시 실행하세요."
docker image inspect "$browser:local" steel-session-manager:local >/dev/null 2>&1 ||
  fail "먼저 서버를 설치하세요: docker compose up -d --build"
if [ -e "$override" ] && ! grep -qxF "$mark" "$override"; then
  fail "$override 파일을 이미 다른 용도로 쓰고 있어서 멈췄어요. 아무것도 바꾸지 않았어요."
fi

now=$(version_of "$browser:local")
[ -n "$now" ] || fail "지금 쓰는 Chrome의 버전을 알 수 없어요. 아무것도 바꾸지 않았어요."

if [ "${1:-}" = list ]; then
  echo "새 브라우저가 쓰는 Chrome: $now"
  echo "보관 중인 버전:"
  versions | sed 's/^/  /'
  exit 0
fi

# Keeps the Chrome that is used now, so that it is possible to go back to it.
if ! docker image inspect "$chrome:$now" >/dev/null 2>&1; then
  printf 'FROM %s\nUSER root\nRUN rm -rf /app && mkdir /app\n' "$browser:local" |
    docker build -q -t "$chrome:$now" - >/dev/null
fi

if [ $# -gt 0 ]; then
  new=$1
  docker image inspect "$chrome:$new" >/dev/null 2>&1 ||
    fail "$new 버전은 여기에 없어요. ./update-chrome.sh list 로 확인하세요."
else
  echo "새 Chrome을 받고 있어요. 몇 분 걸려요."
  docker build --target chrome --build-arg "CHROME_REFRESH=$(date +%s)" \
    -f ../api/Dockerfile -t "$chrome:new" ..
  new=$(version_of "$chrome:new")
  [ -n "$new" ] || fail "받은 Chrome의 버전을 알 수 없어요. 아무것도 바꾸지 않았어요."
  docker tag "$chrome:new" "$chrome:$new"
  docker rmi "$chrome:new" >/dev/null
fi
if [ "$new" = "$now" ]; then
  echo "이미 Chrome $now 을(를) 쓰고 있어요."
  exit 0
fi

docker build --build-arg "CHROME_IMAGE=$chrome:$new" -f ../api/Dockerfile -t "$browser:trial" ..

echo "Chrome $new 으로 브라우저 하나를 열어 시험하고 있어요."
if ! tried=$(docker compose run --rm --no-deps -T -e "BROWSER_IMAGE=$browser:trial" manager \
  node --disable-warning=ExperimentalWarning build/try-browser.js) || [ "$tried" != "$new" ]; then
  docker rmi "$browser:trial" >/dev/null 2>&1 || true
  fail "시험에 실패해서 바꾸지 않았어요. 새 브라우저는 계속 Chrome $now 을(를) 써요."
fi

# From here on, new browsers get it. The file keeps the choice for later updates of the server.
cat >"$override" <<EOF
$mark
services:
  browser-image:
    build:
      args:
        CHROME_IMAGE: $chrome:$new
EOF
docker tag "$browser:trial" "$browser:local"
docker rmi "$browser:trial" >/dev/null

versions | grep -vxF -e "$new" -e "$now" | tail -n "+$((kept - 1))" | while read -r old; do
  docker rmi "$chrome:$old" >/dev/null 2>&1 || true
done

echo "이제 새 브라우저는 Chrome $new 을(를) 써요. 이미 열린 브라우저는 닫힐 때까지 그대로예요."
echo "문제가 있으면 이렇게 되돌리세요: ./update-chrome.sh $now"
