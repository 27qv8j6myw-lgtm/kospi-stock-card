/**
 * 토스증권 → Supabase 동기화 작업 (조회 전용).
 *
 * 허용 IP 로 등록한 Mac 에서 scripts/toss-sync.mjs 가 이 함수들을 주기적으로 부른다.
 * 결과는 원본 JSON 그대로 저장하고, 해석·요약은 MCP 쪽(server/mcp/tossData.mjs)이 맡는다.
 *
 * 저장소
 * - toss_snapshots : (user_id, kind, key) 마다 최신 응답 1건 — 계좌·시세·수급·랭킹·섹터
 * - toss_orders    : 주문 1건당 1행 — 체결 내역 누적 (매매일지 대사용)
 * - toss_sync_runs : 실행 기록 — 성공 여부, 호출 수, 오류, 공인 IP
 * - pro_trades·pro_holdings : account tier 끝에 새 국내 체결을 Signal15 매매일지에 자동 기록
 *
 * tier
 * - account : 계좌 목록·보유·매수가능금액·수수료·판매가능수량·주문(대기/최근 체결)·조건주문
 * - market  : 현재가·환율·지수/채권 시세·보유종목 호가·체결
 * - flow    : 추적 종목 투자자별 매매·프로그램·공매도·신용·대차, 투자자별 순매수 랭킹, 지수 투자자 거래대금
 * - ranking : 거래대금·거래량·등락률 랭킹, 섹터 랭킹
 * - daily   : 종목 정보·매수 유의사항·상하한가·일봉, 지수 일봉, 장 캘린더, 섹터 목록·상세·구성종목·ETF
 */
import { isKrSymbol, pickList } from './tossClient.mjs'

export const SYNC_TIERS = ['account', 'market', 'flow', 'ranking', 'daily']

/** 지수·채권 시세 기본 심볼 (TOSS_INDICATOR_SYMBOLS 로 바꿀 수 있다) */
const DEFAULT_INDICATORS = ['KOSPI', 'KOSDAQ']

const RANKING_COMBOS = [
  ['MARKET_TRADING_AMOUNT', 'realtime'],
  ['MARKET_TRADING_AMOUNT', '1d'],
  ['MARKET_TRADING_VOLUME', 'realtime'],
  ['TOP_GAINERS', '1d'],
  ['TOP_GAINERS', '1w'],
  ['TOP_LOSERS', '1d'],
  ['TOP_LOSERS', '1w'],
  ['TOSS_SECURITIES_TRADING_AMOUNT', 'realtime'],
  ['TOSS_SECURITIES_TRADING_AMOUNT', '1d'],
]
const SECTOR_RANKING_COMBOS = [
  ['TOP_GAINERS', '1d'],
  ['TOP_GAINERS', '1w'],
  ['TOP_GAINERS', '1mo'],
  ['MARKET_TRADING_AMOUNT', '1d'],
]
const FLOW_KINDS = [
  ['investor_trading', 'investor-trading'],
  ['program_trades', 'program-trades'],
  ['short_selling', 'short-selling'],
  ['credit_trades', 'credit-trades'],
  ['securities_lending', 'securities-lending'],
]

/** @param {Date} d */
export function kstDateKey(d) {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10)
}

/** 토스 주문 목록 1회 조회의 최대 기간(일) */
export const ORDER_WINDOW_DAYS = 30

/**
 * 오늘(KST)까지 days 일을 30일 이하 창 [from, to] 로 나눈다 (최신 창부터).
 * @param {Date} now
 * @param {number} days
 * @returns {[string, string][]}
 */
export function orderWindows(now, days) {
  const out = []
  const dayMs = 86400_000
  let end = now.getTime()
  const start = now.getTime() - Math.max(1, days) * dayMs
  while (end > start) {
    const from = Math.max(start, end - (ORDER_WINDOW_DAYS - 1) * dayMs)
    out.push([kstDateKey(new Date(from)), kstDateKey(new Date(end))])
    end = from - dayMs
  }
  return out
}

/**
 * @typedef {{
 *   client: import('./tossClient.mjs').TossClient,
 *   supabase: import('@supabase/supabase-js').SupabaseClient,
 *   userId: string,
 *   now?: () => Date,
 *   log?: (msg: string) => void,
 *   indicatorSymbols?: string[],
 *   closedOrderDays?: number,
 *   autoRecord?: boolean,
 *   recordGroupId?: string,
 * }} SyncContext
 */

class SyncRun {
  /** @param {SyncContext} ctx */
  constructor(ctx) {
    this.ctx = ctx
    this.now = ctx.now ?? (() => new Date())
    /** @type {any[]} */
    this.snapshots = []
    /** @type {{ step: string, message: string, code?: string }[]} */
    this.errors = []
    this.steps = 0
    /** @type {any} account tier 의 Signal15 자동 기록 결과 */
    this.record = null
  }

  /**
   * @param {string} kind
   * @param {string} key
   * @param {unknown} data
   */
  put(kind, key, data) {
    this.snapshots.push({
      user_id: this.ctx.userId,
      kind,
      key: String(key),
      data: data ?? null,
      fetched_at: this.now().toISOString(),
    })
  }

  /**
   * 한 단계 실행. 실패해도 tier 전체를 멈추지 않고 오류만 남긴다.
   * @template T
   * @param {string} step
   * @param {() => Promise<T>} fn
   * @returns {Promise<T | undefined>}
   */
  async step(step, fn) {
    this.steps += 1
    try {
      return await fn()
    } catch (e) {
      const err = /** @type {any} */ (e)
      this.errors.push({ step, message: String(err?.message ?? err), code: err?.code })
      this.ctx.log?.(`  ✗ ${step}: ${err?.message ?? err}`)
      // IP 차단·인증 실패는 이후 호출도 전부 실패하므로 즉시 중단
      if (err?.code === 'ip-not-allowed' || err?.code === 'access_denied' || err?.status === 403) throw e
      return undefined
    }
  }

  async flush() {
    const { supabase } = this.ctx
    for (let i = 0; i < this.snapshots.length; i += 500) {
      const chunk = this.snapshots.slice(i, i + 500)
      const { error } = await supabase.from('toss_snapshots').upsert(chunk, { onConflict: 'user_id,kind,key' })
      if (error) throw new Error(`toss_snapshots 저장 실패: ${error.message}`)
    }
    const count = this.snapshots.length
    this.snapshots = []
    return count
  }
}

/** @param {unknown} v */
function upperSymbol(v) {
  return String(v ?? '').trim().toUpperCase()
}

/**
 * 추적 종목 = Signal15 보유 + 관심종목 + 토스 보유 (스냅샷에 저장된 최신값).
 * @param {SyncContext} ctx
 * @returns {Promise<{ all: string[], kr: string[], held: string[] }>}
 */
export async function loadTrackedSymbols(ctx) {
  const { supabase, userId } = ctx
  const [holdings, watch, toss] = await Promise.all([
    supabase.from('pro_holdings').select('code').eq('user_id', userId),
    supabase.from('pro_watchlist').select('code').eq('user_id', userId),
    supabase.from('toss_snapshots').select('data').eq('user_id', userId).eq('kind', 'holdings'),
  ])
  const held = new Set()
  const all = new Set()
  for (const r of holdings.data ?? []) {
    const s = upperSymbol(r.code)
    if (s) { held.add(s); all.add(s) }
  }
  for (const r of watch.data ?? []) {
    const s = upperSymbol(r.code)
    if (s) all.add(s)
  }
  for (const r of toss.data ?? []) {
    for (const item of r.data?.items ?? []) {
      const s = upperSymbol(item?.symbol)
      if (s) { held.add(s); all.add(s) }
    }
  }
  const list = [...all].filter((s) => /^[A-Z0-9.-]{1,12}$/.test(s))
  return { all: list, kr: list.filter(isKrSymbol), held: [...held].filter((s) => list.includes(s)) }
}

/**
 * 토스 주문 1건 → toss_orders 행
 * @param {string} userId
 * @param {string | number} accountSeq
 * @param {any} o
 * @param {string} fetchedAt
 */
export function orderRow(userId, accountSeq, o, fetchedAt) {
  const status = typeof o?.status === 'string' ? o.status : (o?.status?.code ?? o?.status?.value ?? null)
  return {
    user_id: userId,
    order_id: String(o.orderId),
    account_seq: String(accountSeq),
    symbol: upperSymbol(o.symbol) || null,
    side: o?.side ? String(o.side).toUpperCase() : null,
    status: status ? String(status) : null,
    ordered_at: o?.orderedAt ?? null,
    filled_at: o?.execution?.filledAt ?? null,
    filled_quantity: o?.execution?.filledQuantity ?? null,
    average_filled_price: o?.execution?.averageFilledPrice ?? null,
    data: o,
    fetched_at: fetchedAt,
  }
}

/** @param {SyncContext} ctx @param {any[]} rows */
async function upsertOrders(ctx, rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await ctx.supabase
      .from('toss_orders')
      .upsert(rows.slice(i, i + 500), { onConflict: 'user_id,order_id' })
    if (error) throw new Error(`toss_orders 저장 실패: ${error.message}`)
  }
}

/**
 * 자동 기록할 Signal15 그룹: TOSS_SIGNAL15_GROUP_ID → 이름이 '메인계좌' → 그룹이 하나뿐이면 그것.
 * @param {SyncContext} ctx
 */
async function resolveRecordGroup(ctx) {
  if (ctx.recordGroupId) return ctx.recordGroupId
  const { data, error } = await ctx.supabase
    .from('pro_groups')
    .select('id, name')
    .eq('user_id', ctx.userId)
    .order('sort_order', { ascending: true })
  if (error) throw new Error(`pro_groups 조회 실패: ${error.message}`)
  const groups = data ?? []
  const main = groups.find((g) => g.name === '메인계좌') ?? (groups.length === 1 ? groups[0] : null)
  if (!main) throw new Error('자동 기록할 Signal15 그룹을 정할 수 없습니다 — .env 에 TOSS_SIGNAL15_GROUP_ID 를 넣어 주세요')
  return main.id
}

/**
 * 새 토스 체결(국내)을 Signal15 매매일지·보유·실현손익에 반영한다.
 * 실제 처리는 DB 함수 toss_apply_fills_to_signal15 (scripts/supabase-toss-auto-record.sql) 한 번 = 한 트랜잭션.
 * 이미 기록된 주문(toss_order_id)은 건너뛰고, 앱에서 손으로 넣은 같은 거래는 주문번호만 연결한다.
 * @param {SyncContext} ctx
 * @returns {Promise<null | { applied: number, linked: number, realizedProfit: number, trades: any[], blocked: any[] }>}
 */
export async function recordFillsToSignal15(ctx) {
  if (ctx.autoRecord === false) return null
  const groupId = await resolveRecordGroup(ctx)
  const now = ctx.now?.() ?? new Date()
  const since = new Date(now.getTime() - 14 * 86400_000).toISOString()
  const { data, error } = await ctx.supabase.rpc('toss_apply_fills_to_signal15', {
    p_user: ctx.userId,
    p_group: groupId,
    p_since: since,
  })
  if (error) throw new Error(`Signal15 자동 기록 실패: ${error.message}`)
  return data ?? null
}

/** @param {SyncRun} run */
async function syncAccount(run) {
  const { client, userId } = run.ctx
  const now = run.now()
  const accounts = await run.step('accounts', () => client.get('/api/v1/accounts'))
  if (accounts === undefined) return
  run.put('accounts', 'all', accounts)
  const list = pickList(accounts, 'accounts')

  for (const acc of list) {
    const seq = acc?.accountSeq
    if (seq == null) continue

    const holdings = await run.step(`holdings:${seq}`, () => client.get('/api/v1/holdings', {}, { accountSeq: seq }))
    if (holdings !== undefined) run.put('holdings', seq, holdings)

    for (const currency of ['KRW', 'USD']) {
      const bp = await run.step(`buying_power:${seq}:${currency}`, () =>
        client.get('/api/v1/buying-power', { currency }, { accountSeq: seq }))
      if (bp !== undefined) run.put('buying_power', `${seq}:${currency}`, bp)
    }

    const commissions = await run.step(`commissions:${seq}`, () => client.get('/api/v1/commissions', {}, { accountSeq: seq }))
    if (commissions !== undefined) run.put('commissions', seq, commissions)

    for (const item of pickList(holdings, 'items')) {
      const symbol = upperSymbol(item?.symbol)
      if (!symbol) continue
      const sq = await run.step(`sellable:${seq}:${symbol}`, () =>
        client.get('/api/v1/sellable-quantity', { symbol }, { accountSeq: seq }))
      if (sq !== undefined) run.put('sellable_quantity', `${seq}:${symbol}`, sq)
    }

    const fetchedAt = now.toISOString()
    const open = await run.step(`orders_open:${seq}`, () =>
      client.get('/api/v1/orders', { status: 'OPEN' }, { accountSeq: seq }))
    if (open !== undefined) {
      const orders = pickList(open, 'orders')
      run.put('orders_open', seq, orders)
      await upsertOrders(run.ctx, orders.filter((o) => o?.orderId).map((o) => orderRow(userId, seq, o, fetchedAt)))
    }

    // 토스는 from 부터 최대 30일만 돌려주므로 30일 창으로 나눠 받는다
    const days = run.ctx.closedOrderDays ?? 7
    for (const [from, to] of orderWindows(now, days)) {
      const closed = await run.step(`orders_closed:${seq}:${from}`, () =>
        client.getAllPages('/api/v1/orders', { status: 'CLOSED', from, to, limit: 100 }, {
          accountSeq: seq, listKey: 'orders', maxPages: 20,
        }))
      if (closed !== undefined && closed.length) {
        await upsertOrders(run.ctx, closed.filter((o) => o?.orderId).map((o) => orderRow(userId, seq, o, fetchedAt)))
      }
    }

    for (const status of ['OPEN', 'CLOSED']) {
      const cond = await run.step(`conditional_orders:${seq}:${status}`, () =>
        client.getAllPages('/api/v1/conditional-orders', { status, limit: 100 }, {
          accountSeq: seq, listKey: 'conditionalOrders', maxPages: 5,
        }))
      if (cond !== undefined) run.put('conditional_orders', `${seq}:${status}`, cond)
    }
  }

  // 방금 저장한 체결을 Signal15 매매일지에 자동 기록
  const rec = await run.step('signal15_record', () => recordFillsToSignal15(run.ctx))
  if (rec) {
    run.record = rec
    run.put('signal15_record', 'last', { ...rec, at: now.toISOString() })
    for (const t of rec.trades ?? []) {
      const pnl = t.realizedProfit == null ? '' : ` · 실현 ${Math.round(Number(t.realizedProfit)).toLocaleString('ko-KR')}원`
      run.ctx.log?.(`  ✓ Signal15 기록: ${t.name ?? t.code} ${t.side === 'buy' ? '매수' : '매도'} ${t.quantity}주 @${Number(t.price).toLocaleString('ko-KR')}${pnl}`)
    }
    if (rec.blocked?.length) {
      const list = rec.blocked.map((b) => `${b.name ?? b.code} 매도 ${b.quantity}주(Signal15 보유 ${b.signal15Quantity}주)`).join(', ')
      run.errors.push({
        step: 'signal15_record',
        code: 'signal15-blocked',
        message: `Signal15 보유보다 많은 매도라 기록하지 않았습니다: ${list}. 앱에서 보유를 맞추면 다음 동기화 때 이어서 기록합니다.`,
      })
    }
  }
}

/** @param {SyncRun} run */
async function syncMarket(run) {
  const { client } = run.ctx
  const tracked = await loadTrackedSymbols(run.ctx)

  for (let i = 0; i < tracked.all.length; i += 200) {
    const batch = tracked.all.slice(i, i + 200)
    const prices = await run.step(`prices:${i}`, () => client.get('/api/v1/prices', { symbols: batch.join(',') }))
    const list = pickList(prices, 'prices')
    for (const p of list) {
      const s = upperSymbol(p?.symbol)
      if (s) run.put('price', s, p)
    }
  }

  const fx = await run.step('exchange_rate', () =>
    client.get('/api/v1/exchange-rate', { baseCurrency: 'USD', quoteCurrency: 'KRW' }))
  if (fx !== undefined) run.put('exchange_rate', 'USD-KRW', fx)

  const indicators = run.ctx.indicatorSymbols ?? DEFAULT_INDICATORS
  const ind = await run.step('indicator_prices', () =>
    client.get('/api/v1/market-indicators/prices', { symbols: indicators.join(',') }))
  if (ind !== undefined) {
    const list = pickList(ind, 'prices')
    if (list.length === 0) run.put('indicator_price', 'all', ind)
    for (const p of list) {
      const s = upperSymbol(p?.symbol)
      if (s) run.put('indicator_price', s, p)
    }
  }

  for (const symbol of tracked.held) {
    const ob = await run.step(`orderbook:${symbol}`, () => client.get('/api/v1/orderbook', { symbol }))
    if (ob !== undefined) run.put('orderbook', symbol, ob)
    const tr = await run.step(`trades:${symbol}`, () => client.get('/api/v1/trades', { symbol, count: 50 }))
    if (tr !== undefined) run.put('trades', symbol, tr)
  }
}

/** @param {SyncRun} run */
async function syncFlow(run) {
  const { client } = run.ctx
  const tracked = await loadTrackedSymbols(run.ctx)
  for (const symbol of tracked.kr) {
    for (const [kind, seg] of FLOW_KINDS) {
      const data = await run.step(`${kind}:${symbol}`, () =>
        client.get(`/api/v1/stocks/${encodeURIComponent(symbol)}/${seg}`, { count: 100 }))
      if (data !== undefined) run.put(kind, symbol, data)
    }
  }
  const rank = await run.step('investor_trading_ranking', () =>
    client.get('/api/v1/rankings/investor-trading', { count: 100 }))
  if (rank !== undefined) run.put('investor_trading_ranking', 'KR', rank)

  for (const idx of ['KOSPI', 'KOSDAQ']) {
    for (const interval of ['1d', '1w', '1mo']) {
      const data = await run.step(`index_investor_trading:${idx}:${interval}`, () =>
        client.get(`/api/v1/market-indicators/${idx}/investor-trading`, { interval, count: 100 }))
      if (data !== undefined) run.put('index_investor_trading', `${idx}:${interval}`, data)
    }
  }
}

/** @param {SyncRun} run */
async function syncRanking(run) {
  const { client } = run.ctx
  for (const country of ['KR', 'US']) {
    for (const [type, duration] of RANKING_COMBOS) {
      const data = await run.step(`ranking:${type}:${country}:${duration}`, () =>
        client.get('/api/v1/rankings', { type, marketCountry: country, duration, count: 100 }))
      if (data !== undefined) run.put('ranking', `${type}:${country}:${duration}`, data)
    }
    for (const [type, duration] of SECTOR_RANKING_COMBOS) {
      const data = await run.step(`sector_ranking:${type}:${country}:${duration}`, () =>
        client.get('/api/v1/sectors/rankings', { type, marketCountry: country, duration }))
      if (data !== undefined) run.put('sector_ranking', `${type}:${country}:${duration}`, data)
    }
  }
}

/** @param {SyncRun} run */
async function syncDaily(run) {
  const { client } = run.ctx
  const tracked = await loadTrackedSymbols(run.ctx)
  const today = kstDateKey(run.now())

  for (let i = 0; i < tracked.all.length; i += 200) {
    const batch = tracked.all.slice(i, i + 200)
    const info = await run.step(`stocks:${i}`, () => client.get('/api/v1/stocks', { symbols: batch.join(',') }))
    const list = pickList(info, 'stocks')
    for (const s of list) {
      const sym = upperSymbol(s?.symbol)
      if (sym) run.put('stock_info', sym, s)
    }
  }

  for (const symbol of tracked.all) {
    const w = await run.step(`warnings:${symbol}`, () => client.get(`/api/v1/stocks/${encodeURIComponent(symbol)}/warnings`))
    if (w !== undefined) run.put('warnings', symbol, w)
    const pl = await run.step(`price_limits:${symbol}`, () => client.get('/api/v1/price-limits', { symbol }))
    if (pl !== undefined) run.put('price_limits', symbol, pl)
    const c = await run.step(`candles_1d:${symbol}`, () =>
      client.get('/api/v1/candles', { symbol, interval: '1d', count: 200, adjusted: true }))
    if (c !== undefined) run.put('candles_1d', symbol, c)
  }

  for (const idx of run.ctx.indicatorSymbols ?? DEFAULT_INDICATORS) {
    const c = await run.step(`indicator_candles:${idx}`, () =>
      client.get(`/api/v1/market-indicators/${encodeURIComponent(idx)}/candles`, { interval: '1d', count: 200 }))
    if (c !== undefined) run.put('indicator_candles_1d', idx, c)
  }

  for (const country of ['KR', 'US']) {
    const cal = await run.step(`market_calendar:${country}`, () => client.get(`/api/v1/market-calendar/${country}`))
    if (cal !== undefined) run.put('market_calendar', `${country}:${today}`, cal)
  }

  const sectors = await run.step('sectors', () => client.get('/api/v1/sectors'))
  if (sectors !== undefined) {
    run.put('sectors', 'all', sectors)
    const list = pickList(sectors, 'sectors')
    const majors = list.filter((s) => Number(s?.depth) === 0 && s?.sectorId != null)
    for (const country of ['KR', 'US']) {
      for (const s of majors) {
        const id = encodeURIComponent(String(s.sectorId))
        const detail = await run.step(`sector:${country}:${s.sectorId}`, () =>
          client.get(`/api/v1/sectors/${id}`, { marketCountry: country }))
        if (detail === undefined) continue
        const stocks = await run.step(`sector_stocks:${country}:${s.sectorId}`, () =>
          client.get(`/api/v1/sectors/${id}/stocks`, { marketCountry: country }))
        const etfs = await run.step(`sector_etfs:${country}:${s.sectorId}`, () =>
          client.get(`/api/v1/sectors/${id}/etfs`, { marketCountry: country }))
        run.put('sector', `${country}:${s.sectorId}`, { detail, stocks: stocks ?? null, etfs: etfs ?? null })
      }
    }
  }
}

const TIER_FNS = {
  account: syncAccount,
  market: syncMarket,
  flow: syncFlow,
  ranking: syncRanking,
  daily: syncDaily,
}

/**
 * tier 하나를 실행하고 toss_sync_runs 에 기록한다.
 * @param {SyncContext} ctx
 * @param {string} tier
 * @param {{ publicIp?: string | null }} [meta]
 */
export async function runTier(ctx, tier, meta = {}) {
  const fn = TIER_FNS[tier]
  if (!fn) throw new Error(`알 수 없는 tier: ${tier}`)
  const run = new SyncRun(ctx)
  const startedAt = run.now().toISOString()
  const callsBefore = ctx.client.calls
  /** @type {unknown} */
  let fatal = null
  try {
    await fn(run)
  } catch (e) {
    fatal = e
  }
  let saved = 0
  try {
    saved = await run.flush()
  } catch (e) {
    fatal = fatal ?? e
  }
  const fatalMsg = fatal ? String(/** @type {any} */ (fatal)?.message ?? fatal) : null
  const row = {
    user_id: ctx.userId,
    tier,
    ok: !fatal && run.errors.length === 0,
    calls: ctx.client.calls - callsBefore,
    saved,
    errors: fatalMsg ? [...run.errors, { step: 'fatal', message: fatalMsg }] : run.errors,
    public_ip: meta.publicIp ?? null,
    started_at: startedAt,
    finished_at: run.now().toISOString(),
  }
  const { error } = await ctx.supabase.from('toss_sync_runs').insert(row)
  if (error) ctx.log?.(`  ✗ toss_sync_runs 기록 실패: ${error.message}`)
  return { ...row, fatal: fatalMsg, record: run.record }
}

/**
 * 지금(KST) 어떤 tier 를 몇 분 간격으로 돌릴지.
 * 평일 기준이며 주말에는 계좌만 1시간 간격, 나머지는 하루 1~2번.
 * @param {Date} now
 * @returns {Record<string, number | null>} tier → 간격(분), null 이면 지금 돌리지 않음
 */
export function tierIntervals(now) {
  const kst = new Date(now.getTime() + 9 * 3600_000)
  const dow = kst.getUTCDay()
  const m = kst.getUTCHours() * 60 + kst.getUTCMinutes()
  const weekday = dow >= 1 && dow <= 5
  const inRange = (/** @type {number} */ a, /** @type {number} */ b) => m >= a && m < b
  // 미국장(한국 시각 밤~새벽): 화~토 새벽까지 이어진다
  const usSession = (dow >= 1 && dow <= 5 && m >= 17 * 60) || (dow >= 2 && dow <= 6 && m < 7 * 60)

  if (!weekday) {
    return {
      account: 60,
      market: usSession ? 15 : null,
      flow: null,
      ranking: usSession ? 30 : null,
      daily: inRange(8 * 60, 8 * 60 + 30) ? 24 * 60 : null,
    }
  }
  const krDay = inRange(8 * 60, 20 * 60) // NXT 프리·정규·애프터 포함
  const krRegular = inRange(9 * 60, 15 * 60 + 40)
  return {
    account: krDay ? 5 : 30,
    market: krDay ? 5 : usSession ? 10 : 30,
    flow: krRegular ? 15 : inRange(15 * 60 + 40, 19 * 60) ? 60 : null,
    ranking: krRegular ? 15 : krDay || usSession ? 30 : null,
    // 장 시작 전·마감 후 하루 두 번
    daily: inRange(7 * 60 + 40, 8 * 60 + 30) || inRange(18 * 60 + 30, 19 * 60 + 30) ? 6 * 60 : null,
  }
}
