# 세션 관리 서버

브라우저 세션을 여러 개 띄우고 관리하는 서버입니다. 세션마다 steel-browser 컨테이너를 하나씩 띄우고, 모든 요청을 비밀 키로 확인한 뒤 해당 세션으로 보냅니다. steel-browser 자체는 세션을 하나만 다루므로, 여기서는 세션 하나를 실행하는 일꾼으로 씁니다.

- 세션끼리 쿠키, 파일, 네트워크를 공유하지 않습니다.
- 동시에 3개까지 뜹니다. 한도를 넘으면 실행 중인 세션은 그대로 두고 새 요청을 429로 거절합니다.
- AI가 연 브라우저는 그 브라우저를 연 대화만 씁니다. 다른 대화는 보거나 조작하거나 닫지 못합니다.
- 15분 동안 아무도 쓰지 않는 AI의 브라우저는 일시정지하고, 그대로 1시간이 지나면 닫습니다.
- 대화 속 실시간 화면이나 관리 페이지에서 사람이 브라우저를 넘겨받아 직접 조작하고, AI에게 돌려줄 수 있습니다.
- 관리 페이지의 `Show details`에서 브라우저가 언제, 어느 제한 때문에 닫히는지 보고 30분씩 늘릴 수 있습니다. 늘린 시간 동안은 쓰지 않아도 열려 있고, 서버를 업데이트해도 그대로입니다. 연 때부터 `MAX_SESSION_TIMEOUT_MS`(기본 24시간)까지만 늘어납니다. AI는 늘릴 수 없고, 5분이 남지 않으면 답에서 알려 줍니다.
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

관리 페이지는 steel-browser의 원래 화면([`ui/`](../ui/README.md))에 여러 세션 관리를 더한 것입니다. 왼쪽 목록에서 세션을 고르면 그 세션의 실시간 화면, 로그, 다시 보기, 개발자 도구를 쓸 수 있습니다. 로그와 다시 보기는 세션이 끝나면 함께 지워집니다.

서버는 그 컴퓨터 안에서만 열립니다. 다른 컴퓨터에서 쓰려면 그 컴퓨터에서 SSH 터널을 열고 <http://localhost:3000>에 접속합니다.

```bash
ssh -N -L 3000:localhost:3000 사용자@서버주소
```

재부팅하면 관리 서버가 자동으로 다시 시작합니다. 재부팅 전에 있던 세션은 이어지지 않습니다.

| 하고 싶은 일 | `manager` 폴더에서 실행 |
| --- | --- |
| 상태와 기록 보기 | `docker compose ps`, `docker compose logs -f manager` |
| 업데이트 | `git pull && docker compose up -d --build` |
| 새 Chrome으로 바꾸기 | `./update-chrome.sh` |
| 끄기 (모든 세션도 종료) | `./stop.sh` |

### 브라우저를 닫지 않는 업데이트

업데이트하거나 `.env`를 바꿔 다시 실행해도 열린 브라우저는 그대로 있습니다. 새 관리 서버가 조작 키, 닫히는 시각, 끊어 둔 AI 접근, 끝난 세션 목록을 이어받습니다.

- 관리 서버가 바뀌는 몇 초 동안은 접속이 안 됩니다. AI가 실행 중이던 단계는 25초까지 기다렸다가 답하고, 그동안 새로 온 요청에는 잠시 뒤 다시 보내라고 답합니다. 실시간 화면은 잠깐 끊겼다가 돌아옵니다.
- 열리는 중이던 브라우저는 닫습니다.
- 이미 열린 브라우저는 닫힐 때까지 예전 Chrome을 씁니다. `PUBLIC_URL`이나 `PORT`를 바꿨다면 그 전에 연 브라우저의 실시간 화면 링크는 통하지 않습니다.
- **`docker compose down`만으로는 브라우저가 닫히지 않습니다.** 업데이트와 구별할 수 없기 때문입니다. 완전히 끌 때는 `./stop.sh`를 씁니다. 관리 서버 없이 남은 브라우저는 `MAX_SESSION_TIMEOUT_MS`(기본 24시간)가 조금 지나면 스스로 꺼집니다.

### Chrome 업데이트와 되돌리기

서버는 하루에 한 번 새 Chrome이 나왔는지 보고, 나왔으면 관리 페이지 왼쪽 아래에 알립니다. 스스로 바꾸지는 않습니다. 한 번 바꾼 뒤로는 서버를 업데이트해도 고른 Chrome을 그대로 씁니다.

```bash
./update-chrome.sh                   # 새 Chrome으로
./update-chrome.sh list              # 보관 중인 버전 보기
./update-chrome.sh 156.0.8078.159    # 그 버전으로 되돌리기
```

- 새 Chrome으로 브라우저 하나를 열어 페이지 열기, 입력, 캡처를 해 본 뒤, 모두 되면 새 브라우저에만 씁니다. 안 되면 아무것도 바꾸지 않습니다.
- 서버는 멈추지 않고, 열린 브라우저는 닫힐 때까지 쓰던 Chrome을 씁니다. 어느 버전인지는 `Show details`에 나옵니다.
- 예전 Chrome에 심각한 보안 문제가 있으면, 관리 페이지 왼쪽 아래의 `… on another Chrome`에서 그 Chrome을 쓰는 브라우저를 모두 닫을 수 있습니다. 5분 뒤나 바로를 고르고, 시간이 되기 전에는 취소할 수 있습니다. 실행 중인 단계는 1분까지 기다립니다. **로그인과 열린 페이지는 새 브라우저로 옮기지 않으므로 사라집니다.**
- 최근 버전 세 개를 보관합니다. 고른 버전은 `compose.override.yml`에 적혀 서버를 업데이트해도 그대로입니다. 보관한 버전을 직접 지워서 빌드가 안 되면 이 파일을 지우고 다시 빌드하세요.

## Claude에 연결하기

Claude 같은 AI 앱이 MCP로 브라우저를 열고 조작합니다. MCP 서버는 관리 페이지와 다른 포트(3001)를 쓰고, 그 포트로는 관리 페이지, 세션 API, 실시간 화면 링크에 접속할 수 없습니다.

| 앱 | 연결 방법 | 대화 안 실시간 화면 |
| --- | --- | --- |
| claude.ai, Claude 데스크톱과 모바일 앱의 대화 | 인터넷에서 닿는 주소와 승인 페이지 | 나옴 |
| Claude Code | 같은 컴퓨터에서 비밀 키 | 안 나옴. 관리 페이지에서 보기 |

### claude.ai

Claude는 Anthropic 서버에서 접속하므로 인터넷에서 닿는 HTTPS 주소가 필요합니다. 아래 명령이 서버를 켜고 Cloudflare의 임시 주소를 만듭니다. 가입과 비용은 없습니다.

```bash
./connect-claude.sh
```

1. claude.ai의 **Customize > Connectors**에서 **Add custom connector**를 누르고, 출력된 주소를 넣습니다. 인증 방식을 묻는다면 **Sign in now**를 고릅니다.
2. **Connect**를 누르면 승인 페이지가 열립니다. 돌아갈 곳이 `claude.ai`인지 보고 비밀 키를 넣습니다.
3. 새 대화의 **+ > Connectors**에서 켜고, 브라우저로 할 일을 부탁합니다.

`docker compose stop tunnel`을 실행하거나 컴퓨터를 다시 켜면 임시 주소가 사라집니다. 명령을 다시 실행하면 **새 주소**가 나오므로 커넥터도 지우고 다시 추가해야 합니다. 가끔 시험할 때만 알맞습니다.

계속 쓸 서버에는 주소가 바뀌지 않는 방법이 좋습니다. Tailscale Funnel은 무료 요금제에서도 쓸 수 있지만 가입해야 합니다. 서버에 Tailscale을 설치하고 `tailscale funnel --bg 3001`을 실행한 뒤, 나온 주소를 `.env`의 `MCP_PUBLIC_URL`에 넣습니다.

### Claude Code

서버와 같은 컴퓨터의 `manager` 폴더에서 한 번 실행합니다.

```bash
claude mcp add --scope user --transport http browser http://localhost:3001/mcp \
  --header "Authorization: Bearer $(sed -n 's/^API_KEY=//p' .env)"
```

### AI가 쓰는 도구

| 도구 | 하는 일 |
| --- | --- |
| `open_browser`, `show_browser`, `close_browser` | 브라우저 열기, 실시간 화면 다시 보기, 닫기 |
| `navigate`, `act` | 주소 열기, 클릭과 입력 등 여러 단계를 한 번에 실행 |
| `read_page`, `screenshot` | 페이지 내용, 탭 목록, PDF의 글 읽기, 화면 찍기 |
| `read_errors` | 콘솔 오류와 실패한 요청을 최근 것부터 읽기. 기본 20개, 최대 100개 |
| `run_script` | 페이지에서 JavaScript 실행. `MCP_ALLOW_SCRIPTS=true`일 때만 있음 |

로그인, 봇 확인, 인증 코드, QR 코드, 휴대전화 승인이 필요한 페이지가 나오면 답에 그 이유를 적고, 사람에게 넘기라고 AI에게 알려 줍니다. 여섯 자리 코드와 QR 코드는 AI가 처리하지 않습니다. 페이지의 글과 입력칸을 보고 짐작하는 것이라 놓치거나 잘못 알릴 수 있습니다.

조작한 뒤에는 바뀐 부분만 돌려주고, 같은 요청이 두 번 오면 한 번만 실행합니다. 파일 올리기와 내려받기는 아직 없습니다.

PDF는 주소를 열거나 링크를 누른 뒤 `read_page`의 `pdf`로 읽습니다. Chrome이 PDF를 화면에 띄우지 않고 세션 안에 내려받으므로 실시간 화면은 그대로 있습니다. 스캔한 그림뿐인 PDF, 비밀번호가 걸린 PDF, 50MB가 넘는 PDF는 읽지 못하고 그 이유를 알려 줍니다.

### AI가 읽는 오류

`read_errors`는 그 브라우저의 모든 탭에서 생긴 콘솔 오류, 잡히지 않은 예외, 실패한 요청(HTTP 400 이상 포함)을 보여 줍니다. 최근 200개까지 브라우저 컨테이너의 메모리에만 두고, 세션이 끝나면 지웁니다.

비밀 값은 컨테이너 안에서 `••••••••`로 가린 뒤에 내보냅니다.

- 주소의 `?`와 `#` 뒤, 주소에 든 아이디와 비밀번호는 지웁니다.
- 페이지의 입력칸에 쓴 글과 브라우저에 있는 쿠키 값은 오류 문장에 나오면 가립니다. 영문과 숫자 네 글자, 한글 두 글자부터 기억합니다. 비밀번호와 카드 칸은 세 글자부터입니다.
- 오류 문장에 든 JSON의 값, `token=`이나 `password:` 뒤의 값, 긴 무작위 글자, 여섯 자리 이상 숫자도 가립니다. 그래서 비밀이 아닌 값이 가려질 때도 있습니다.
- 페이지가 값을 다른 모양으로 바꿔서 적으면 가리지 못할 수 있습니다. 예를 들어 입력한 글의 일부만 적거나, 다른 사이트의 프레임에서 입력한 글을 바깥 페이지가 적는 경우입니다.

관리 페이지의 로그는 사람이 보는 것이라 가리지 않습니다.

### 사람이 직접 조작하기

대화 속 실시간 화면의 **직접 조작하기**나 관리 페이지의 **Take control**을 누르면 사람이 브라우저를 넘겨받습니다.

- AI가 실행 중이던 단계는 멈추고, 돌려줄 때까지 AI는 조작도 화면 보기도 할 수 없습니다. 남은 시간이 30분보다 짧으면 30분으로 늘립니다.
- **AI에게 돌려주기**(**Hand back to AI**)를 누른 뒤 대화에서 계속하라고 말하면 됩니다. AI는 그때의 페이지를 새로 읽고 시작합니다.
- 사람이 입력한 값은 그 브라우저가 닫힐 때까지 AI가 읽는 글과 화면에서 `••••••••`로 가리고, 로그에도 남기지 않습니다. 페이지가 값을 다른 모양으로 바꿔 보여 주면 가리지 못할 수 있습니다.
- 대화 속 화면과 서버는 화면, 클릭, 입력을 모두 암호화해서 주고받습니다. AI 앱과 터널은 내용을 읽을 수 없습니다. 입력하기 전에는 어느 사이트에 입력하는지 확인받습니다.
- **대화 속 화면에서 글자를 입력하는 기능은 기본으로 꺼져 있습니다.** `CHAT_TYPING=true`로 켭니다. 클릭과 스크롤은 켜져 있습니다. 관리 페이지에서는 언제나 입력할 수 있습니다.
- 페이지가 `confirm()` 같은 창으로 물으면 화면 위에 질문과 **확인**, **취소**가 나옵니다. 글자를 받는 창은 기본값으로만 답할 수 있습니다.
- 한 브라우저는 한 번에 한 화면에서만 조작합니다. 다른 대화 화면에서 열면 먼저 연 화면에는 **여기서 계속하기**가 나옵니다.

### 일시정지

일시정지한 브라우저는 열린 페이지와 로그인을 그대로 둔 채 멈춥니다. CPU를 쓰지 않지만 메모리와 자리 하나는 계속 차지합니다.

- 아무도 쓰지 않아 멈춘 브라우저는 AI의 다음 요청에 저절로 이어집니다. 사람이 멈춘 브라우저는 사람만 **Resume**으로 이어 갈 수 있습니다.
- 1시간(`PAUSE_TIMEOUT_MS`)이 지나면 닫습니다. 멈춘 시간만큼 닫히는 시각을 늦추지만 `MAX_SESSION_TIMEOUT_MS`는 넘지 않습니다.
- 자리가 모두 차면, 아무도 쓰지 않아 멈춘 브라우저 가운데 가장 오래된 것을 닫고 새로 엽니다.
- 관리 페이지 왼쪽 아래의 **Pause all browsers**로 모두 한 번에 멈춥니다.
- 사이트가 로그인을 스스로 끊거나, 멈춘 동안 연결이 끊겨 페이지를 새로 고쳐야 할 수 있습니다.

### 막은 사이트

악성 사이트로 알려진 주소는 Cloudflare의 DNS(`1.1.1.2`)로 막습니다. 악성 사이트나 내부망에 접속하려다 막히면 관리 페이지에 사이트 이름과 시각을 보여 주고 AI에게도 알립니다. 전체 주소는 남기지 않습니다. 집이나 회사에서 쓰는 DNS를 그대로 쓰려면 `BROWSER_DNS=system`으로 바꿉니다.

### 대화마다 나누기

`open_browser`는 그 브라우저의 **조작 키**(`browser_key`)를 돌려줍니다. 조작, 캡처, 오류 읽기, 실시간 화면, 닫기에 모두 이 키가 필요하고, 키는 브라우저를 연 대화에만 나갑니다. 관리 페이지와 기록에 보이는 세션 ID로는 AI가 아무것도 할 수 없습니다.

- AI에게는 브라우저 목록을 주지 않습니다. 전체 목록은 관리 페이지에만 있습니다.
- 대화가 키를 잃으면 새 브라우저를 열어야 합니다. 옛 브라우저는 쓰지 않으면 일시정지했다가 닫힙니다.
- 관리 페이지의 **Details > AI access > Turn off**로 키를 끊을 수 있습니다. 브라우저는 열려 있어서 사람은 계속 쓸 수 있습니다. 이미 실행 중인 단계는 끝까지 실행되므로, 바로 멈추려면 **Release session**을 누릅니다.
- 브라우저가 열려 있는 동안에는 같은 자리의 **Turn on**으로 다시 켤 수 있습니다. 원래 열었던 대화의 키만 다시 통하고, AI는 스스로 켤 수 없습니다.
- 관리 페이지나 API로 연 브라우저에는 조작 키가 없어서 AI가 쓸 수 없습니다.
- 서버는 어느 대화가 보낸 요청인지 알 수 없고 키만 확인합니다. 키를 다른 대화에 직접 알려 주면 거기서도 쓸 수 있습니다.

클릭, 입력, AI의 도구 호출은 쓰는 것으로 치고, 화면을 보고만 있는 것은 치지 않습니다.

## 설정

`.env`에 적고 `docker compose up -d`를 다시 실행합니다. 전체 목록은 [`.env.example`](.env.example)에 있습니다.

| 이름 | 기본값 | 뜻 |
| --- | --- | --- |
| `MAX_SESSIONS` | 3 | 동시에 띄울 수 있는 세션 수 |
| `BROWSER_MEMORY_MB` | 2048 | 세션 하나가 쓸 수 있는 최대 메모리 |
| `SESSION_TIMEOUT_MS` | 1800000 (30분) | 요청에 `timeout`이 없을 때의 자동 종료 시간 |
| `IDLE_TIMEOUT_MS` | 900000 (15분) | 아무도 쓰지 않을 때 일시정지하기까지의 시간 |
| `PAUSE_TIMEOUT_MS` | 3600000 (1시간) | 일시정지한 뒤 닫기까지의 시간. 0이면 쓰지 않는 브라우저를 일시정지하지 않고 바로 닫음. 사람이 누른 일시정지는 그때도 1시간 |
| `CHAT_TYPING` | false | 대화 속 화면에서 글자를 입력할 수 있는지 |
| `BROWSER_DNS` | `1.1.1.2,1.0.0.2` | 세션 브라우저가 쓰는 DNS 서버. `system`이면 이 컴퓨터의 설정. `ALLOW_PRIVATE_NETWORKS=true`면 기본값이 `system` |
| `CHROME_SANDBOX` | true | Chrome 자체 보호 기능(샌드박스)을 쓸지. 이 기능 때문에 브라우저가 뜨지 않는 컴퓨터에서만 끔 |
| `ALLOW_PRIVATE_NETWORKS` | false | 세션 브라우저가 집이나 회사 네트워크에 접속해도 되는지 |
| `PUBLIC_URL` | `http://localhost:3000` | 관리 페이지에 다른 주소로 접속할 때 그 주소 |
| `MCP_PUBLIC_URL` | 접속한 주소 | MCP 서버의 고정된 인터넷 주소 |
| `MCP_ALLOW_SCRIPTS` | false | AI가 페이지에서 JavaScript를 실행해도 되는지 |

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
| `POST /v1/sessions/:id/revoke`, `restore` | 그 세션을 연 AI의 접근 끊기, 다시 켜기 |
| `POST /v1/sessions/:id/extend` | 닫히는 시각을 30분 늦추기 |
| `POST /v1/sessions/:id/take`, `hand-back` | 사람이 넘겨받기, AI에게 돌려주기 |
| `POST /v1/sessions/:id/dialog/accept`, `dialog/dismiss` | 직접 조작하는 동안 페이지가 띄운 창에 답하기 |
| `POST /v1/sessions/:id/pause`, `resume` | 일시정지, 이어 가기 |
| `POST /v1/sessions/pause` | 모두 일시정지 |
| `POST /v1/chrome/switch`, `switch/cancel` | 새 브라우저와 다른 Chrome을 쓰는 세션을 `minutes`분(기본 5) 뒤에 닫기, 취소 |
| `POST /v1/sessions/release` | 내 세션 모두 종료 |
| `POST /v1/sessions/:id/commands` | 클릭, 입력 같은 명령 실행 |
| `POST /v1/sessions/:id/scrape`, `screenshot`, `pdf` | 지금 페이지 읽기 |
| `/v1/sessions/:id/files`, `context`, `live-details`, `recording` | steel-browser로 전달 |

응답의 `debugUrl`은 실시간 화면, `websocketUrl`은 Puppeteer나 Playwright의 CDP 연결 주소입니다. 두 주소에는 그 세션만 볼 수 있는 토큰이 들어 있어서 **주소를 아는 사람은 세션이 끝날 때까지 키 없이도 그 브라우저를 조작할 수 있습니다.** 다른 사람에게 보여 주지 마세요.

저장된 프로필(`persist`, `userDataDir`)과 Selenium은 아직 지원하지 않아 400으로 거절합니다.

## 보안에서 알아둘 점

- 관리 서버는 컨테이너를 띄우려고 Docker 소켓을 씁니다. 이 권한은 그 컴퓨터의 관리자 권한과 같으므로, 관리 페이지의 포트(3000)를 인터넷에 열지 마세요.
- 인터넷에 여는 것은 MCP 포트(3001)뿐입니다. 비밀 키나 승인으로 받은 토큰이 없으면 도구를 쓸 수 없습니다. 승인은 Claude의 정해진 주소와 사용자 컴퓨터의 프로그램에만 됩니다.
- 세션의 화면은 관리 페이지와 분리된 프레임에서만 보여 줍니다. 브라우저 컨테이너가 해킹되어도 관리 페이지의 비밀 키를 읽지 못하게 하려는 것입니다. 개발자 도구는 이 분리 안에서 켜지지 않아 새 탭에서 엽니다.
- 토큰은 1시간마다 새로 받고, 30일 동안 쓰지 않으면 다시 승인해야 합니다. 모든 연결을 바로 끊으려면 `.env`의 `API_KEY`를 바꾸고 `docker compose up -d`를 실행합니다. 열린 브라우저와 그 실시간 화면 링크는 남으므로, 키가 샌 것 같으면 `./stop.sh`를 먼저 실행합니다.
- 임시 주소로 오가는 내용은 Cloudflare를 거칩니다. 승인할 때 넣는 비밀 키와 AI가 읽는 페이지도 포함됩니다. 대화 속 실시간 화면과 거기서 한 조작은 암호화되어 읽을 수 없습니다.
- 대화 속 화면의 암호화는 AI 앱이 우리 화면을 그대로 보여 준다고 믿습니다. 화면을 바꿔치기하거나 앱 전용 도구를 AI에게 그대로 보여 주는 앱이라면 막지 못하므로, 믿는 앱에서만 쓰세요.
- 웹페이지에 숨은 지시문이 AI를 속일 수 있습니다. 결제나 전송처럼 되돌릴 수 없는 일은 Claude의 도구 승인을 켜 두고 확인하세요.
- 세션 컨테이너는 관리자(root)가 아닌 사용자로, 추가 권한 없이 실행합니다. 그래야 Chrome의 샌드박스가 켜집니다. 샌드박스에 필요한 시스템 호출만 [`seccomp/browser.json`](seccomp/README.md)에서 Docker 기본값에 더해 허용합니다.
- 브라우저가 연 웹페이지도 같은 컨테이너 안의 steel-browser에 접속할 수는 있습니다. 그래서 세션마다 임의의 토큰(`API_TOKEN`)을 만들고, 토큰이 없는 요청은 steel-browser가 거절합니다. 페이지가 다른 사이트의 쿠키를 읽지 못하게 막는 장치입니다.
- 사설 네트워크 차단은 세션 컨테이너의 네트워크에 거는 방화벽 규칙입니다. 규칙을 걸지 못하면 세션을 시작하지 않습니다. DNS(53번 포트)는 공유기가 맡는 경우가 많아 열어 둡니다.

## 개발

```bash
npm ci
(cd .. && npm ci && npm run build:manager -w ui)   # 관리 페이지
npm test              # 가짜 브라우저로 빠르게
npm run test:docker   # 실제 컨테이너로. 위의 docker compose build를 먼저 실행
```

PR을 올리면 GitHub Actions가 두 시험을 모두 돌립니다.

| 파일 | 맡은 일 |
| --- | --- |
| `src/sessions.ts` | 세션의 시작과 끝, 한도, 타임아웃, 정리 |
| `src/session-store.ts` | 세션 목록을 두는 곳. Docker 볼륨의 SQLite 파일이고, `STATE_DIR`이 없으면 메모리 |
| `src/index.ts`, `src/drain.ts` | 시작, 그리고 다음 관리 서버에 넘기기(`SIGTERM`)와 모두 닫기(`SIGINT`) |
| `src/runners/runner.ts` | 브라우저를 띄우는 방식의 공통 틀. Kubernetes 등은 이것을 새로 구현 |
| `src/runners/docker.ts` | Docker로 띄우기 |
| `src/chrome-watch.ts`, `src/try-browser.ts`, `update-chrome.sh` | 새 Chrome 알리기, 바꾸기 전에 열어 보기, 바꾸기와 되돌리기 |
| `src/auth.ts` | 요청한 사람 확인. Google 로그인은 여기에 추가 |
| `src/mcp/app.ts` | 인터넷에 여는 MCP 서버의 주소들 |
| `src/mcp/oauth.ts` | 승인과 토큰. Google 로그인은 승인 페이지의 비밀 키 확인을 대신함 |
| `src/mcp/tools.ts`, `src/mcp/commands.ts` | AI가 쓰는 도구, 페이지 조작과 결과 정리 |
| `src/mcp/errors-report.ts` | 오류 목록을 AI가 읽을 글로 정리. 비밀 값을 가리는 곳은 `../api/src/services/cdp/instrumentation/redact.ts` |
| `src/mcp/live-views.ts`, `src/mcp/live-frames.ts`, `public/live-view.html` | 대화 안 실시간 화면과 직접 조작 |
| `src/mcp/view-channel.ts`, `public/view-channel.js` | 그 화면과 서버 사이의 암호화 |
| `../api/src/services/human-control` | 누가 조작하는지, 사람이 입력한 값 가리기, 막힌 이유와 막은 사이트 알아내기 |
| `src/app.ts`, `src/proxy.ts` | API와 세션으로의 전달, 관리 페이지 |
| `../ui` | 관리 페이지 화면 |
