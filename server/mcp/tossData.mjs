/**
 * MCP 토스증권 도구 — Mac 동기화(scripts/toss-sync.mjs)가 Supabase 에 쌓은 값을 읽는다.
 *
 * Vercel 은 토스 허용 IP 가 아니어서 토스를 직접 부르지 않는다. 그래서 모든 응답에
 * fetchedAt(토스에서 받아 온 시각)과 ageMinutes 를 붙여, 오래된 값을 실시간으로 오해하지 않게 한다.
 * 조회 전용이며 주문 도구는 없다.
 */
import { normalizeKisIscd } from '../lib/stockCode.mjs'
import { getSupabaseService } from '../lib/supabaseService.mjs'

/** 이보다 오래된 계좌·시세 값에는 stale 경고를 붙인다(분) */
const STALE_MINUTES = 20

function requireSupabase() {
  const supabase = getSupabaseService()
  if (!supabase) throw new Error('Supabase 서비스 키가 설정되지 않았습니다')
  return supabase
}

/** @param {string | null | undefined} iso @param {Date} [now] */
export function ageMinutes(iso, now = new Date()) {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return null
  return Math.max(0, Math.round((now.getTime() - t) / 60_000))
}

/** @param {any} row */
function withAge(row) {
  if (!row) return null
  const age = ageMinutes(row.fetched_at)
  return { data: row.data, fetchedAt: row.fetched_at, ageMinutes: age, ...(age != null && age > STALE_MINUTES ? { stale: true } : {}) }
}

/** @param {string} raw */
function symbolOf(raw) {
  const s = String(raw ?? '').trim().toUpperCase()
  return /^\d{6}$/.test(s) ? normalizeKisIscd(s) : s
}

/**
 * @param {string} userId
 * @param {string} kind
 * @param {{ key?: string, keyPrefix?: string }} [opts]
 */
async function snapshots(userId, kind, opts = {}) {
  const supabase = requireSupabase()
  let q = supabase.from('toss_snapshots').select('kind, key, data, fetched_at').eq('user_id', userId).eq('kind', kind)
  if (opts.key != null) q = q.eq('key', opts.key)
  if (opts.keyPrefix != null) q = q.like('key', `${opts.keyPrefix}%`)
  const { data, error } = await q.limit(500)
  if (error) throw new Error(error.message)
  return data ?? []
}

/**
 * 여러 kind 를 key 하나로 한 번에 읽기
 * @param {string} userId
 * @param {string[]} kinds
 * @param {string} key
 */
async function snapshotsByKey(userId, kinds, key) {
  const supabase = requireSupabase()
  const { data, error } = await supabase
    .from('toss_snapshots')
    .select('kind, key, data, fetched_at')
    .eq('user_id', userId)
    .eq('key', key)
    .in('kind', kinds)
  if (error) throw new Error(error.message)
  /** @type {Record<string, any>} */
  const out = {}
  for (const r of data ?? []) out[r.kind] = r
  return out
}

const NOT_SYNCED = '아직 토스 동기화 값이 없습니다. 허용 IP Mac 에서 scripts/toss-sync.mjs 가 돌고 있는지 get_toss_sync_status 로 확인하세요.'

/** @param {any} v */
function firstArray(v) {
  if (Array.isArray(v)) return v
  for (const x of Object.values(v ?? {})) if (Array.isArray(x)) return x
  return []
}

/** 계좌번호는 끝 4자리만 남긴다 (대화에 그대로 나가지 않도록) */
export function maskAccounts(v) {
  if (!v || !Array.isArray(v.data)) return v
  return {
    ...v,
    data: v.data.map((a) => ({ ...a, ...(a?.accountNo ? { accountNo: `****${String(a.accountNo).slice(-4)}` } : {}) })),
  }
}

/** @param {string} userId */
export async function getTossAccount(userId) {
  const [accounts, holdings, bp, commissions, sellable, openOrders, cond] = await Promise.all([
    snapshots(userId, 'accounts', { key: 'all' }),
    snapshots(userId, 'holdings'),
    snapshots(userId, 'buying_power'),
    snapshots(userId, 'commissions'),
    snapshots(userId, 'sellable_quantity'),
    snapshots(userId, 'orders_open'),
    snapshots(userId, 'conditional_orders'),
  ])
  if (!accounts.length && !holdings.length) return { synced: false, note: NOT_SYNCED }

  const bySeq = (/** @type {any[]} */ rows) => {
    /** @type {Record<string, any>} */
    const m = {}
    for (const r of rows) m[r.key] = withAge(r)
    return m
  }
  const sellableBySeq = {}
  for (const r of sellable) {
    const [seq, symbol] = String(r.key).split(':')
    ;(sellableBySeq[seq] ??= {})[symbol] = r.data
  }
  return {
    synced: true,
    source: '토스증권 Open API (Mac 동기화 → Supabase)',
    accounts: maskAccounts(withAge(accounts[0])),
    holdings: bySeq(holdings),
    buyingPower: bySeq(bp),
    commissions: bySeq(commissions),
    sellableQuantity: sellableBySeq,
    openOrders: bySeq(openOrders),
    conditionalOrders: bySeq(cond),
  }
}

/**
 * @param {string} userId
 * @param {{ status?: 'open' | 'closed' | 'filled' | 'all', code?: string, from?: string, to?: string, limit?: number }} [opts]
 */
export async function getTossOrders(userId, opts = {}) {
  const supabase = requireSupabase()
  const limit = Math.min(300, Math.max(1, Number(opts.limit) || 50))
  let q = supabase
    .from('toss_orders')
    .select('order_id, account_seq, symbol, side, status, ordered_at, filled_at, filled_quantity, average_filled_price, data, fetched_at')
    .eq('user_id', userId)
    .order('ordered_at', { ascending: false })
    .limit(limit)
  if (opts.code) q = q.eq('symbol', symbolOf(opts.code))
  if (opts.from) q = q.gte('ordered_at', `${opts.from}T00:00:00+09:00`)
  if (opts.to) q = q.lte('ordered_at', `${opts.to}T23:59:59+09:00`)
  const status = opts.status ?? 'all'
  if (status === 'open') q = q.in('status', ['PENDING', 'PARTIAL_FILLED', 'PENDING_CANCEL', 'PENDING_REPLACE'])
  if (status === 'closed') q = q.in('status', ['FILLED', 'CANCELED', 'REJECTED', 'REPLACED', 'CANCEL_REJECTED', 'REPLACE_REJECTED', 'PARTIAL_FILLED'])
  if (status === 'filled') q = q.gt('filled_quantity', 0)
  const { data, error } = await q
  if (error) throw new Error(error.message)
  const rows = data ?? []
  const latest = rows.reduce((m, r) => (r.fetched_at > m ? r.fetched_at : m), '')
  return {
    count: rows.length,
    lastFetchedAt: latest || null,
    note: '시간외 종가·장전 종가 주문은 토스 Open API 목록에 나오지 않습니다.',
    orders: rows.map((r) => ({
      orderId: r.order_id,
      symbol: r.symbol,
      side: r.side,
      status: r.status,
      orderedAt: r.ordered_at,
      filledAt: r.filled_at,
      filledQuantity: r.filled_quantity,
      averageFilledPrice: r.average_filled_price,
      orderType: r.data?.orderType ?? null,
      timeInForce: r.data?.timeInForce ?? null,
      price: r.data?.price ?? null,
      quantity: r.data?.quantity ?? null,
      currency: r.data?.currency ?? null,
      commission: r.data?.execution?.commission ?? null,
      tax: r.data?.execution?.tax ?? null,
    })),
  }
}

const STOCK_SECTIONS = {
  price: 'price',
  orderbook: 'orderbook',
  trades: 'trades',
  price_limits: 'price_limits',
  info: 'stock_info',
  warnings: 'warnings',
  candles: 'candles_1d',
  investor_trading: 'investor_trading',
  program_trades: 'program_trades',
  short_selling: 'short_selling',
  credit_trades: 'credit_trades',
  securities_lending: 'securities_lending',
}

/**
 * @param {string} userId
 * @param {{ code: string, sections?: string[], rows?: number }} opts
 */
export async function getTossStock(userId, opts) {
  const symbol = symbolOf(opts.code)
  const wanted = opts.sections?.length ? opts.sections : Object.keys(STOCK_SECTIONS)
  const kinds = wanted.map((s) => STOCK_SECTIONS[s]).filter(Boolean)
  const rowsLimit = Math.min(100, Math.max(1, Number(opts.rows) || 20))
  const found = await snapshotsByKey(userId, kinds, symbol)
  if (!Object.keys(found).length) {
    return { symbol, synced: false, note: `${symbol} 은 토스 동기화 대상(보유·관심종목)이 아니거나 아직 동기화되지 않았습니다. ${NOT_SYNCED}` }
  }
  /** @type {Record<string, any>} */
  const out = { symbol, synced: true }
  for (const section of wanted) {
    const row = found[STOCK_SECTIONS[section]]
    if (!row) { out[section] = null; continue }
    const v = withAge(row)
    // 시계열은 최근 N개만 (응답 크기 제한)
    if (['candles', 'investor_trading', 'program_trades', 'short_selling', 'credit_trades', 'securities_lending', 'trades'].includes(section)) {
      const data = row.data
      if (Array.isArray(data)) v.data = data.slice(0, rowsLimit)
      else if (data && typeof data === 'object') {
        v.data = Object.fromEntries(Object.entries(data).map(([k, x]) => [k, Array.isArray(x) ? x.slice(0, rowsLimit) : x]))
      }
    }
    out[section] = v
  }
  return out
}

/**
 * @param {string} userId
 * @param {{ index_interval?: '1d' | '1w' | '1mo', rows?: number }} [opts]
 */
export async function getTossMarket(userId, opts = {}) {
  const interval = opts.index_interval ?? '1d'
  const rowsLimit = Math.min(100, Math.max(1, Number(opts.rows) || 10))
  const [fx, ind, cal, idxFlow, rank] = await Promise.all([
    snapshots(userId, 'exchange_rate'),
    snapshots(userId, 'indicator_price'),
    snapshots(userId, 'market_calendar'),
    snapshots(userId, 'index_investor_trading'),
    snapshots(userId, 'investor_trading_ranking', { key: 'KR' }),
  ])
  if (!fx.length && !ind.length) return { synced: false, note: NOT_SYNCED }
  const latestCal = (/** @type {string} */ c) => cal.filter((r) => r.key.startsWith(`${c}:`)).sort((a, b) => (a.key < b.key ? 1 : -1))[0]
  /** @param {any} data */
  const trim = (data) => (Array.isArray(data) ? data.slice(0, rowsLimit)
    : data && typeof data === 'object'
      ? Object.fromEntries(Object.entries(data).map(([k, x]) => [k, Array.isArray(x) ? x.slice(0, rowsLimit) : x]))
      : data)
  return {
    synced: true,
    exchangeRate: withAge(fx[0]),
    indicators: Object.fromEntries(ind.map((r) => [r.key, withAge(r)])),
    marketCalendar: { KR: withAge(latestCal('KR')), US: withAge(latestCal('US')) },
    indexInvestorTrading: Object.fromEntries(
      idxFlow.filter((r) => r.key.endsWith(`:${interval}`)).map((r) => {
        const v = withAge(r)
        v.data = trim(r.data)
        return [r.key, v]
      }),
    ),
    investorTradingRanking: rank[0] ? { ...withAge(rank[0]), data: trim(rank[0].data) } : null,
  }
}

/**
 * @param {string} userId
 * @param {{ scope?: 'stock' | 'sector', type: string, country?: 'KR' | 'US', duration: string, limit?: number }} opts
 */
export async function getTossRanking(userId, opts) {
  const country = opts.country ?? 'KR'
  const kind = opts.scope === 'sector' ? 'sector_ranking' : 'ranking'
  const key = `${opts.type}:${country}:${opts.duration}`
  const rows = await snapshots(userId, kind, { key })
  if (!rows.length) {
    const available = (await snapshots(userId, kind)).map((r) => r.key)
    return { synced: false, key, available, note: available.length ? '이 조합은 동기화하지 않습니다. available 중에서 고르세요.' : NOT_SYNCED }
  }
  const v = withAge(rows[0])
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 30))
  const list = firstArray(rows[0].data).slice(0, limit)
  return { synced: true, key, fetchedAt: v.fetchedAt, ageMinutes: v.ageMinutes, rankedAt: rows[0].data?.rankedAt ?? null, rankings: list }
}

/**
 * @param {string} userId
 * @param {{ sector_id?: string, country?: 'KR' | 'US', stocks_limit?: number }} [opts]
 */
export async function getTossSectors(userId, opts = {}) {
  const country = opts.country ?? 'KR'
  if (!opts.sector_id) {
    const rows = await snapshots(userId, 'sectors', { key: 'all' })
    if (!rows.length) return { synced: false, note: NOT_SYNCED }
    const v = withAge(rows[0])
    return { synced: true, fetchedAt: v.fetchedAt, note: '대분류(depth 0)만 상세·구성종목·ETF 를 동기화합니다. sector_id 로 상세를 보세요.', sectors: firstArray(rows[0].data) }
  }
  const rows = await snapshots(userId, 'sector', { key: `${country}:${opts.sector_id}` })
  if (!rows.length) return { synced: false, note: '이 섹터는 동기화 대상(대분류)이 아니거나 아직 동기화되지 않았습니다.' }
  const v = withAge(rows[0])
  const limit = Math.min(100, Math.max(1, Number(opts.stocks_limit) || 30))
  const d = rows[0].data ?? {}
  return {
    synced: true,
    fetchedAt: v.fetchedAt,
    ageMinutes: v.ageMinutes,
    detail: d.detail ?? null,
    stocks: firstArray(d.stocks).slice(0, limit),
    etfs: firstArray(d.etfs).slice(0, limit),
  }
}

/** @param {string} userId */
export async function getTossSyncStatus(userId) {
  const supabase = requireSupabase()
  const { data, error } = await supabase
    .from('toss_sync_runs')
    .select('tier, ok, calls, saved, errors, public_ip, started_at, finished_at')
    .eq('user_id', userId)
    .order('finished_at', { ascending: false })
    .limit(100)
  if (error) throw new Error(`${error.message} — scripts/supabase-toss-sync.sql 을 실행했는지 확인하세요`)
  const rows = data ?? []
  if (!rows.length) return { running: false, note: '동기화 기록이 없습니다. 허용 IP Mac 에서 `node scripts/toss-sync.mjs --check` 부터 실행하세요.' }
  /** @type {Record<string, any>} */
  const byTier = {}
  for (const r of rows) {
    const t = (byTier[r.tier] ??= { lastRunAt: r.finished_at, lastOk: r.ok, ageMinutes: ageMinutes(r.finished_at), lastSuccessAt: null, recentErrors: [] })
    if (r.ok && !t.lastSuccessAt) t.lastSuccessAt = r.finished_at
    if (!r.ok && t.recentErrors.length < 3) t.recentErrors.push({ at: r.finished_at, errors: (r.errors ?? []).slice(0, 5) })
  }
  const ips = [...new Set(rows.map((r) => r.public_ip).filter(Boolean))]
  const last = rows[0]
  return {
    running: (ageMinutes(last.finished_at) ?? 9999) < 90,
    lastRunAt: last.finished_at,
    publicIp: last.public_ip,
    ipChangedRecently: ips.length > 1 ? ips : false,
    tiers: byTier,
    note: '동기화는 Mac 이 켜져 있고 공인 IP 가 토스 허용 IP 와 같을 때만 돕니다.',
  }
}

/**
 * 타임스탬프를 KST 날짜(YYYY-MM-DD)로. DB 는 UTC(+00:00)로 돌려주므로 앞 10자를 자르면
 * KST 00:00~09:00 체결(NXT 프리마켓)이 하루 전 날짜가 된다.
 * @param {unknown} ts
 */
export function kstDate(ts) {
  const t = Date.parse(String(ts ?? ''))
  if (!Number.isFinite(t)) return String(ts ?? '').slice(0, 10)
  return new Date(t + 9 * 3600_000).toISOString().slice(0, 10)
}

/** @param {any} v */
const num = (v) => (v == null || v === '' ? null : Number(v))

/**
 * 토스 실계좌 ↔ Signal15 기록 대사.
 * - 보유: 종목별 수량·평단 차이
 * - 체결: 토스 체결 중 Signal15 매매 기록(pro_trades)에 없는 것 (종목·방향·날짜·수량 기준)
 * @param {string} userId
 * @param {{ since?: string }} [opts] YYYY-MM-DD, 기본 30일 전
 */
export async function getTossReconcile(userId, opts = {}) {
  const supabase = requireSupabase()
  const since = opts.since ?? new Date(Date.now() + 9 * 3600_000 - 30 * 86400_000).toISOString().slice(0, 10)
  const [tossHoldings, proHoldings, tossOrders, proTrades] = await Promise.all([
    snapshots(userId, 'holdings'),
    supabase.from('pro_holdings').select('code, name, quantity, avg_price').eq('user_id', userId),
    supabase
      .from('toss_orders')
      .select('order_id, symbol, side, status, filled_at, ordered_at, filled_quantity, average_filled_price')
      .eq('user_id', userId)
      .gt('filled_quantity', 0)
      .gte('ordered_at', `${since}T00:00:00+09:00`)
      .order('ordered_at', { ascending: true })
      .limit(1000),
    supabase.from('pro_trades').select('code, side, quantity, price, traded_at').eq('user_id', userId).gte('traded_at', since).limit(2000),
  ])
  for (const r of [proHoldings, tossOrders, proTrades]) if (r.error) throw new Error(r.error.message)
  if (!tossHoldings.length) return { synced: false, note: NOT_SYNCED }

  /** @type {Map<string, { name?: string, toss?: { qty: number, avg: number | null }, signal15?: { qty: number, avg: number | null } }>} */
  const map = new Map()
  for (const row of tossHoldings) {
    for (const it of row.data?.items ?? []) {
      const s = symbolOf(it.symbol)
      const e = map.get(s) ?? { name: it.name }
      const prev = e.toss ?? { qty: 0, avg: null }
      const qty = prev.qty + (num(it.quantity) ?? 0)
      e.toss = { qty, avg: num(it.averagePurchasePrice) ?? prev.avg }
      map.set(s, e)
    }
  }
  // Signal15 는 그룹별로 나뉘어 있어 종목별로 합친다 (평단은 수량 가중)
  for (const h of proHoldings.data ?? []) {
    const s = symbolOf(h.code)
    const e = map.get(s) ?? { name: h.name }
    const prev = e.signal15 ?? { qty: 0, avg: null, cost: 0 }
    const q = num(h.quantity) ?? 0
    const cost = (prev.cost ?? 0) + q * (num(h.avg_price) ?? 0)
    const qty = prev.qty + q
    e.signal15 = { qty, avg: qty > 0 ? Math.round((cost / qty) * 100) / 100 : null, cost }
    map.set(s, e)
  }
  const holdings = []
  for (const [symbol, e] of map) {
    const tq = e.toss?.qty ?? 0
    const sq = e.signal15?.qty ?? 0
    const ta = e.toss?.avg ?? null
    const sa = e.signal15?.avg ?? null
    const qtyDiff = Math.round((tq - sq) * 1e6) / 1e6
    const avgDiffPct = ta && sa ? Math.round(((sa - ta) / ta) * 10000) / 100 : null
    const match = qtyDiff === 0 && (avgDiffPct == null || Math.abs(avgDiffPct) < 0.5)
    holdings.push({ symbol, name: e.name ?? null, tossQty: tq, signal15Qty: sq, qtyDiff, tossAvg: ta, signal15Avg: sa, avgDiffPct, match })
  }
  holdings.sort((a, b) => Number(a.match) - Number(b.match))

  // 체결 ↔ 매매 기록: 같은 종목·방향·날짜·수량이 있으면 하나씩 지운다
  const pool = (proTrades.data ?? []).map((t) => ({
    key: `${symbolOf(t.code)}|${String(t.side).toUpperCase()}|${String(t.traded_at).slice(0, 10)}`,
    qty: num(t.quantity) ?? 0,
    used: false,
  }))
  const missing = []
  let nonKrFillsSkipped = 0
  for (const o of tossOrders.data ?? []) {
    // Signal15 매매 기록은 국내 6자리 종목코드만 받으므로 해외 체결은 누락으로 세지 않는다
    if (!/^[0-9A-Z]{6}$/.test(symbolOf(o.symbol))) { nonKrFillsSkipped += 1; continue }
    const date = kstDate(o.filled_at ?? o.ordered_at)
    const key = `${symbolOf(o.symbol)}|${String(o.side ?? '').toUpperCase()}|${date}`
    const qty = num(o.filled_quantity) ?? 0
    const hit = pool.find((p) => !p.used && p.key === key && Math.abs(p.qty - qty) < 1e-6)
      ?? pool.find((p) => !p.used && p.key === key)
    if (hit) { hit.used = true; continue }
    missing.push({ orderId: o.order_id, symbol: symbolOf(o.symbol), side: o.side, date, filledQuantity: qty, averageFilledPrice: num(o.average_filled_price), status: o.status })
  }
  const holdingsAt = tossHoldings.map((r) => r.fetched_at).sort().pop()
  return {
    synced: true,
    since,
    tossHoldingsFetchedAt: holdingsAt,
    tossHoldingsAgeMinutes: ageMinutes(holdingsAt),
    holdingsMismatch: holdings.filter((h) => !h.match).length,
    holdings,
    fillsMissingInSignal15: missing,
    nonKrFillsSkipped,
    note: '토스 체결 날짜는 filledAt(KST) 기준입니다. 해외 체결은 Signal15 매매 기록 대상이 아니라 nonKrFillsSkipped 로만 셉니다. 분할 체결을 Signal15 에 한 줄로 적었으면 수량이 달라 누락으로 보일 수 있습니다. 시간외 종가 주문은 토스 API 에 없어 대사에서 빠집니다.',
  }
}
