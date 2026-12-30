# 내 기기에서만 접속되는 클라우드 서버에 올리기

steel-browser의 API에는 인증이 없습니다. 그래서 이 설정은 포트를 서버 안쪽(`127.0.0.1`)에만 열고,
같은 Tailscale 네트워크에 있는 기기에서만 HTTPS로 접속하게 합니다.

특정 클라우드에 묶이지 않습니다. 직접 접속할 수 있는 Ubuntu 24.04 서버면 됩니다.

## 필요한 것

- Ubuntu 24.04 서버 (메모리 4GB, 디스크 20GB 이상, x86_64 또는 ARM)
- Tailscale 계정, 그리고 접속할 PC나 휴대폰에 설치한 Tailscale 앱

## 설치

서버에서 실행합니다.

```bash
git clone https://github.com/94soon/steel-browser.git
cd steel-browser
./deploy/private/setup.sh
```

도중에 Tailscale 로그인 링크가 나오면 브라우저에서 열어 로그인합니다. HTTPS가 꺼져 있으면 켜는 링크도 나옵니다.
끝나면 `https://<서버 이름>.<내 네트워크>.ts.net/ui` 주소가 표시됩니다.

클라우드 방화벽에서 3000번과 9223번 포트를 열 필요는 없습니다. SSH(22번)만 있으면 됩니다.

## Tailscale 없이 쓰기

단일 PC에서는 `docker compose -f deploy/private/compose.yml up -d --build`를 실행하고
`http://localhost:3000/ui`를 엽니다. 서버에서도 같은 명령으로 띄운 뒤 SSH 터널로 접속할 수 있습니다.

```bash
ssh -L 3000:localhost:3000 -L 9223:localhost:9223 ubuntu@<서버 주소>
```

## 운영

| 할 일     | `deploy/private`에서 실행할 명령 |
| --------- | -------------------------------- |
| 로그 보기 | `docker compose logs -f`         |
| 멈추기    | `docker compose down`            |
| 업데이트  | `git pull && ./setup.sh`         |

- 한 번에 세션 하나만 돌아갑니다. 새 세션을 만들면 기존 세션은 끝납니다.
- 방문한 주소와 요청 내용이 컨테이너 로그에 남습니다. 최대 60MB까지만 보관합니다.
- 로그인 상태는 서버에 따로 저장하지 않습니다. 세션이 끝나거나 컨테이너를 다시 만들면 사라질 수 있습니다.
