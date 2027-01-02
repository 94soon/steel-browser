#!/bin/sh
# Closes every browser and stops the server. "docker compose down" alone leaves browsers running,
# because it can't be told apart from an update.
set -eu
cd "$(dirname "$0")"

# The server closes the browsers, and "down" waits for it.
docker compose kill -s SIGINT manager >/dev/null 2>&1 || true
docker compose --profile tunnel down

# What is left when the server wasn't running.
label="label=dev.steel-browser.manager=default"
label_chrome="label=dev.steel-browser.manager.chrome=default"
docker ps -aq --filter "$label" | xargs -n 1 docker rm -fv >/dev/null 2>&1 || true
docker ps -aq --filter "$label_chrome" | xargs -n 1 docker rm -fv >/dev/null 2>&1 || true
docker network ls -q --filter "$label" | xargs -n 1 docker network rm >/dev/null 2>&1 || true
docker volume ls -q --filter "$label" | xargs -n 1 docker volume rm >/dev/null 2>&1 || true

left=$(docker ps -aq --filter "$label" | wc -l)
if [ "$left" -gt 0 ]; then
  echo "닫지 못한 브라우저가 ${left}개 있어요. docker ps로 확인하세요." >&2
  exit 1
fi
echo "브라우저를 모두 닫고 서버를 껐어요."
