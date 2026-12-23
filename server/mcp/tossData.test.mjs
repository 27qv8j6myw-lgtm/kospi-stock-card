import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = { tables: {} }

vi.mock('../lib/supabaseService.mjs', () => ({
  getSupabaseService: () => ({
    from(name) {
      const filters = []
      const q = {
        select() { return q },
        eq(c, v) { filters.push((r) => r[c] === v); return q },
        in(c, vs) { filters.push((r) => vs.includes(r[c])); return q },
        like(c, p) { filters.push((r) => String(r[c]).startsWith(p.replace(/%$/, ''))); return q },
        gt(c, v) { filters.push((r) => Number(r[c]) > v); return q },
        gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return q },
        lte(c, v) { filters.push((r) => String(r[c]) <= String(v)); return q },
        order() { return q },
        limit() { return q },
        then(res) { res({ data: (state.tables[name] ?? []).filter((r) => filters.every((f) => f(r))), error: null }) },
      }
      return q
    },
  }),
}))

const { getTossReconcile, getTossStock, getTossAccount, getTossSyncStatus, ageMinutes, maskAccounts, kstDate } = await import('./tossData.mjs')

const userId = 'u1'
const recent = new Date(Date.now() - 2 * 60_000).toISOString()

beforeEach(() => {
  state.tables = {
    toss_snapshots: [
      { user_id: userId, kind: 'accounts', key: 'all', data: [{ accountSeq: 11 }], fetched_at: recent },
      {
        user_id: userId, kind: 'holdings', key: '11', fetched_at: recent,
        data: { items: [
          { symbol: '005930', name: '삼성전자', quantity: 10, averagePurchasePrice: 100000 },
          { symbol: '000660', name: 'SK하이닉스', quantity: 2, averagePurchasePrice: 500000 },
        ] },
      },
      { user_id: userId, kind: 'short_selling', key: '005930', fetched_at: recent, data: { items: Array.from({ length: 50 }, (_, i) => ({ i })), nextUntil: null } },
      { user_id: userId, kind: 'price', key: '005930', fetched_at: new Date(Date.now() - 60 * 60_000).toISOString(), data: { lastPrice: 1 } },
    ],
    pro_holdings: [
      { user_id: userId, code: '005930', name: '삼성전자', quantity: 6, avg_price: 100000 },
      { user_id: userId, code: '005930', name: '삼성전자', quantity: 4, avg_price: 100000 },
      { user_id: userId, code: '000660', name: 'SK하이닉스', quantity: 1, avg_price: 500000 },
    ],
    toss_orders: [
      { user_id: userId, order_id: 'a', symbol: '005930', side: 'BUY', status: 'FILLED', ordered_at: '2026-12-18T09:00:00+09:00', filled_at: '2026-12-18T09:00:01+09:00', filled_quantity: 4, average_filled_price: 100000 },
      // NXT 프리마켓 체결: DB 가 UTC 로 돌려줘도 KST 날짜(12-18)로 맞춰야 한다
      { user_id: userId, order_id: 'c', symbol: '005930', side: 'BUY', status: 'FILLED', ordered_at: '2026-12-17T23:29:00+00:00', filled_at: '2026-12-17T23:30:00+00:00', filled_quantity: 2, average_filled_price: 100000 },
      { user_id: userId, order_id: 'us', symbol: 'AAPL', side: 'BUY', status: 'FILLED', ordered_at: '2026-12-18T23:00:00+09:00', filled_at: '2026-12-18T23:00:01+09:00', filled_quantity: 0.5, average_filled_price: 270 },
      { user_id: userId, order_id: 'b', symbol: '000660', side: 'BUY', status: 'FILLED', ordered_at: '2026-12-19T09:00:00+09:00', filled_at: '2026-12-19T09:00:01+09:00', filled_quantity: 1, average_filled_price: 500000 },
    ],
    pro_trades: [
      { user_id: userId, code: '005930', side: 'buy', quantity: 4, price: 100000, traded_at: '2026-12-18' },
      { user_id: userId, code: '005930', side: 'buy', quantity: 2, price: 100000, traded_at: '2026-12-18' },
    ],
    toss_sync_runs: [
      { user_id: userId, tier: 'account', ok: true, calls: 5, saved: 9, errors: [], public_ip: '1.1.1.1', started_at: recent, finished_at: recent },
    ],
  }
})

describe('getTossReconcile', () => {
  it('보유 수량 차이와 Signal15 에 없는 체결을 찾는다', async () => {
    const r = await getTossReconcile(userId, { since: '2026-12-01' })
    const sam = r.holdings.find((h) => h.symbol === '005930')
    const hy = r.holdings.find((h) => h.symbol === '000660')
    expect(sam).toMatchObject({ tossQty: 10, signal15Qty: 10, match: true })
    expect(hy).toMatchObject({ tossQty: 2, signal15Qty: 1, qtyDiff: 1, match: false })
    expect(r.holdingsMismatch).toBe(1)
    expect(r.fillsMissingInSignal15.map((m) => m.orderId)).toEqual(['b'])
    expect(r.nonKrFillsSkipped).toBe(1)
  })
})

describe('kstDate', () => {
  it('UTC 타임스탬프를 KST 날짜로 바꾼다', () => {
    expect(kstDate('2026-12-17T23:30:00+00:00')).toBe('2026-12-18')
    expect(kstDate('2026-12-18T06:00:00+00:00')).toBe('2026-12-18')
    expect(kstDate('2026-12-18T09:00:01+09:00')).toBe('2026-12-18')
  })
})

describe('getTossStock', () => {
  it('시계열을 rows 만큼 자르고 오래된 값에 stale 을 붙인다', async () => {
    const r = await getTossStock(userId, { code: '005930', sections: ['short_selling', 'price'], rows: 5 })
    expect(r.short_selling.data.items).toHaveLength(5)
    expect(r.price.stale).toBe(true)
  })
  it('동기화되지 않은 종목은 synced=false', async () => {
    const r = await getTossStock(userId, { code: '035420' })
    expect(r.synced).toBe(false)
  })
})

describe('getTossAccount / getTossSyncStatus', () => {
  it('계좌·보유를 계좌번호(accountSeq)별로 돌려준다', async () => {
    const r = await getTossAccount(userId)
    expect(r.synced).toBe(true)
    expect(r.holdings['11'].data.items).toHaveLength(2)
  })
  it('동기화 상태', async () => {
    const r = await getTossSyncStatus(userId)
    expect(r.running).toBe(true)
    expect(r.tiers.account.lastOk).toBe(true)
    expect(r.publicIp).toBe('1.1.1.1')
  })
  it('ageMinutes', () => {
    expect(ageMinutes(null)).toBeNull()
    expect(ageMinutes(new Date(Date.now() - 5 * 60_000).toISOString())).toBe(5)
  })
})

describe('maskAccounts', () => {
  it('계좌번호는 끝 4자리만 남긴다', () => {
    const r = maskAccounts({ data: [{ accountNo: '12345678901', accountSeq: 1 }] })
    expect(r.data[0]).toEqual({ accountNo: '****8901', accountSeq: 1 })
  })
})
