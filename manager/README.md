# 세션 관리 서버

브라우저 세션을 여러 개 띄우고 관리하는 서버입니다. 세션마다 steel-browser 컨테이너를 하나씩 띄우고, 모든 요청을 비밀 키로 확인한 뒤 해당 세션으로 보냅니다. steel-browser 자체는 세션을 하나만 다루므로, 여기서는 세션 하나를 실행하는 일꾼으로 씁니다.

- 세션끼리 쿠키, 파일, 네트워크를 공유하지 않습니다.
- 동시에 3개까지 뜹니다. 한도를 넘으면 실행 중인 세션은 그대로 두고 새 요청을 429로 거절합니다.
- AI가 연 브라우저는 그 브라우저를 연 대화만 씁니다. 다른 대화는 보거나 조작하거나 닫지 못합니다.
- 15분 동안 아무도 쓰지 않는 브라우저는 닫습니다.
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
| 업데이트하기 전의 기록까지 보기 | `docker compose exec manager cat /data/logs/default.log` |
| 업데이트 | `git pull && docker compose up -d --build` |
| 새 Chrome으로 바꾸기 | `./update-chrome.sh` |
| 끄기 (모든 세션도 종료) | `./stop.sh` |

기록은 한 줄에 JSON 하나입니다. 업데이트해도 지워지지 않고, 10MB 파일 다섯 개까지 보관합니다. 꽉 찬 파일은 `default.log.1`처럼 번호가 붙습니다. 서버가 시작할 때마다 커밋을 남기고, 브라우저가 비정상으로 꺼지면 마지막 경고와 오류를 남깁니다. 주소의 `?` 뒤와 키는 남기지 않습니다.

### 브라우저를 닫지 않는 업데이트

업데이트하거나 `.env`를 바꿔 다시 실행해도 열린 브라우저는 그대로 있습니다. 새 관리 서버가 조작 키, 닫히는 시각, 끊어 둔 AI 접근, 끝난 세션 목록을 이어받습니다.

- 관리 서버가 바뀌는 1~2초 동안은 접속이 안 됩니다. AI가 실행 중이던 단계는 3초까지 기다렸다가 답합니다. 더 오래 걸리는 단계는 브라우저가 계속 실행하고, AI가 같은 요청을 다시 보내면 새 관리 서버가 그 결과를 돌려줍니다. 두 번 실행되지는 않습니다. 그동안 새로 온 요청에는 잠시 뒤 다시 보내라고 답합니다. 실시간 화면은 잠깐 끊겼다가 돌아옵니다.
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
| `read_page`, `screenshot` | 페이지 내용, 탭 목록, PDF의 글 읽기, 화면이나 PDF 쪽을 그림으로 보기 |
| `read_errors` | 콘솔 오류와 실패한 요청을 최근 것부터 읽기. 기본 20개, 최대 100개 |
| `run_script` | 페이지에서 JavaScript 실행. `MCP_ALLOW_SCRIPTS=true`일 때만 있음 |

조작한 뒤에는 바뀐 부분만 돌려주고, 같은 요청이 두 번 오면 한 번만 실행합니다. 파일 올리기와 내려받기는 아직 없습니다.

PDF는 주소를 열거나 링크를 누르면 그 탭과 실시간 화면에 나옵니다. AI는 두 가지로 봅니다.

- **글:** `read_page`의 `pdf`. 위첨자와 아래첨자는 `x^{2}`, `x_{i}`로, 표의 칸 사이는 ` | `로 적습니다. 페이지 안에 끼워진 PDF도 읽습니다.
- **그림:** `screenshot`의 `pdf_page`. 수식, 그림, 복잡한 표, 스캔본처럼 글로 옮기기 어려운 쪽에 씁니다.

비밀번호가 걸린 PDF는 탭에 입력 칸이 나옵니다. 관리 페이지의 실시간 화면에서 직접 입력하면 AI가 이어서 읽습니다. 비밀번호는 그 세션의 메모리에만 있고 AI에게 보이지 않습니다. 서버를 지키기 위해 1GB가 넘는 파일과, 읽는 데 메모리가 384MB 넘게 드는 파일은 열지 않습니다.

### AI가 읽는 오류

`read_errors`는 그 브라우저의 모든 탭에서 생긴 콘솔 오류, 잡히지 않은 예외, 실패한 요청(HTTP 400 이상 포함)을 보여 줍니다. 최근 200개까지 브라우저 컨테이너의 메모리에만 두고, 세션이 끝나면 지웁니다.

비밀 값은 컨테이너 안에서 `••••••••`로 가린 뒤에 내보냅니다.

- 주소의 `?`와 `#` 뒤, 주소에 든 아이디와 비밀번호는 지웁니다.
- 페이지의 입력칸에 쓴 글과 브라우저에 있는 쿠키 값은 오류 문장에 나오면 가립니다. 다른 사이트의 프레임 안에서 쓴 글도 같습니다.
  - 쓴 글은 대소문자, 띄어쓰기나 `-`, 주소·JSON·HTML의 기호, base64로 바뀌어 있어도 찾습니다.
  - 쓴 글의 일부는 영문 12글자, 한글 4글자, 비밀번호와 카드 칸은 6글자부터 가립니다. 이름, 이메일의 앞부분, 카드와 전화번호의 끝 네 자리는 더 짧아도 가립니다.
  - 영문과 숫자 두세 글자는 그 글자만 따로 나올 때 가립니다.
- 오류 문장에 든 JSON의 값, `token=`이나 `password:` 뒤의 값, 긴 무작위 글자, 여섯 자리 이상 숫자도 가립니다. 날짜, 시각, 크기, 오류 번호처럼 뜻이 분명한 숫자는 남깁니다. 주문 번호처럼 코드와 구별할 수 없는 숫자는 비밀이 아니어도 가립니다.

다음은 가리지 못합니다.

- 페이지가 스스로 정한 방법으로 바꾼 값(거꾸로 적기, 암호화, 한 글자씩 나눠 적기). 페이지가 어떻게 바꿨는지 알 수 없습니다.
- 위의 길이보다 짧은 일부와, 이미 다른 칸으로 넘어간 뒤의 한 글자. 이것까지 가리면 보통 단어와 숫자가 거의 다 가려집니다.
- 입력칸이 아닌 곳에 쓴 글(그림으로 그린 숫자판 등)과 페이지가 밖에서 못 보게 막은 칸(closed shadow root)에 쓴 글. 브라우저가 무엇을 썼는지 알려 주지 않습니다.

관리 페이지의 로그는 사람이 보는 것이라 가리지 않습니다.

### 대화마다 나누기

`open_browser`는 그 브라우저의 **조작 키**(`browser_key`)를 돌려줍니다. 조작, 캡처, 오류 읽기, 실시간 화면, 닫기에 모두 이 키가 필요하고, 키는 브라우저를 연 대화에만 나갑니다. 관리 페이지와 기록에 보이는 세션 ID로는 AI가 아무것도 할 수 없습니다.

- AI에게는 브라우저 목록을 주지 않습니다. 전체 목록은 관리 페이지에만 있습니다.
- 대화가 키를 잃으면 새 브라우저를 열어야 합니다. 옛 브라우저는 쓰지 않으면 닫힙니다.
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
| `IDLE_TIMEOUT_MS` | 900000 (15분) | 아무도 쓰지 않을 때 닫기까지의 시간 |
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
- 임시 주소로 오가는 내용은 Cloudflare를 거칩니다. 비밀 키와 화면도 포함됩니다.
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
| `src/mcp/oauth.ts` | 승인과 토큰. 이미 쓴 갱신 토큰의 번호만 `src/mcp/used-tokens.ts`가 같은 SQLite 파일에 저장함. Google 로그인은 승인 페이지의 비밀 키 확인을 대신함 |
| `src/mcp/tools.ts`, `src/mcp/commands.ts` | AI가 쓰는 도구, 페이지 조작과 결과 정리 |
| `src/mcp/errors-report.ts` | 오류 목록을 AI가 읽을 글로 정리. 비밀 값을 가리는 곳은 `../api/src/services/cdp/instrumentation/redact.ts` |
| `src/mcp/live-frames.ts`, `public/live-view.html` | 대화 안 실시간 화면 |
| `src/app.ts`, `src/proxy.ts` | API와 세션으로의 전달, 관리 페이지 |
| `../ui` | 관리 페이지 화면 |
