# 세션 관리 서버

브라우저 세션을 여러 개 띄우고 관리하는 서버입니다. 세션마다 steel-browser 컨테이너를 하나씩 띄우고, 모든 요청을 비밀 키로 확인한 뒤 해당 세션으로 보냅니다. steel-browser 자체는 세션을 하나만 다루므로, 여기서는 세션 하나를 실행하는 일꾼으로 씁니다.

- 세션끼리 쿠키, 파일, 네트워크를 공유하지 않습니다.
- 동시에 3개까지 뜹니다. 한도를 넘으면 실행 중인 세션은 그대로 두고 새 요청을 429로 거절합니다.
- 시간이 다 되거나 브라우저가 비정상 종료되면 컨테이너와 네트워크를 지우고 이유를 남깁니다.
- 세션 브라우저는 집이나 회사 네트워크의 다른 기기에 접속하지 못합니다.

## Ubuntu에 설치하기

1. Docker를 설치합니다. [공식 안내](https://docs.docker.com/engine/install/ubuntu/)를 따르면 재부팅 뒤에도 Docker가 자동으로 시작됩니다. 아래 명령은 `sudo`를 붙이거나, 계정을 `docker` 그룹에 넣고 실행합니다.

2. 코드를 받고 비밀 키를 만듭니다.

   ```bash
   git clone https://github.com/94soon/steel-browser.git
   cd steel-browser/manager
   echo "API_KEY=$(openssl rand -hex 32)" > .env
   chmod 600 .env
   ```

3. 실행합니다. 처음에는 이미지를 만드느라 몇 분 걸립니다.

   ```bash
   docker compose up -d --build
   ```

4. 같은 컴퓨터에서 <http://localhost:3000>을 열고 `.env`의 키를 넣으면 관리 페이지가 나옵니다.

서버는 그 컴퓨터 안에서만 열립니다. 다른 컴퓨터에서 쓰려면 그 컴퓨터에서 SSH 터널을 열고 <http://localhost:3000>에 접속합니다.

```bash
ssh -N -L 3000:localhost:3000 사용자@서버주소
```

재부팅하면 관리 서버가 자동으로 다시 시작합니다. 재부팅 전에 있던 세션은 이어지지 않습니다.

| 하고 싶은 일 | `manager` 폴더에서 실행 |
| --- | --- |
| 상태와 기록 보기 | `docker compose ps`, `docker compose logs -f manager` |
| 업데이트 | `git pull && docker compose up -d --build` |
| 끄기 (모든 세션도 종료) | `docker compose down` |

## 설정

`.env`에 적고 `docker compose up -d`를 다시 실행합니다. 전체 목록은 [`.env.example`](.env.example)에 있습니다.

| 이름 | 기본값 | 뜻 |
| --- | --- | --- |
| `MAX_SESSIONS` | 3 | 동시에 띄울 수 있는 세션 수 |
| `BROWSER_MEMORY_MB` | 2048 | 세션 하나가 쓸 수 있는 최대 메모리 |
| `SESSION_TIMEOUT_MS` | 1800000 (30분) | 요청에 `timeout`이 없을 때의 자동 종료 시간 |
| `CHROME_SANDBOX` | true | Chrome 자체 보호 기능(샌드박스)을 쓸지. 이 기능 때문에 브라우저가 뜨지 않는 컴퓨터에서만 끔 |
| `ALLOW_PRIVATE_NETWORKS` | false | 세션 브라우저가 집이나 회사 네트워크에 접속해도 되는지 |
| `PUBLIC_URL` | `http://localhost:3000` | 다른 주소로 접속할 때 그 주소 |

빈 페이지 하나에 약 450MB를 쓰고, 무거운 사이트에서는 더 씁니다. 기본값은 최대 6GB까지 쓰므로 메모리 8GB 컴퓨터에 맞습니다. 16GB라면 `MAX_SESSIONS=6` 정도까지, 4GB라면 1로 둡니다.

## API

키는 `steel-api-key` 헤더나 `Authorization: Bearer`로 보냅니다. 경로는 steel-browser와 같습니다.

```bash
curl -X POST http://localhost:3000/v1/sessions \
  -H "steel-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{"timeout": 600000}'
```

| 요청 | 하는 일 |
| --- | --- |
| `POST /v1/sessions` | 세션 만들기. steel-browser의 옵션에 `timeout`(밀리초)을 더해 받음 |
| `GET /v1/sessions`, `GET /v1/sessions/:id` | 목록, 상태 |
| `POST /v1/sessions/:id/release` | 그 세션만 종료 |
| `POST /v1/sessions/release` | 내 세션 모두 종료 |
| `POST /v1/sessions/:id/commands` | 클릭, 입력 같은 명령 실행 |
| `POST /v1/sessions/:id/scrape`, `screenshot`, `pdf` | 지금 페이지 읽기 |
| `/v1/sessions/:id/files`, `context`, `live-details`, `recording` | steel-browser로 전달 |

응답의 `debugUrl`은 실시간 화면, `websocketUrl`은 Puppeteer나 Playwright의 CDP 연결 주소입니다. 두 주소에는 그 세션만 볼 수 있는 토큰이 들어 있어서 **주소를 아는 사람은 세션이 끝날 때까지 키 없이도 그 브라우저를 조작할 수 있습니다.** 다른 사람에게 보여 주지 마세요.

저장된 프로필(`persist`, `userDataDir`)과 Selenium은 아직 지원하지 않아 400으로 거절합니다.

## 보안에서 알아둘 점

- 관리 서버는 컨테이너를 띄우려고 Docker 소켓을 씁니다. 이 권한은 그 컴퓨터의 관리자 권한과 같으므로, 서버를 인터넷에 바로 열지 마세요.
- 세션 컨테이너는 관리자(root)가 아닌 사용자로, 추가 권한 없이 실행합니다. 그래야 Chrome의 샌드박스가 켜집니다. 샌드박스에 필요한 시스템 호출만 [`seccomp/browser.json`](seccomp/README.md)에서 Docker 기본값에 더해 허용합니다.
- 브라우저가 연 웹페이지도 같은 컨테이너 안의 steel-browser에 접속할 수는 있습니다. 그래서 세션마다 임의의 토큰(`API_TOKEN`)을 만들고, 토큰이 없는 요청은 steel-browser가 거절합니다. 페이지가 다른 사이트의 쿠키를 읽지 못하게 막는 장치입니다.
- 사설 네트워크 차단은 세션 컨테이너의 네트워크에 거는 방화벽 규칙입니다. 규칙을 걸지 못하면 세션을 시작하지 않습니다. DNS(53번 포트)는 공유기가 맡는 경우가 많아 열어 둡니다.

## 개발

```bash
npm ci
npm test              # 가짜 브라우저로 빠르게
npm run test:docker   # 실제 컨테이너로. 위의 docker compose build를 먼저 실행
```

| 파일 | 맡은 일 |
| --- | --- |
| `src/sessions.ts` | 세션의 시작과 끝, 한도, 타임아웃, 정리 |
| `src/runners/runner.ts` | 브라우저를 띄우는 방식의 공통 틀. Kubernetes 등은 이것을 새로 구현 |
| `src/runners/docker.ts` | Docker로 띄우기 |
| `src/auth.ts` | 요청한 사람 확인. Google 로그인은 여기에 추가 |
| `src/app.ts`, `src/proxy.ts` | API와 세션으로의 전달 |
