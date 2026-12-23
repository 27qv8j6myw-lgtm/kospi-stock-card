import { describe, expect, it } from 'vitest'
import { TossClient, rateGroupFor, pickList, isKrSymbol } from './tossClient.mjs'
import { runTier, tierIntervals, orderRow, orderWindows } from './tossSync.mjs'

/** 최소 Supabase 스텁: from().select().eq().in().like().limit() / upsert / insert */
function fakeSupabase(seed = {}, rpcResult = { applied: 0, linked: 0, realizedProfit: 0, trades: [], blocked: [] }) {
  const tables = {
    pro_holdings: [], pro_watchlist: [], toss_snapshots: [], toss_orders: [], toss_sync_runs: [],
    pro_groups: [{ id: 'g-main', user_id: 'u1', name: '메인계좌', sort_order: 0 }],
    ...seed,
  }
  const pk = { toss_snapshots: ['user_id', 'kind', 'key'], toss_orders: ['user_id', 'order_id'] }
  const rpcCalls = []
  return {
    tables,
    rpcCalls,
    rpc(fn, args) {
      rpcCalls.push({ fn, args })
      return Promise.resolve({ data: rpcResult, error: null })
    },
    from(name) {
      const rows = () => (tables[name] ??= [])
      const filters = []
      const q = {
        select() { return q },
        eq(c, v) { filters.push((r) => r[c] === v); return q },
        in(c, vs) { filters.push((r) => vs.includes(r[c])); return q },
        like(c, p) { filters.push((r) => String(r[c]).startsWith(p.replace(/%$/, ''))); return q },
        order() { return q },
        limit() { return q },
        then(res) { res({ data: rows().filter((r) => filters.every((f) => f(r))), error: null }) },
        upsert(list) {
          const keys = pk[name]
          for (const row of list) {
            const i = rows().findIndex((r) => keys.every((k) => r[k] === row[k]))
            if (i >= 0) rows()[i] = row
            else rows().push(row)
          }
          return Promise.resolve({ error: null })
        },
        insert(row) { rows().push(row); return Promise.resolve({ error: null }) },
      }
      return q
    },
  }
}

function jsonRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k] ?? null },
    json: async () => body,
  }
}

/** 토스 API 목 — 경로별 응답 */
function fakeToss(handlers, calls = []) {
  return async (url, init) => {
    const u = new URL(String(url))
    calls.push({ method: init?.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: init?.headers })
    if (u.pathname === '/oauth2/token') return jsonRes(200, { access_token: 'tok', expires_in: 3600 })
    const h = handlers[u.pathname]
    if (!h) return jsonRes(200, { result: [] })
    return typeof h === 'function' ? h(u, init) : jsonRes(200, { result: h })
  }
}

const noSleep = async () => {}

describe('rateGroupFor', () => {
  it('경로를 레이트리밋 그룹으로 나눈다', () => {
    expect(rateGroupFor('/api/v1/accounts')).toBe('ACCOUNT')
    expect(rateGroupFor('/api/v1/stocks/005930/short-selling')).toBe('STOCK_TRADING_TREND')
    expect(rateGroupFor('/api/v1/stocks/005930/warnings')).toBe('STOCK')
    expect(rateGroupFor('/api/v1/stocks/all')).toBe('STOCK_ALL')
    expect(rateGroupFor('/api/v1/candles')).toBe('MARKET_DATA_CHART')
    expect(rateGroupFor('/api/v1/market-indicators/KOSPI/candles')).toBe('MARKET_INDICATOR_CHART')
    expect(rateGroupFor('/api/v1/market-indicators/prices')).toBe('MARKET_INDICATOR_PRICE')
    expect(rateGroupFor('/api/v1/sectors/rankings')).toBe('SECTOR_RANKING')
    expect(rateGroupFor('/api/v1/conditional-orders')).toBe('CONDITIONAL_ORDER_HISTORY')
    expect(rateGroupFor('/api/v1/buying-power')).toBe('ORDER_INFO')
  })
})

describe('helpers', () => {
  it('pickList 와 isKrSymbol', () => {
    expect(pickList({ orders: [1] }, 'orders')).toEqual([1])
    expect(pickList({ other: [2], nextCursor: null }, 'orders')).toEqual([2])
    expect(pickList([3], 'x')).toEqual([3])
    expect(isKrSymbol('005930')).toBe(true)
    expect(isKrSymbol('0101N0')).toBe(true)
    expect(isKrSymbol('AAPL')).toBe(false)
    expect(isKrSymbol('GOOGLE')).toBe(false)
  })
})

describe('TossClient', () => {
  it('GET 만 보내고 계좌 헤더를 붙이며 result 를 꺼낸다', async () => {
    const calls = []
    const client = new TossClient({
      clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep,
      fetchImpl: fakeToss({ '/api/v1/holdings': { items: [] } }, calls),
    })
    const r = await client.get('/api/v1/holdings', {}, { accountSeq: 7 })
    expect(r).toEqual({ items: [] })
    const call = calls.find((c) => c.path === '/api/v1/holdings')
    expect(call.method).toBe('GET')
    expect(call.headers['X-Tossinvest-Account']).toBe('7')
    expect(call.headers.Authorization).toBe('Bearer tok')
  })

  it('/api/v1 밖의 경로는 거부한다', async () => {
    const client = new TossClient({ clientId: 'id', clientSecret: 'sec', fetchImpl: fakeToss({}) })
    await expect(client.get('/oauth2/token')).rejects.toThrow('허용되지 않은 경로')
  })

  it('만료 토큰이면 한 번 재발급 후 재시도, 429 는 Retry-After 만큼 쉬고 재시도', async () => {
    let n = 0
    const slept = []
    const client = new TossClient({
      clientId: 'id', clientSecret: 'sec', sleepImpl: async (ms) => { slept.push(ms) },
      fetchImpl: fakeToss({
        '/api/v1/prices': () => {
          n += 1
          if (n === 1) return jsonRes(401, { error: { code: 'expired-token' } })
          if (n === 2) return jsonRes(429, { error: { code: 'too-many-requests' } }, { 'Retry-After': '2' })
          return jsonRes(200, { result: [{ symbol: '005930' }] })
        },
      }),
    })
    const r = await client.get('/api/v1/prices', { symbols: '005930' })
    expect(r).toEqual([{ symbol: '005930' }])
    expect(slept).toContain(2000)
  })

  it('허용 IP 오류는 안내 문구와 함께 실패한다', async () => {
    const client = new TossClient({
      clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep,
      fetchImpl: fakeToss({ '/api/v1/accounts': () => jsonRes(403, { error: { code: 'ip-not-allowed', message: 'no' } }) }),
    })
    await expect(client.get('/api/v1/accounts')).rejects.toMatchObject({ code: 'ip-not-allowed' })
  })

  it('커서 페이지를 끝까지 모은다', async () => {
    const client = new TossClient({
      clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep,
      fetchImpl: fakeToss({
        '/api/v1/orders': (u) => jsonRes(200, {
          result: u.searchParams.get('cursor') === 'c2'
            ? { orders: [{ orderId: 'b' }], nextCursor: null, hasNext: false }
            : { orders: [{ orderId: 'a' }], nextCursor: 'c2', hasNext: true },
        }),
      }),
    })
    const all = await client.getAllPages('/api/v1/orders', { status: 'CLOSED' }, { accountSeq: 1, listKey: 'orders' })
    expect(all.map((o) => o.orderId)).toEqual(['a', 'b'])
  })
})

describe('runTier', () => {
  const userId = 'u1'
  const order = {
    orderId: 'o1', symbol: '005930', side: 'BUY', status: 'FILLED', orderedAt: '2026-12-18T09:01:00+09:00',
    execution: { filledQuantity: 3, averageFilledPrice: 100000, filledAt: '2026-12-18T09:01:05+09:00' },
  }
  const handlers = {
    '/api/v1/accounts': [{ accountSeq: 11, accountType: 'BROKERAGE' }],
    '/api/v1/holdings': { items: [{ symbol: '005930', quantity: 3, averagePurchasePrice: 100000 }, { symbol: 'AAPL', quantity: 1 }] },
    '/api/v1/orders': (u) => jsonRes(200, {
      result: u.searchParams.get('status') === 'OPEN' ? { orders: [] } : { orders: [order], nextCursor: null, hasNext: false },
    }),
    '/api/v1/prices': (u) => jsonRes(200, { result: u.searchParams.get('symbols').split(',').map((s) => ({ symbol: s, lastPrice: 1 })) }),
  }

  it('account tier 가 계좌·보유·주문을 저장하고 실행 기록을 남긴다', async () => {
    const supabase = fakeSupabase()
    const calls = []
    const client = new TossClient({ clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep, fetchImpl: fakeToss(handlers, calls) })
    const r = await runTier({ client, supabase, userId }, 'account', { publicIp: '1.2.3.4' })
    expect(r.ok).toBe(true)
    const kinds = new Set(supabase.tables.toss_snapshots.map((s) => s.kind))
    for (const k of ['accounts', 'holdings', 'buying_power', 'commissions', 'sellable_quantity', 'orders_open', 'conditional_orders']) {
      expect(kinds.has(k)).toBe(true)
    }
    expect(supabase.tables.toss_orders).toHaveLength(1)
    expect(supabase.tables.toss_orders[0]).toMatchObject({ order_id: 'o1', side: 'BUY', filled_quantity: 3 })
    expect(supabase.tables.toss_sync_runs[0]).toMatchObject({ tier: 'account', ok: true, public_ip: '1.2.3.4' })
    // 체결 저장 뒤 Signal15 자동 기록을 메인계좌로 부른다
    expect(supabase.rpcCalls).toHaveLength(1)
    expect(supabase.rpcCalls[0]).toMatchObject({ fn: 'toss_apply_fills_to_signal15', args: { p_user: userId, p_group: 'g-main' } })
    // 주문 생성·정정·취소 경로는 절대 부르지 않는다
    expect(calls.every((c) => c.method === 'GET' || c.path === '/oauth2/token')).toBe(true)
  })

  it('자동 기록 결과를 돌려주고, 보유보다 많은 매도는 오류로 남긴다', async () => {
    const rec = {
      applied: 1, linked: 0, realizedProfit: 0,
      trades: [{ code: '005930', name: '삼성전자', side: 'buy', quantity: 3, price: 100000, realizedProfit: null }],
      blocked: [{ orderId: 'x', code: '000660', name: 'SK하이닉스', quantity: 2, signal15Quantity: 0 }],
    }
    const supabase = fakeSupabase({}, rec)
    const client = new TossClient({ clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep, fetchImpl: fakeToss(handlers) })
    const r = await runTier({ client, supabase, userId }, 'account')
    expect(r.record).toEqual(rec)
    expect(r.ok).toBe(false)
    expect(r.errors.find((e) => e.code === 'signal15-blocked')?.message).toMatch(/SK하이닉스 매도 2주/)
    expect(supabase.tables.toss_snapshots.some((x) => x.kind === 'signal15_record')).toBe(true)
  })

  it('autoRecord=false 면 기록하지 않고, 그룹을 못 정하면 오류만 남긴다', async () => {
    const off = fakeSupabase()
    const client = new TossClient({ clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep, fetchImpl: fakeToss(handlers) })
    const r1 = await runTier({ client, supabase: off, userId, autoRecord: false }, 'account')
    expect(off.rpcCalls).toHaveLength(0)
    expect(r1.ok).toBe(true)

    const ambiguous = fakeSupabase({ pro_groups: [
      { id: 'a', user_id: userId, name: '계좌A', sort_order: 0 },
      { id: 'b', user_id: userId, name: '계좌B', sort_order: 1 },
    ] })
    const r2 = await runTier({ client, supabase: ambiguous, userId }, 'account')
    expect(ambiguous.rpcCalls).toHaveLength(0)
    expect(r2.errors.find((e) => e.step === 'signal15_record')?.message).toMatch(/TOSS_SIGNAL15_GROUP_ID/)

    const pinned = fakeSupabase({ pro_groups: [] })
    await runTier({ client, supabase: pinned, userId, recordGroupId: 'g-env' }, 'account')
    expect(pinned.rpcCalls[0].args.p_group).toBe('g-env')
  })

  it('market tier 는 Signal15·토스 보유 종목 시세를 저장한다', async () => {
    const supabase = fakeSupabase({
      pro_holdings: [{ user_id: userId, code: '000660' }],
      pro_watchlist: [{ user_id: userId, code: '035420' }],
      toss_snapshots: [{ user_id: userId, kind: 'holdings', key: '11', data: { items: [{ symbol: '005930' }] } }],
    })
    const client = new TossClient({ clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep, fetchImpl: fakeToss(handlers) })
    await runTier({ client, supabase, userId }, 'market')
    const priceKeys = supabase.tables.toss_snapshots.filter((s) => s.kind === 'price').map((s) => s.key).sort()
    expect(priceKeys).toEqual(['000660', '005930', '035420'])
    // 호가·체결은 보유 종목만
    const obKeys = supabase.tables.toss_snapshots.filter((s) => s.kind === 'orderbook').map((s) => s.key).sort()
    expect(obKeys).toEqual(['000660', '005930'])
  })

  it('IP 차단이면 tier 를 즉시 중단하고 fatal 로 기록한다', async () => {
    const supabase = fakeSupabase()
    const client = new TossClient({
      clientId: 'id', clientSecret: 'sec', sleepImpl: noSleep,
      fetchImpl: fakeToss({ '/api/v1/accounts': () => jsonRes(403, { error: { code: 'ip-not-allowed' } }) }),
    })
    const r = await runTier({ client, supabase, userId }, 'account')
    expect(r.ok).toBe(false)
    expect(r.fatal).toMatch(/허용 IP/)
  })
})

describe('tierIntervals', () => {
  const kst = (s) => new Date(`${s}+09:00`)
  it('평일 장중에는 계좌·시세 5분, 수급 15분', () => {
    const t = tierIntervals(kst('2026-12-21T10:00:00'))
    expect(t).toMatchObject({ account: 5, market: 5, flow: 15, ranking: 15, daily: null })
  })
  it('평일 새벽(미국장)에는 시세 10분, 수급 없음', () => {
    const t = tierIntervals(kst('2026-12-22T01:00:00'))
    expect(t.market).toBe(10)
    expect(t.flow).toBeNull()
  })
  it('일요일에는 계좌 1시간', () => {
    expect(tierIntervals(kst('2026-12-20T14:00:00')).account).toBe(60)
  })
  it('장 마감 후 daily', () => {
    expect(tierIntervals(kst('2026-12-21T18:40:00')).daily).toBe(360)
  })
})

describe('orderRow', () => {
  it('status 가 객체여도 문자열로 꺼낸다', () => {
    const r = orderRow('u', 1, { orderId: 'x', status: { code: 'FILLED' }, side: 'sell' }, 't')
    expect(r).toMatchObject({ status: 'FILLED', side: 'SELL', account_seq: '1' })
  })
})

describe('orderWindows', () => {
  it('365일을 30일 이하 창으로 빈틈없이 나눈다 (최신 창부터)', () => {
    const now = new Date('2026-12-21T14:00:00+09:00')
    const w = orderWindows(now, 365)
    expect(w[0]).toEqual(['2026-11-22', '2026-12-21'])
    expect(w.length).toBe(13)
    for (let i = 0; i < w.length; i += 1) {
      const [from, to] = w[i]
      const span = (new Date(to) - new Date(from)) / 86400_000 + 1
      expect(span).toBeLessThanOrEqual(30)
      if (i > 0) expect((new Date(w[i - 1][0]) - new Date(to)) / 86400_000).toBe(1)
    }
    expect(w.at(-1)[0]).toBe('2025-12-21')
  })
  it('7일은 창 하나', () => {
    expect(orderWindows(new Date('2026-12-21T14:00:00+09:00'), 7)).toEqual([['2026-12-14', '2026-12-21']])
  })
})
