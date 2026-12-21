/**
 * Signal15 MCP 서버 — Claude 커스텀 커넥터용 읽기 전용 도구.
 *
 * 도구는 전부 조회만 하므로 readOnlyHint 를 달아 클라이언트가 확인 없이 실행할 수 있게 한다.
 * 쓰기(매매 기록 추가 등)는 의도적으로 노출하지 않는다.
 */
import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { getPortfolio, getSnapshots, getTrades } from './portfolioData.mjs'
import { getQuotes, getWatchlist } from './quoteData.mjs'
import { getDailyBars, getMinuteBars, getInvestorFlow, getRegularSession } from './marketHistory.mjs'
import { getUsSnapshot } from './usSnapshot.mjs'
import { getUsDailyBars, getUsMinuteBars, getUsQuotes } from './usStocks.mjs'
import { getFlowEstimate, getOrderbook, getMarketCalendar, getIndexBars, getAnalystOpinions, getEarningsEstimates, getMarketCapRanking, getFlowRanking } from './marketExtras.mjs'
import { getServerStatus } from './serverStatus.mjs'
import { getRuleBacktest } from './ruleBacktest.mjs'
import { getDisclosures, getDisclosureDocument } from './dartDisclosures.mjs'
import { getUsMacro, getKrMacro } from './macroData.mjs'
import { getProgramTrade, getForeignBrokerFlow } from './intradayFlow.mjs'
import { getTossAccount, getTossOrders, getTossStock, getTossMarket, getTossRanking, getTossSectors, getTossSyncStatus, getTossReconcile } from './tossData.mjs'

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

/**
 * 도구 결과를 텍스트(JSON) + structuredContent 로 함께 반환.
 * @param {unknown} payload
 */
function jsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: /** @type {Record<string, unknown>} */ (payload),
  }
}

/**
 * @param {unknown} e
 */
function errorResult(e) {
  const message = e instanceof Error ? e.message : String(e)
  return {
    content: [{ type: 'text', text: `조회 실패: ${message}` }],
    isError: true,
  }
}

/**
 * 요청마다 새 인스턴스를 만든다 (stateless 서버리스 — 인스턴스 재사용 금지).
 * @param {string} userId 조회 대상 사용자 (MCP_USER_ID 로 고정)
 */
export function createSignal15McpServer(userId) {
  const server = new McpServer({ name: 'signal15', version: '1.0.0' })

  /** 등록한 도구 이름 — get_server_status 가 그대로 돌려줘 커넥터의 도구 목록 캐시와 비교할 수 있다 */
  const toolNames = []
  const registerTool = server.registerTool.bind(server)
  server.registerTool = (name, ...rest) => {
    toolNames.push(name)
    return registerTool(name, ...rest)
  }

  server.registerTool(
    'get_portfolio',
    {
      title: '현재 포트폴리오',
      description:
        '보유 종목(수량·평단·현재가·평가액·비중·수익률), 그룹별 현금과 초기자본, 전체 합계(평가액·매입액·평가손익·실현손익)를 반환합니다. 금액 단위는 원(KRW). 현재가는 KRX+NXT 통합 기준이라 NXT 시간외 체결도 반영됩니다. "지금 포트폴리오 기준으로" 같은 요청에 사용하세요.',
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return jsonResult(await getPortfolio(userId))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  server.registerTool(
    'get_snapshots',
    {
      title: '일별 자산 추이',
      description:
        '일별 평가 스냅샷(날짜, 총자산, 주식 평가액, 현금, 초기자본 대비 수익률)을 오래된 날짜부터 반환합니다. 성과 추이나 특정 기간 변화를 볼 때 사용하세요. KRX 정규장 종가 기준으로 하루 1회(15:40) 기록되므로 get_portfolio 의 통합 현재가와는 기준이 다릅니다.',
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('조회할 최근 일수 (기본 30, 최대 365)'),
      }),
      annotations: READ_ONLY,
    },
    async ({ days }) => {
      try {
        return jsonResult(await getSnapshots(userId, { days }))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  server.registerTool(
    'get_trades',
    {
      title: '최근 매매 내역',
      description:
        '매매일지의 최근 거래(날짜, 종목, 매수/매도, 수량, 단가, 거래금액, 실현손익, 메모)를 최신순으로 반환합니다. 매매 복기나 특정 종목의 거래 이력을 확인할 때 사용하세요.',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('반환할 거래 건수 (기본 20, 최대 100)'),
        code: z.string().optional().describe('특정 종목만 조회할 때의 6자리 종목코드 (예: 005930)'),
        days: z.number().int().min(1).max(3650).optional().describe('최근 N일 이내로 제한'),
      }),
      annotations: READ_ONLY,
    },
    async ({ limit, code, days }) => {
      try {
        return jsonResult(await getTrades(userId, { limit, code, days }))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  server.registerTool(
    'get_quote',
    {
      title: '종목 현재가',
      description:
        '국내 종목의 현재가와 시세 지표(전일대비·등락률·시가·고가·저가·거래량·거래대금·시가총액·PER·PBR·EPS·BPS·배당수익률·외국인 지분율)를 반환합니다. 6자리 종목코드와 종목명을 섞어 넣을 수 있습니다(예: ["005930", "SK하이닉스"]). 보유하지 않은 종목도 조회됩니다. 기본은 KRX+NXT 통합가라 NXT 프리마켓(08:00~08:50)·애프터마켓(15:30~20:00) 체결가도 잡힙니다. 응답의 basis 필드가 실제 적용된 기준입니다. prevClose 는 기준가(통상 전일 종가)이고, 평일 15:30 이후에는 regularClose(KRX 정규장 종가)·afterHoursPrice(시간외 단일가)가 붙습니다 — 15:30 이후 price 는 시간외 체결가일 수 있으니 종가 판정은 regularClose 로 하세요. 날짜별 정규장 종가·OHLC 는 get_close.',
      inputSchema: z.object({
        symbols: z
          .array(z.string())
          .min(1)
          .max(20)
          .describe('6자리 종목코드 또는 종목명 목록 (최대 20개)'),
        market: z
          .enum(['unified', 'krx', 'nxt'])
          .optional()
          .describe(
            '시세 기준 (기본 unified = KRX+NXT 통합). 정규장 종가 기준만 보려면 krx, 시간외 NXT 체결만 보려면 nxt',
          ),
        include_close: z
          .boolean()
          .optional()
          .describe('regularClose·afterHoursPrice 를 붙일지. 기본은 평일 15:30 이후 자동. true 면 장중에도 시도(기준가가 전일 종가로 나올 수 있음), false 면 생략. KIS 실전 계정 전용 필드'),
      }),
      annotations: READ_ONLY,
    },
    async ({ symbols, market, include_close }) => {
      try {
        return jsonResult(await getQuotes(symbols, { market, includeClose: include_close }))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  server.registerTool(
    'get_watchlist',
    {
      title: '관심종목 시세',
      description:
        '관심종목(감시 리스트)에 등록한 종목의 메모·등록일과 현재 시세를 함께 반환합니다. 후보 종목들의 가격을 한 번에 추적할 때 사용하세요.',
      inputSchema: z.object({
        include_quotes: z
          .boolean()
          .optional()
          .describe('현재가를 함께 조회할지 (기본 true, false 면 목록만 빠르게 반환)'),
      }),
      annotations: READ_ONLY,
    },
    async ({ include_quotes }) => {
      try {
        return jsonResult(await getWatchlist(userId, { includeQuotes: include_quotes }))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  const codeSchema = z.string().regex(/^\d{6}$/).describe('6자리 종목코드 (삼성전자: 005930)')
  for (const [name, title, description, schema, handler] of [
    ['get_daily_bars', '과거 일봉', 'KRX 일봉 OHLCV를 오래된 순으로 조회합니다. 기본은 최근 60개·원주가(비수정)입니다. start_date/end_date(YYYYMMDD)로 기간을 지정하거나 limit을 100 넘게 주면 100건씩 나눠 받아 이어 붙여 최대 1500개(약 6년)까지 돌려줍니다. adjusted=true면 수정주가(액면분할·무상증자 반영, 백테스트용)입니다. 당일 봉은 미완성일 수 있습니다.',
      z.object({
        code: codeSchema,
        limit: z.number().int().min(1).max(1500).optional().describe('최대 봉 수 (기본 60, start_date 지정 시 기본 1500). 100 초과는 여러 번 나눠 조회'),
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('종료일 YYYYMMDD (기본 오늘)'),
        adjusted: z.boolean().optional().describe('true면 수정주가, 기본 false면 원주가'),
      }), getDailyBars],
    ['get_minute_bars', '분봉', '1분봉 OHLCV를 오래된 순으로 조회합니다. 아무것도 안 주면 당일 최근 30개입니다(end_time 으로 그 이전 구간). date(YYYYMMDD)를 주면 과거 거래일(최대 1년 전)의 분봉을, interval 을 주면 N분봉으로 묶어서, limit 으로 최대 800개까지 받습니다 — 이 세 가지는 KIS 실전 계정 전용입니다. 하루 전체는 KRX 기준 1분봉 391개이니 장중 고가·저가 도달 시각만 볼 때는 interval 5 이상을 쓰세요. KRX 는 기본으로 15:30 까지만 받으므로 수능일처럼 늦게 끝난 날은 end_time 을 주세요. 날짜가 없는 값은 당일로 단정하지 마세요.',
      z.object({
        code: codeSchema,
        date: z.string().regex(/^\d{8}$/).optional().describe('조회할 거래일 YYYYMMDD (생략하면 당일)'),
        end_time: z.string().regex(/^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/).optional().describe('이 시각(HHMMSS)까지의 봉만'),
        limit: z.number().int().min(1).max(800).optional().describe('최대 봉 수 (기본: 당일 최근 조회 30, 그 외 400)'),
        interval: z.number().int().min(1).max(60).optional().describe('봉 간격(분): 1(기본) · 3 · 5 · 10 · 15 · 30 · 60'),
        market: z.enum(['krx', 'unified', 'nxt']).default('krx'),
      }), getMinuteBars],
    ['get_investor_flow', '외국인·기관 순매수', 'KRX 투자자별 일별 순매수 수량(주)·금액(원)과 3·5·20거래일 누계를 최신순으로 반환합니다. 기본은 KIS 최근 20일(최대 30일)입니다. start_date/end_date(YYYYMMDD)를 주거나 limit을 30 넘게 주면 30일보다 오래된 구간을 KIS 종목별 투자자매매동향(일별)로 받아 최대 1000일까지 돌려줍니다(history 필드에 호출 수·대조 결과). 과거 조회가 안 되면 매일 쌓는 누적 테이블로 대체합니다. 누계는 값이 전부 빈 날(pendingDates, 장중 당일 등)을 빼고 값이 있는 최근 N거래일을 합산합니다. 실시간 수급이 아니며 결측치는 null입니다.',
      z.object({
        code: codeSchema,
        limit: z.number().int().min(1).max(1000).optional().describe('최대 일수 (기본 20, start_date 지정 시 기본 1000)'),
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('종료일 YYYYMMDD (기본 오늘)'),
      }), getInvestorFlow],
    ['get_flow_estimate', '장중 외국인·기관 추정 수급', '당일 장중 외국인·기관 순매수 추정치(주, 누계)를 입력 시각별로 반환합니다. 증권사 직원이 09:30~14:30 사이 4~5회 집계해 넣는 값이라 확정 수급이 아니며 금액은 없습니다. 장 마감 전에 그날 수급 방향을 볼 때 쓰고, 확정치는 15:40 이후 get_investor_flow 로 확인하세요. KIS 실전 계정 전용입니다.',
      z.object({ code: codeSchema }), getFlowEstimate],
    ['get_program_trade', '종목별 프로그램 매매 추이 (장중 실시간)', '종목의 당일 프로그램 매매(매도·매수·순매수 누계)를 체결 시각별로 반환합니다. 하루 4번만 갱신되는 외국인·기관 가집계(get_flow_estimate) 사이에 "지금 큰손이 사는지 파는지"의 방향을 볼 때 쓰세요. 최신 누계(latest), 반환 구간 안의 방향(trend: buying/selling/flat), 누적 거래량 대비 순매수 비중이 함께 옵니다. 프로그램 매매는 외국인 전체와 같지 않은 대용 지표이고 KIS 가 최근 구간만 줍니다. KIS 실전 계정 전용입니다.',
      z.object({
        code: codeSchema,
        limit: z.number().int().min(1).max(100).optional().describe('최근 몇 개 시점까지 (기본 20)'),
        market: z.enum(['krx', 'unified', 'nxt']).optional().describe('krx(기본) · unified(KRX+NXT) · nxt'),
      }), getProgramTrade],
    ['get_foreign_broker_flow', '종목별 외국계 창구 순매수 추이 (장중 실시간)', '종목의 당일 외국계 증권사 창구 매도·매수·순매수 누계를 시각별로 반환합니다. 외국인 가집계(09:30·11:20·13:20·14:30)를 기다리지 않고 외국계 창구의 방향이 바뀌는지 볼 때 쓰세요. 최신 누계(latest)와 반환 구간 안의 방향(trend), 순매수 추정 금액(수량×현재가)이 함께 옵니다. 외국계 창구는 외국인 전체와 같지 않으며 확정 수급은 15:40 이후 get_investor_flow 입니다. KIS 실전 계정 전용입니다.',
      z.object({
        code: codeSchema,
        limit: z.number().int().min(1).max(100).optional().describe('최근 몇 개 시점까지 (기본 20)'),
      }), getForeignBrokerFlow],
    ['get_orderbook', '호가·예상체결가', '매도·매수 호가와 잔량, 예상체결가를 반환합니다. 예상체결가는 동시호가(08:30~09:00, 15:20~15:30)와 장 종료 후에만 의미가 있고, 15:20~15:30 에는 당일 종가의 예상값으로 쓸 수 있습니다(확정 종가는 15:30). 종가 기준 손절·매수 판정을 장 마감 직전에 할 때 사용하세요.',
      z.object({
        code: codeSchema,
        market: z.enum(['krx', 'unified', 'nxt']).default('krx').describe('기본 krx (종가 판정은 KRX 정규장 기준)'),
        depth: z.number().int().min(1).max(10).optional().describe('호가 단계 수 (기본 5, 최대 10)'),
      }), getOrderbook],
    ['get_market_calendar', '개장일·휴장일', '주식시장 개장일과 평일 휴장일을 반환합니다. 기본은 오늘부터 21일이고 start_date(YYYYMMDD)와 days(최대 62)로 범위를 바꿉니다. 거래일 수 계산, 매수 마감일·월말 거래일·연휴 확인에 쓰세요. KIS 권고에 따라 하루 단위로 캐시합니다. KIS 실전 계정 전용입니다.',
      z.object({
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD (기본 오늘)'),
        days: z.number().int().min(1).max(62).optional().describe('달력 일수 (기본 21, 최대 62)'),
      }), getMarketCalendar],
    ['get_index_bars', '지수 일봉', '코스피·코스닥·코스피200 등 지수(업종)의 일봉을 오래된 순으로 반환합니다. 기본은 KOSPI 최근 60개이고 start_date/end_date(YYYYMMDD)로 기간을, limit 으로 최대 1500개까지 지정합니다. 종목 수익률을 시장과 비교하거나 시장·업종의 추세(20일선 등)를 볼 때 쓰세요. 그 밖의 업종은 4자리 업종코드를 index 에 직접 넣습니다.',
      z.object({
        index: z.string().optional().describe('KOSPI(기본) · KOSDAQ · KOSPI200 또는 4자리 업종코드'),
        limit: z.number().int().min(1).max(1500).optional().describe('최대 봉 수 (기본 60, start_date 지정 시 기본 1500)'),
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('종료일 YYYYMMDD (기본 오늘)'),
      }), getIndexBars],
    ['get_analyst_opinions', '증권사 투자의견·목표가', '종목의 증권사별 투자의견·목표가 이력(최신순)과, 증권사마다 가장 최근 목표가를 모은 요약(평균·중간값·최고·최저, 직전 보고서 대비 상향·하향 수)을 반환합니다. 기본은 최근 180일입니다. 실적 발표 전후 목표가 상·하향 흐름을 볼 때 쓰세요. 영업이익 컨센서스는 없습니다. KIS 실전 계정 전용입니다.',
      z.object({
        code: codeSchema,
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD (기본 종료일 180일 전)'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('종료일 YYYYMMDD (기본 오늘)'),
        limit: z.number().int().min(1).max(300).optional().describe('최대 건수 (기본 100)'),
      }), getAnalystOpinions],
    ['get_earnings_estimates', '한투 추정실적', '한국투자증권 리서치의 종목 추정실적을 결산기별로 반환합니다: 매출·영업이익·순이익과 증감률, EBITDA, EPS, PER, EV/EBITDA, ROE, 부채비율. 매월 초 갱신되는 약 160개 기업 한정이며 여러 증권사를 모은 시장 컨센서스가 아닙니다. 대상이 아니면 covered=false 입니다. KIS 실전 계정 전용입니다.',
      z.object({ code: codeSchema }), getEarningsEstimates],
    ['get_market_cap_ranking', '시가총액 상위', '시가총액 상위 종목의 순위·현재가·등락률·거래량·상장주식수·시가총액(원)·시장 내 비중을 반환합니다. 한 번에 최대 30종목이고, market 을 KOSPI·KOSDAQ 로 나눠 부르면 시장별로 30종목씩 볼 수 있습니다. 대형주 후보군(스크리닝 대상)을 만들 때 쓰고, 종목별 20일선·수급은 get_daily_bars·get_investor_flow 로 이어서 확인하세요. KIS 실전 계정 전용입니다.',
      z.object({
        market: z.enum(['ALL', 'KOSPI', 'KOSDAQ', 'KOSPI200']).optional().describe('ALL(기본, 전체) · KOSPI · KOSDAQ · KOSPI200'),
        share_class: z.enum(['all', 'common', 'preferred']).optional().describe('all(기본) · common(보통주만) · preferred(우선주만)'),
        limit: z.number().int().min(1).max(30).optional().describe('최대 종목 수 (기본·최대 30)'),
      }), getMarketCapRanking],
    ['get_flow_ranking', '외국인·기관 순매수 상위 (장중 가집계)', '당일 장중 외국인·기관 순매수(또는 순매도) 상위 종목과 종목별 외국인·기관 순매수 수량(주)·금액(원)·합계를 반환합니다. 증권사 직원이 09:30~14:30 사이 4~5회 입력하는 가집계 누계라 확정 수급이 아니고 당일치만 있습니다. 오늘 돈이 몰리는 종목을 찾을 때 쓰고, 확정치와 20일 누계는 종목별 get_investor_flow 로 확인하세요. KIS 실전 계정 전용입니다.',
      z.object({
        investor: z.enum(['all', 'foreign', 'institution']).optional().describe('all(기본, 외국인+기관) · foreign · institution'),
        side: z.enum(['buy', 'sell']).optional().describe('buy(기본, 순매수 상위) · sell(순매도 상위)'),
        market: z.enum(['ALL', 'KOSPI', 'KOSDAQ']).optional().describe('ALL(기본) · KOSPI · KOSDAQ'),
        sort: z.enum(['amount', 'shares']).optional().describe('amount(기본, 금액순) · shares(수량순)'),
        limit: z.number().int().min(1).max(100).optional().describe('최대 종목 수 (기본 30)'),
        detail: z.boolean().optional().describe('true 면 투신·은행·보험·기금 등 세부 주체별 값도 포함'),
      }), getFlowRanking],
    ['get_close', '정규장 종가·OHLC', '특정 날짜의 KRX 정규장 OHLCV 를 그 날 1분봉(09:00~15:30)만으로 계산해 반환합니다. close 는 15:30 봉 종가(=KRX 공식 종가)이고 시간외 단일가·NXT 체결은 섞이지 않습니다. 15:30 이후 get_quote 의 price(시간외 단일가)나 당일 일봉(시간외 포함 가능)과 혼동되는 종가 판정(손절·익절·20일선·전일 종가 대비)에 쓰세요. date 를 생략하면 오늘이며, 장중에는 complete=false 와 함께 마지막 봉 가격이 옵니다. 분봉 보관은 최대 1년, KIS 실전 계정 전용입니다.',
      z.object({
        code: codeSchema,
        date: z.string().regex(/^\d{8}$/).optional().describe('거래일 YYYYMMDD (기본 오늘)'),
      }), getRegularSession],
    ['get_us_snapshot', '미국 시장 스냅샷', '미국 지수(다우·S&P500·나스닥·나스닥100·러셀2000·필라델피아반도체 SOX·VIX), 선물(나스닥100·S&P500·WTI·브렌트·금 근월 연속), 금리·환율(미 10년물·5년물 %, 달러인덱스, 원/달러), 반도체 관심종목(엔비디아·마이크론·AMD·브로드컴·인텔·TSMC·코어위브·SOXL·SMH·EWY)의 현재가·전일 종가·등락률·당일 고저·가격 시각(ET/KST)·최근 5일 종가·연속 상승/하락 일수를 한 번에 반환합니다. groups 로 일부만, symbols 로 야후 심볼을 최대 15개 추가할 수 있습니다(예: ["SKHY", "QQQ", "ZN=F"]). 아침 브리핑·유가 선(브렌트/WTI) 판정·SOX 연속 하락 확인에 쓰세요. 소스는 Yahoo(비공식, 지연 가능)이고 개별주는 KIS 해외주식 현재가로 폴백합니다. 미국 정규장 밖에서는 직전 종가 또는 선물 값이니 marketTimeET 를 확인하세요.',
      z.object({
        groups: z.array(z.enum(['indices', 'futures', 'rates_fx', 'stocks'])).optional().describe('조회할 그룹 (기본 전부)'),
        symbols: z.array(z.string()).max(15).optional().describe('추가 야후 심볼 (최대 15개, 예: SKHY · QQQ · ZN=F · ^IRX)'),
      }), getUsSnapshot],
    ['get_us_quote', '미국 종목 현재가상세', '미국 개별종목(최대 10개)의 현재가·전일 종가·등락률·시가·고저·거래량·52주 고저·PER·PBR·시가총액·원화 환산가를 KIS 해외주식 현재가상세로 반환합니다. lastTrade 에 가장 최근 1분봉의 체결가·시각(ET/KST)·세션(pre/regular/after)과 정규장 가격 대비 괴리를 함께 줍니다. 거래소(NAS·NYS·AMS)는 자동으로 찾습니다. 지수·선물·금리는 get_us_snapshot 을 쓰세요.',
      z.object({
        symbols: z.array(z.string()).min(1).max(10).describe('미국 종목 심볼 (예: ["NVDA", "MU", "SKHY"])'),
        exchange: z.enum(['NAS', 'NYS', 'AMS']).optional().describe('거래소를 알면 지정 (기본 자동 탐색)'),
      }), getUsQuotes],
    ['get_us_daily_bars', '미국 종목 일봉', '미국 개별종목의 일봉(또는 주봉·월봉) OHLCV 를 KIS 해외주식 기간별시세로 반환합니다. 최대 500봉, 기본 수정주가, 날짜는 미국 현지 거래일이고 오래된 순입니다. 전일 대비 등락률·연속 하락·고점 대비 낙폭·ADR 과 본주 비교를 직접 계산할 때 쓰세요.',
      z.object({
        symbol: z.string().describe('미국 종목 심볼 (예: NVDA)'),
        limit: z.number().int().min(1).max(500).optional().describe('봉 수 (기본 60, 최대 500)'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('마지막 날짜 YYYYMMDD (기본 최근)'),
        period: z.enum(['D', 'W', 'M']).optional().describe('D 일봉(기본) · W 주봉 · M 월봉'),
        adjusted: z.boolean().optional().describe('수정주가 여부 (기본 true)'),
        exchange: z.enum(['NAS', 'NYS', 'AMS']).optional().describe('거래소를 알면 지정'),
      }), getUsDailyBars],
    ['get_us_minute_bars', '미국 종목 분봉', '미국 개별종목의 최근 분봉(1·5·10·15·30·60분, 최대 120개)을 KIS 해외주식 분봉으로 반환합니다. 각 봉에 현지(ET)·한국 시각과 세션(pre/regular/after)이 붙습니다. 장중 흐름, 실적 발표 직후 움직임, 시간외 체결 확인에 쓰세요.',
      z.object({
        symbol: z.string().describe('미국 종목 심볼 (예: NVDA)'),
        interval: z.number().int().optional().describe('분 간격 1·5·10·15·30·60 (기본 5)'),
        limit: z.number().int().min(1).max(120).optional().describe('봉 수 (기본 60, 최대 120)'),
        include_prev: z.boolean().optional().describe('전일 봉 포함 여부 (기본 false)'),
        exchange: z.enum(['NAS', 'NYS', 'AMS']).optional().describe('거래소를 알면 지정'),
      }), getUsMinuteBars],
    ['get_disclosures', '공시 목록 (DART)', '금융감독원 전자공시(OpenDART)의 공시 목록을 최신순으로 반환합니다. codes 를 주면 종목별(최대 10종목, 기본 최근 90일)로, 생략하면 시장 전체(기본 오늘, 최대 7일)에서 찾습니다. 공시마다 날짜·제목·제출인·접수번호·원문 링크와 제목 기반 태그(earnings 잠정실적 · earnings_schedule 결산실적공시예고·IR 개최 · order 단일판매ㆍ공급계약 · dilution 증자·CB · buyback · dividend · ownership 대량보유·임원 주요주주 · periodic 정기보고서 · mna · investment · risk)가 붙고, summary 에 실적 일정·실적·수주·위험 공시를 따로 모아 줍니다. 종목을 사기 전 실적 발표일과 최근 공시를 확인하거나, 급등락·블록딜의 원인 공시를 찾거나, 오늘 수주 공시가 나온 종목을 훑을 때 쓰세요. 금액 등 숫자는 get_disclosure_document 로 원문을 열어 확인합니다. 서버에 DART_API_KEY 가 필요합니다.',
      z.object({
        codes: z.array(z.string().regex(/^[0-9A-Za-z]{6}$/)).max(10).optional().describe('6자리 종목코드 목록 (생략하면 시장 전체)'),
        days: z.number().int().min(1).max(1100).optional().describe('종료일부터 거슬러 볼 달력 일수 (종목 기본 90, 시장 전체 기본 1·최대 7)'),
        start_date: z.string().regex(/^\d{8}$/).optional().describe('시작일 YYYYMMDD (days 대신)'),
        end_date: z.string().regex(/^\d{8}$/).optional().describe('종료일 YYYYMMDD (기본 오늘)'),
        type: z.enum(['periodic', 'major', 'issuance', 'ownership', 'other', 'audit', 'exchange', 'ftc']).optional().describe('공시유형: periodic 정기 · major 주요사항 · issuance 발행 · ownership 지분 · other 기타(자기주식 등) · exchange 거래소공시(잠정실적·공급계약·실적예고·IR)'),
        tags: z.array(z.enum(['earnings', 'earnings_schedule', 'guidance', 'order', 'dilution', 'buyback', 'dividend', 'ownership', 'periodic', 'mna', 'investment', 'risk'])).optional().describe('이 태그 중 하나라도 붙은 공시만'),
        keyword: z.string().max(40).optional().describe('제목·회사명에 포함된 글자로 거르기 (예: 공급계약)'),
        market: z.enum(['KOSPI', 'KOSDAQ']).optional().describe('시장 전체 조회에서 시장 한정'),
        final_only: z.boolean().optional().describe('true 면 정정 전 공시는 빼고 최종본만'),
        limit: z.number().int().min(1).max(200).optional().describe('최대 건수 (기본 40, 여러 종목이면 종목별로 나눔)'),
      }), getDisclosures],
    ['get_disclosure_document', '공시 원문 (DART)', '접수번호(rcept_no)로 공시 원문을 텍스트로 반환합니다. 표는 행마다 한 줄, 칸은 " | " 로 구분됩니다. 잠정실적의 매출·영업이익, 공급계약의 계약금액·매출 대비 비율·계약기간, 증자 규모, 지분 변동 사유처럼 제목에 없는 숫자를 확인할 때 쓰세요. 긴 문서는 max_chars(기본 6000)까지만 오고 nextOffset 으로 이어 읽으며, keyword 를 주면 그 단어 주변만 발췌합니다. 첨부가 여러 개면 files 목록을 보고 file 번호로 고릅니다. 서버에 DART_API_KEY 가 필요합니다.',
      z.object({
        rcept_no: z.string().regex(/^\d{14}$/).describe('14자리 접수번호 (get_disclosures 의 rceptNo)'),
        keyword: z.string().max(40).optional().describe('이 단어 주변만 발췌 (예: 영업이익)'),
        max_chars: z.number().int().min(500).max(20000).optional().describe('최대 글자 수 (기본 6000)'),
        offset: z.number().int().min(0).optional().describe('시작 위치 (이어 읽기)'),
        file: z.number().int().min(0).optional().describe('ZIP 안 파일 번호 (기본 0 = 본문)'),
      }), getDisclosureDocument],
    ['get_us_macro', '미국 거시지표 (FRED)', '미국 경제지표의 실제 수치를 세인트루이스 연준 FRED 에서 반환합니다. series 에 별칭(CPI · CORE_CPI · PPI · CORE_PPI · PCE · CORE_PCE · UNEMPLOYMENT · PAYROLLS · JOBLESS_CLAIMS · RETAIL_SALES · INDUSTRIAL_PRODUCTION · GDP · GDP_GROWTH · CONSUMER_SENTIMENT · FED_FUNDS · FED_TARGET_UPPER · FED_TARGET_LOWER · UST2Y · UST10Y · UST30Y · YIELD_CURVE_10Y2Y · BREAKEVEN_10Y · HY_SPREAD · DOLLAR_INDEX_BROAD · WTI · VIX)이나 FRED 시리즈 ID 를 최대 10개 넣습니다. 생략하면 CPI·근원 CPI·PPI·실업률·고용·기준금리 상단·10년물입니다. 시리즈마다 최근 관측값(오래된 순)과 직전 대비·전년 대비 변화, 다음 발표 예정일을 줍니다. CPI·PPI·고용 발표 수치를 기사 대신 원자료로 확인하거나 발표 일정을 볼 때 쓰세요. 시장 예상치(컨센서스)는 없습니다. 서버에 FRED_API_KEY 가 필요합니다.',
      z.object({
        series: z.array(z.string().max(40)).max(10).optional().describe('별칭 또는 FRED 시리즈 ID (예: ["CPI", "CORE_CPI", "DGS10"])'),
        limit: z.number().int().min(1).max(120).optional().describe('시리즈당 관측값 수 (기본 6)'),
        include_release: z.boolean().optional().describe('다음 발표 예정일 포함 여부 (기본 true, false 면 더 빠름)'),
      }), getUsMacro],
    ['get_kr_macro', '한국 거시지표 (한국은행 ECOS)', '한국은행 경제통계시스템(ECOS)의 지표를 반환합니다. mode=key(기본): 100대 통계지표 최신값(기준금리·환율·물가·수출·경상수지 등)을 keyword 로 걸러서. mode=series: indicator 별칭(base_rate 기준금리 · usdkrw 원/달러 · cpi 소비자물가지수 · ktb3y · ktb10y) 또는 stat_code+item_codes+cycle 로 시계열과 직전 대비·전년 대비 변화. mode=search: keyword 로 통계표 코드 찾기. mode=items: 통계표의 항목코드 목록. 별칭에 없는 지표는 search → items → series 순서로 찾으세요. 서버에 ECOS_API_KEY 가 필요합니다.',
      z.object({
        mode: z.enum(['key', 'series', 'search', 'items']).optional().describe('key(기본) · series · search · items'),
        indicator: z.enum(['base_rate', 'usdkrw', 'cpi', 'ktb3y', 'ktb10y']).optional().describe('series 용 별칭'),
        keyword: z.string().max(40).optional().describe('key·search·items 에서 이름에 포함된 글자'),
        stat_code: z.string().regex(/^[0-9A-Za-z]{3,12}$/).optional().describe('통계표 코드 (예: 722Y001)'),
        item_codes: z.array(z.string().regex(/^[0-9A-Za-z_*\-]{1,20}$/)).max(4).optional().describe('항목코드 (통계표의 항목 순서대로, 최대 4개)'),
        cycle: z.enum(['D', 'M', 'Q', 'A']).optional().describe('주기: D 일 · M 월 · Q 분기 · A 년'),
        start: z.string().regex(/^\d{4}(\d{2}|\d{4}|Q[1-4])?$/).optional().describe('시작 시점 (D: YYYYMMDD · M: YYYYMM · Q: YYYYQn · A: YYYY)'),
        end: z.string().regex(/^\d{4}(\d{2}|\d{4}|Q[1-4])?$/).optional().describe('종료 시점 (형식은 start 와 같음)'),
        limit: z.number().int().min(1).max(500).optional().describe('항목당 관측값 수 (기본 12)'),
      }), getKrMacro],
    ['get_rule_backtest', '월초 선정·규칙 시뮬레이션', '종목 목록과 달(YYYYMM)을 주면 종목별로 (1) 그 달 직전 거래일 종가 기준 선정 지표(20일선 대비·20일 등락·변동성·외국인/기관 20일·5일 순매수)와 (2) 그 달에 매매 규칙(첫 N거래일 안에 종가가 이틀 연속 하락한 날 종가 매수 → 목표가 도달 시 익절, 종가 손절선 이탈 시 다음 날 시가 정리, 아니면 월말 종가)을 적용한 결과를 반환합니다. 비교용으로 첫 거래일 종가 매수(day1)와 매수 창 마지막 날 종가 매수(forced)도 같이 줍니다. 기본은 선정 기준 통과 종목만 돌려주고(include=all 이면 전부), closes 에는 전 종목의 기준일 종가가 들어 있습니다. 여러 달을 차례로 불러 "여러 종목 대기 명단" 규칙을 검증할 때 쓰세요. 수정주가·비용 미반영, 금액은 억원입니다. 종목당 KIS 를 2번 부르므로 80종목이면 10여 초 걸립니다. KIS 실전 계정 전용입니다.',
      z.object({
        codes: z.array(codeSchema).min(1).max(80).describe('6자리 종목코드 목록 (최대 80개)'),
        month: z.string().regex(/^\d{6}$/).describe('시뮬레이션할 달 YYYYMM'),
        window: z.number().int().min(1).max(10).optional().describe('매수 창 거래일 수 (기본 5)'),
        take_profit_pct: z.number().positive().max(100).optional().describe('익절 % (기본 10)'),
        stop_loss_pct: z.number().positive().max(99).optional().describe('종가 손절 % (기본 15)'),
        include: z.enum(['passed', 'all']).optional().describe('passed(기본, 선정 기준 통과 종목만) · all(전 종목)'),
      }), getRuleBacktest],
  ]) {
    server.registerTool(name, { title, description, inputSchema: schema, annotations: READ_ONLY }, async (input) => {
      try { return jsonResult(await handler(input)) } catch (e) { return errorResult(e) }
    })
  }

  // 토스증권 — 허용 IP Mac 이 동기화해 Supabase 에 쌓은 값만 읽는다 (조회 전용, 주문 도구 없음)
  const TOSS_NOTE = '토스 Open API 는 허용 IP 에서만 열려 Mac 동기화 값을 읽습니다. 모든 값에 fetchedAt·ageMinutes 가 붙으니 실시간으로 단정하지 말고, 오래됐으면(stale) get_toss_sync_status 로 동기화 상태를 확인하세요.'
  const tossSymbol = z.string().regex(/^[0-9A-Za-z.-]{1,12}$/).describe('국내 6자리 코드(005930) 또는 미국 티커(AAPL)')
  const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  for (const [name, title, description, schema, handler] of [
    ['get_toss_account', '토스 실계좌', `토스증권 실계좌의 계좌 목록, 보유 주식(수량·평단·현재가·평가·손익·당일손익, 원화/달러 합계), 매수가능금액(KRW·USD), 수수료, 보유 종목별 판매가능수량, 대기 주문, 조건주문(OPEN·CLOSED)을 반환합니다. Signal15 기록(get_portfolio)이 아니라 증권사 원장 기준입니다. ${TOSS_NOTE}`,
      z.object({}), () => getTossAccount(userId)],
    ['get_toss_orders', '토스 주문·체결 내역', `토스증권 주문 내역을 최신순으로 반환합니다. status: open(대기)·closed(종료)·filled(체결 수량 있음)·all. 체결 수량·평균 체결가·수수료·세금·체결 시각이 들어 있어 매매일지 작성·실현손익 확인에 쓰세요. 동기화는 최근 7일을 계속 갱신하고, 더 과거는 --backfill-days 로 채운 만큼만 있습니다. ${TOSS_NOTE}`,
      z.object({
        status: z.enum(['open', 'closed', 'filled', 'all']).optional().describe('기본 all'),
        code: tossSymbol.optional(),
        from: ymd.optional().describe('주문일 시작 YYYY-MM-DD (KST)'),
        to: ymd.optional().describe('주문일 끝 YYYY-MM-DD (KST)'),
        limit: z.number().int().min(1).max(300).optional().describe('기본 50'),
      }), (input) => getTossOrders(userId, input)],
    ['get_toss_stock', '토스 종목 데이터', `보유·관심종목 한 종목의 토스 데이터를 모아 반환합니다: 현재가, 호가·최근 체결(보유 종목만), 상하한가, 종목 정보, 매수 유의사항, 일봉(수정주가), 그리고 국내 종목 수급 — 투자자별 매매, 프로그램매매, 공매도, 신용(융자·대주 잔고), 대차. sections 로 필요한 것만 고르면 응답이 짧아집니다. 공매도·신용·대차는 KIS 도구에 없는 데이터입니다. ${TOSS_NOTE}`,
      z.object({
        code: tossSymbol,
        sections: z.array(z.enum(['price', 'orderbook', 'trades', 'price_limits', 'info', 'warnings', 'candles', 'investor_trading', 'program_trades', 'short_selling', 'credit_trades', 'securities_lending'])).optional().describe('기본 전부'),
        rows: z.number().int().min(1).max(100).optional().describe('시계열 최근 몇 개 (기본 20)'),
      }), (input) => getTossStock(userId, input)],
    ['get_toss_market', '토스 시장 지표', `원/달러 환율(1분 갱신 기준환율), 코스피·코스닥 등 지수 시세, 한국·미국 장 운영 시간(전·당·익 영업일), 코스피·코스닥 투자자별 거래대금(개인·외국인·기관 세부 7개), 투자자별 순매수 상위 종목을 반환합니다. ${TOSS_NOTE}`,
      z.object({
        index_interval: z.enum(['1d', '1w', '1mo']).optional().describe('지수 투자자별 거래대금 주기 (기본 1d)'),
        rows: z.number().int().min(1).max(100).optional().describe('시계열·랭킹 최근 몇 개 (기본 10)'),
      }), (input) => getTossMarket(userId, input)],
    ['get_toss_ranking', '토스 랭킹', `종목 랭킹 또는 섹터 랭킹을 반환합니다. scope=stock: type MARKET_TRADING_AMOUNT·MARKET_TRADING_VOLUME·TOP_GAINERS·TOP_LOSERS·TOSS_SECURITIES_TRADING_AMOUNT(토스 고객 거래대금), duration realtime·1d·1w. scope=sector: type TOP_GAINERS·MARKET_TRADING_AMOUNT, duration 1d·1w·1mo. 동기화하는 조합만 있고, 없으면 available 목록을 돌려줍니다. 돈이 어느 종목·섹터로 몰리는지 볼 때 쓰세요. ${TOSS_NOTE}`,
      z.object({
        scope: z.enum(['stock', 'sector']).optional().describe('기본 stock'),
        type: z.string().describe('랭킹 종류 (설명 참고)'),
        country: z.enum(['KR', 'US']).optional().describe('기본 KR'),
        duration: z.string().describe('기간 (설명 참고)'),
        limit: z.number().int().min(1).max(100).optional().describe('기본 30'),
      }), (input) => getTossRanking(userId, input)],
    ['get_toss_sectors', '토스 섹터', `sector_id 없이 부르면 섹터 목록(대·중·소분류)을, sector_id 를 주면 그 대분류 섹터의 기간별 수익률(1d~1y), 시총순 구성 종목, 관련 ETF 를 반환합니다. ${TOSS_NOTE}`,
      z.object({
        sector_id: z.string().optional(),
        country: z.enum(['KR', 'US']).optional().describe('기본 KR'),
        stocks_limit: z.number().int().min(1).max(100).optional().describe('구성종목·ETF 최대 개수 (기본 30)'),
      }), (input) => getTossSectors(userId, input)],
    ['get_toss_reconcile', '토스 ↔ Signal15 대사', '토스 실계좌 보유(수량·평단)와 Signal15 보유 기록을 종목별로 비교하고, 토스 체결 중 Signal15 매매 기록(pro_trades)에 없는 건을 찾습니다. 매매일지를 업데이트하기 전에 빠진 거래가 있는지 볼 때 쓰세요. since(YYYY-MM-DD, 기본 30일 전) 이후 체결만 봅니다.',
      z.object({ since: ymd.optional() }), (input) => getTossReconcile(userId, input)],
    ['get_toss_sync_status', '토스 동기화 상태', 'Mac 토스 동기화의 tier 별(account·market·flow·ranking·daily) 마지막 실행·성공 시각, 최근 오류, 공인 IP 와 IP 변경 여부를 반환합니다. 토스 값이 오래됐거나(stale) 비어 있을 때 먼저 확인하세요.',
      z.object({}), () => getTossSyncStatus(userId)],
  ]) {
    server.registerTool(name, { title, description, inputSchema: schema, annotations: READ_ONLY }, async (input) => {
      try { return jsonResult(await handler(input)) } catch (e) { return errorResult(e) }
    })
  }

  server.registerTool(
    'get_server_status',
    {
      title: '서버 연결 상태',
      description:
        'Signal15 MCP 서버가 KIS 실전(prod)·모의(vps) 중 어디에 연결돼 있는지, 배포 버전(커밋·호스트), 등록된 도구 목록을 반환합니다. 비밀값은 포함하지 않습니다. 실전 전용 도구가 모의투자 서버 오류를 내거나 새 도구가 보이지 않을 때 먼저 확인하세요.',
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return jsonResult(getServerStatus(toolNames))
      } catch (e) {
        return errorResult(e)
      }
    },
  )

  return server
}
