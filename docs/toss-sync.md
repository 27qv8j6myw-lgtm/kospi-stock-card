# 토스증권 Open API 동기화 (조회 전용)

토스 Open API 는 **허용 IP 에서만** 토큰·API 를 열어 준다. Vercel 함수는 IP 가 고정되지 않으므로
허용 IP 로 등록한 Mac 이 토스를 조회해 Supabase 에 쌓고, MCP 도구는 Supabase 만 읽는다.

```
토스 Open API ──(허용 IP Mac: scripts/toss-sync.mjs --loop)──▶ Supabase ──▶ Vercel /api/mcp (get_toss_*)
```

주문 생성·정정·취소는 코드에 없다. 클라이언트는 `/api/v1/*` GET 만 보낸다.

## 한 번에 설정

```bash
npm run toss:setup   # 키 입력 → 공인 IP 확인 → 허용 IP 등록 대기 → 1년치 채우기 → launchd 등록
```

Supabase 테이블은 2026-12-21 에 이미 만들어 뒀다. 아래 1~3 은 같은 과정을 손으로 할 때의 설명이다.

## 1. 준비 (한 번만)

1. **Supabase 테이블** — SQL Editor 에서 [`scripts/supabase-toss-sync.sql`](../scripts/supabase-toss-sync.sql) 실행.
2. **허용 IP** — 동기화를 돌릴 Mac 에서 `npm run toss:check` 를 실행하면 첫 줄에 공인 IP 가 나온다.
   토스증권 PC(WTS) → 설정 → Open API → 허용 IP 관리에 그 IP 를 등록한다.
3. **.env** (저장소 루트, git 에 안 올라감)

   ```
   TOSS_CLIENT_ID=...
   TOSS_CLIENT_SECRET=...
   NEXT_PUBLIC_SUPABASE_URL=...        # 이미 있으면 그대로
   SUPABASE_SERVICE_ROLE_KEY=...       # 이미 있으면 그대로
   MCP_USER_ID=...                     # Vercel 의 MCP_USER_ID 와 같은 값
   # TOSS_INDICATOR_SYMBOLS=KOSPI,KOSDAQ   (선택)
   ```

   Vercel 에는 토스 키를 넣지 않는다 (Vercel 은 토스를 부르지 않음).

## 2. 확인 → 첫 동기화

```bash
npm run toss:check                                  # 공인 IP · 토큰 · 계좌 목록 · 테이블 확인
node scripts/toss-sync.mjs --all --backfill-days=365   # 전부 1회 + 체결 내역 1년치
```

## 3. 상시 실행 (launchd)

```bash
npm run toss:install          # 로그인 시 자동 시작, 죽으면 재시작
tail -f ~/Library/Logs/signal15-toss-sync.log
bash scripts/toss-sync-install.sh uninstall   # 해제
```

`caffeinate -i` 로 유휴 잠자기는 막지만 **덮개를 닫거나 전원을 끄면 멈춘다**. 멈춘 동안의 값은 마지막 값으로 남고,
MCP 응답의 `ageMinutes`·`stale` 로 드러난다.

## 동기화 범위·주기 (KST, 평일)

| tier | 내용 | 주기 |
| --- | --- | --- |
| account | 계좌 목록, 보유(평가·손익), 매수가능금액 KRW·USD, 수수료, 보유 종목 판매가능수량, 대기 주문, 최근 7일 체결, 조건주문 | 08:00~20:00 5분, 그 외 30분 (주말 1시간) |
| market | 추적 종목 현재가, 환율, 지수 시세, 보유 종목 호가·최근 체결 | 08:00~20:00 5분, 미국장 10분, 그 외 30분 |
| flow | 추적 국내 종목 투자자별 매매·프로그램·공매도·신용·대차, 투자자별 순매수 랭킹, 코스피·코스닥 투자자별 거래대금 | 09:00~15:40 15분, 19:00 까지 1시간 |
| ranking | 거래대금·거래량·등락률·토스 고객 거래대금 랭킹(KR·US), 섹터 랭킹 | 장중 15분, 그 외 30분 (07:00~08:00 제외) |
| daily | 종목 정보·매수 유의사항·상하한가·일봉 200개, 지수 일봉, 장 캘린더, 섹터 목록·대분류 상세·구성종목·ETF | 07:40, 18:30 |

추적 종목 = Signal15 보유 + 관심종목 + 토스 실계좌 보유.

레이트리밋은 그룹별 한도의 80% 로 맞춰 호출하고, 429 는 `Retry-After` 만큼 쉬고 재시도한다.
토큰은 클라이언트당 1개만 유효해서 `.data/toss-token.json` 에 캐시해 재사용한다
(같은 키로 다른 곳에서 토큰을 새로 받으면 이 Mac 의 토큰이 폐기되고, 자동으로 다시 받는다).

## 공인 IP 가 바뀌면

집 인터넷 공인 IP 는 가끔 바뀐다. 바뀌면 토스가 403 `ip-not-allowed` 를 돌려주고 동기화가 멈춘다.

- Mac 알림센터에 "공인 IP가 바뀌었어요" 알림이 뜬다 (`.data/toss-public-ip.txt` 와 비교).
- MCP `get_toss_sync_status` 에 `ipChangedRecently` 와 최근 오류가 보인다.
- 토스 허용 IP 를 새 IP 로 바꾸면 10분 안에 다시 돈다.

## MCP 도구

| 도구 | 내용 |
| --- | --- |
| `get_toss_account` | 실계좌 보유·매수가능금액·수수료·판매가능수량·대기 주문·조건주문 |
| `get_toss_orders` | 주문·체결 내역 (open / closed / filled / all) |
| `get_toss_stock` | 종목 시세·호가·체결·상하한가·정보·유의사항·일봉 + 투자자·프로그램·공매도·신용·대차 |
| `get_toss_market` | 환율, 지수 시세, 장 캘린더, 지수 투자자별 거래대금, 투자자별 순매수 랭킹 |
| `get_toss_ranking` | 종목·섹터 랭킹 |
| `get_toss_sectors` | 섹터 목록 / 대분류 상세·구성종목·ETF |
| `get_toss_reconcile` | 토스 실계좌 ↔ Signal15 보유·매매 기록 대사 |
| `get_toss_sync_status` | tier 별 마지막 실행·오류·공인 IP |

배포 후 커넥터를 다시 연결해야 새 도구가 보인다.
