# React + TypeScript + Vite

## Signal15 MCP 커넥터

Claude가 Supabase의 포트폴리오 데이터를 직접 읽을 수 있는 읽기 전용 MCP 엔드포인트다.

- 엔드포인트: `POST https://signal15.vercel.app/api/mcp` (stateless Streamable HTTP)
- 도구: `get_portfolio`(보유·현금·평가손익), `get_snapshots`(일별 자산 추이), `get_trades`(최근 매매), `get_quote`(종목 현재가 — 코드·종목명 모두 가능), `get_watchlist`(관심종목 + 시세)
- 시세 기준: 현재가는 KRX+NXT 통합(`UN`)이라 NXT 프리마켓 08:00~08:50·애프터마켓 15:30~20:00 체결가도 잡힌다. `get_quote` 는 `market: "krx" | "nxt"` 로 기준을 바꿀 수 있고, `get_snapshots` 는 KRX 정규장 종가 기준으로 고정된다 (아래 [시세 기준 이중 트랙](#시세-기준-이중-트랙) 참고)
- 구현: [api/mcp.mjs](api/mcp.mjs) 인증·트랜스포트, [server/mcp/mcpServer.mjs](server/mcp/mcpServer.mjs) 도구 정의, [server/mcp/portfolioData.mjs](server/mcp/portfolioData.mjs) 포트폴리오 집계, [server/mcp/quoteData.mjs](server/mcp/quoteData.mjs) 시세·관심종목

### 토스증권 실계좌·수급 (get_toss_*)

토스 Open API 는 허용 IP 에서만 열려서, 허용 IP Mac 이 `scripts/toss-sync.mjs --loop` 로 Supabase 에 동기화하고 MCP 는 그 값을 읽는다. 조회 전용이며 주문 도구는 없다. 설치·운영은 [docs/toss-sync.md](docs/toss-sync.md).

### 필요한 Vercel 환경변수

| 이름 | 설명 |
| --- | --- |
| `MCP_TOKEN` | 데스크톱·Claude Code 용 고정 토큰 (`openssl rand -hex 32`) |
| `MCP_USER_ID` | 조회 대상 Supabase user id. 요청으로는 바꿀 수 없다 |
| `MCP_OAUTH_SECRET` | (선택) 액세스 토큰 서명 키. 없으면 `MCP_TOKEN` 을 쓴다 |
| `MCP_PUBLIC_ORIGIN` | (선택) 외부 origin 고정값. 없으면 요청 헤더에서 유추한다 |

인증은 두 경로를 받는다. 둘 다 `Authorization: Bearer` 헤더만 쓰며, MCP 인증 스펙이 토큰을 URL 쿼리에 넣는 것을 금지하므로 쿼리 파라미터는 지원하지 않는다.

- **고정 토큰** — 데스크톱·Claude Code. `MCP_TOKEN` 을 그대로 헤더에 넣는다.
- **OAuth 2.1** — claude.ai 웹·모바일. 아래 커스텀 커넥터 항목 참고.

### Claude Code 연결

```bash
claude mcp add --transport http signal15 https://signal15.vercel.app/api/mcp \
  --header "Authorization: Bearer $MCP_TOKEN"
```

### Claude 데스크톱 연결

`claude_desktop_config.json`은 stdio만 이해하므로 `mcp-remote` 브리지를 쓴다. 인자 안의 공백이 깨지는 알려진 버그가 있어 토큰은 `env`로 빼고 콜론 뒤 공백을 없앤다.

```json
{
  "mcpServers": {
    "signal15": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://signal15.vercel.app/api/mcp",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": { "AUTH_HEADER": "Bearer 발급받은토큰" }
    }
  }
}
```

### claude.ai 웹·모바일 연결 (OAuth)

claude.ai 커스텀 커넥터는 정적 헤더 입력란이 없고 OAuth 만 받는다. 그래서 같은 프로젝트에 최소 인증 서버를 올려뒀다.

- 디스커버리: `/.well-known/oauth-protected-resource` (RFC 9728), `/.well-known/oauth-authorization-server` (RFC 8414)
- 엔드포인트: [api/oauth/register.mjs](api/oauth/register.mjs) 동적 등록(RFC 7591), [api/oauth/authorize.mjs](api/oauth/authorize.mjs) 로그인·동의, [api/oauth/token.mjs](api/oauth/token.mjs) 토큰 발급·갱신
- 그랜트는 authorization_code + PKCE(S256) 와 refresh_token 만 지원한다. 리프레시 토큰은 사용 시마다 회전한다.
- 승인 화면에서 **Signal15 계정으로 로그인**해야 통과한다. 로그인한 계정의 id 가 `MCP_USER_ID` 와 다르면 거부하므로, 다른 사람이 URL 을 알아도 커넥터를 붙일 수 없다.

준비 작업은 두 개다.

1. Supabase SQL Editor 에서 [scripts/supabase-mcp-oauth.sql](scripts/supabase-mcp-oauth.sql) 실행 (클라이언트·인가코드·리프레시 토큰 테이블)
2. claude.ai → 설정 → 커넥터 → 커스텀 커넥터 추가 → URL 에 `https://signal15.vercel.app/api/mcp` 입력. 클라이언트 ID·시크릿은 비워둔다 (동적 등록으로 처리된다)

연결을 누르면 승인 창이 뜨고, 로그인하면 세 도구가 붙는다. 토큰 수명은 액세스 1시간, 리프레시 30일이다.

## 시세 기준 이중 트랙

KIS 국내 현재가 계열 API 의 시장분류코드(`FID_COND_MRKT_DIV_CODE`)를 용도에 따라 나눠 쓴다. 상수는 [server/kisClient.mjs](server/kisClient.mjs) 의 `MARKET_DIV_DISPLAY`(`UN`)·`MARKET_DIV_REGULAR`(`J`).

| 용도 | 기준 | 이유 |
| --- | --- | --- |
| 화면·MCP 표시용 현재가 | `UN` (KRX+NXT 통합) | NXT 프리마켓 08:00~08:50, 애프터마켓 15:30~20:00 체결가까지 반영돼 하루 12시간 시세가 된다. 밤사이 뉴스에 대한 반응을 다음 날 개장 전이나 당일 저녁에 먼저 읽을 수 있다 |
| 일별 스냅샷 기록 | `J` (KRX 정규장) | 스냅샷 cron 은 15:40(KST)에 도는데 그때 NXT 애프터마켓이 열려 있다. 통합가를 쓰면 날짜별 비교 기준이 흔들린다 |
| 스크리닝·지표 계산 | `J` | 일봉·투자자 동향 등 다른 지표가 모두 KRX 기준이라 섞으면 안 된다 |

표시용 경로는 `getKisDisplayQuote()` 또는 `fetchRealtimePrices(codes, { marketDiv: MARKET_DIV_DISPLAY })` 를 쓴다. 폴백은 두 겹이다. NXT 미상장 종목은 오류 대신 0원을 돌려주므로 가격이 0 이면 KRX 단독으로 재조회하고, 모의투자처럼 NXT 자체가 막힌 환경은 실패를 10분간 기억해 재시도 비용을 줄인다.

### 당일 차트의 시간외 구간

당일 차트는 정규장 구간을 Yahoo 분봉으로, 시간외 구간을 KIS 통합(`UN`) 분봉으로 채워 붙인다 ([server/lib/intradayChart.mjs](server/lib/intradayChart.mjs), [server/lib/intradayExtended.mjs](server/lib/intradayExtended.mjs)). KIS 분봉 API 는 한 번에 30분치만 주므로 30분 단위로 나눠 받고, 이미 지나간 묶음은 값이 고정되므로 6시간 캐시한다.

x축은 09:00 기준 경과 분이라 프리마켓이 음수(08:00 = -60), 애프터마켓이 390(15:30) 초과가 된다. 범위는 서버가 `xMin`·`xMax` 로 내려주고, 시간외 체결이 없는 종목은 구간을 만들지 않아 기존 09:00~15:30 차트와 같다. 체결 없는 분은 전일 종가가 그대로 내려오므로 거래량 0 인 봉은 버린다.

`기준` 시각 옆의 `NXT 시간외` 배지는 [server/lib/quoteBasis.mjs](server/lib/quoteBasis.mjs) 의 `quoteBasisLabel()` 판정을 그대로 쓴다. 순매수 상위(`/api/pro-top-flow`)는 집계 자체가 KRX 정규장 누적이라 마감 후 굳으므로, 순위는 그대로 두고 표시 가격만 통합 시세로 덮어쓴다.

### 프로 종목카드 차트

차트 탭은 두 종류를 쓴다. `당일` 은 선 + 거래량 ([src/components/stock/chart/IntradayChartView.tsx](src/components/stock/chart/IntradayChartView.tsx)), `1W`~`1Y` 는 일봉 캔들 + 거래량 ([src/components/stock/chart/DailyCandleChartView.tsx](src/components/stock/chart/DailyCandleChartView.tsx)) 이다. 둘 다 가격 패널과 거래량 패널을 위아래로 나눠 그리고, `syncId` 로 크로스헤어를 함께 움직인다. 두 패널의 x 위치가 어긋나지 않도록 가격 패널의 y축 폭(52px)을 거래량 패널의 우측 여백으로 그대로 준다.

캔들은 recharts 의 범위 막대(`dataKey` 가 `[low, high]` 를 돌려주는 형태)에 커스텀 shape 을 씌워 그린다 ([src/components/stock/chart/CandleShape.tsx](src/components/stock/chart/CandleShape.tsx)). 막대가 저가~고가 구간을 차지하므로 그 안에서 시가·종가 위치를 비례로 계산한다. 이동평균은 서버에서 계산해 내려준다 — `fetchProChartBars(code, days, { withMa: true })` 가 20일 평균을 위해 선행 봉 25개를 더 받아 계산한 뒤 표시 구간만 잘라내므로, 1W 처럼 짧은 구간에서도 첫 봉부터 이평선이 있다.

당일 차트의 기준선은 시가가 아니라 전일 종가다(등락률과 기준을 맞춘다). Yahoo `chartPreviousClose` 를 `prevClose` 로 함께 내려주고, 없으면 첫 슬롯 값을 기준으로 삼아 라벨을 `시작` 으로 바꾼다. 시간외 구간은 `ReferenceArea` 음영으로 구분한다.

recharts 3 의 차트 이벤트는 payload 없이 활성 인덱스만 주므로, 크로스헤어 가격 라벨은 [src/components/stock/chart/activeRow.ts](src/components/stock/chart/activeRow.ts) 로 인덱스를 원본 배열에 대입해 구한다.

---

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```
