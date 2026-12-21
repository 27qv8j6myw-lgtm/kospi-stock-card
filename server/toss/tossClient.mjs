/**
 * 토스증권 Open API 조회 전용 클라이언트.
 *
 * - 주문 생성·정정·취소(POST/DELETE)는 의도적으로 만들지 않는다. GET 만 보낸다.
 * - 토스는 허용 IP 에서만 토큰·API 를 열어 주므로 이 클라이언트는 허용 IP 로 등록한 Mac 에서만 돈다
 *   (scripts/toss-sync.mjs). Vercel 함수는 토스를 직접 부르지 않고 Supabase 에 쌓인 값만 읽는다.
 * - 클라이언트당 유효 토큰은 1개뿐이고 새로 받으면 이전 토큰이 폐기되므로 파일에 캐시해 재사용한다.
 * - 레이트리밋은 "클라이언트 × API 그룹" 단위 초당 요청 수라 그룹별 간격을 지켜 호출한다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const TOSS_BASE_URL = 'https://openapi.tossinvest.com'

/** 그룹별 초당 허용 요청 수 (openapi-docs/overview.md) */
export const TOSS_RATE_LIMITS = {
  AUTH: 5,
  ACCOUNT: 1,
  ASSET: 5,
  STOCK: 5,
  STOCK_ALL: 1,
  STOCK_TRADING_TREND: 10,
  MARKET_INFO: 3,
  MARKET_DATA: 15,
  MARKET_DATA_CHART: 20,
  RANKING: 5,
  MARKET_INDICATOR_PRICE: 10,
  MARKET_INDICATOR: 10,
  MARKET_INDICATOR_CHART: 5,
  SECTOR: 5,
  SECTOR_RANKING: 5,
  ORDER_HISTORY: 5,
  ORDER_INFO: 6,
  CONDITIONAL_ORDER_HISTORY: 10,
}

/** 09:00~09:10 KST 피크 시간대에 한도가 줄어드는 그룹 */
const PEAK_RATE_LIMITS = { ORDER_INFO: 3 }

/** 한도의 몇 % 만 쓸지 — 다른 도구와 겹쳐도 429 가 덜 나도록 여유를 둔다 */
const RATE_SAFETY = 0.8

/**
 * 경로 → 레이트리밋 그룹.
 * @param {string} pathname
 */
export function rateGroupFor(pathname) {
  const p = pathname.replace(/\?.*$/, '')
  if (p.startsWith('/oauth2/')) return 'AUTH'
  if (p === '/api/v1/accounts') return 'ACCOUNT'
  if (p === '/api/v1/holdings') return 'ASSET'
  if (p === '/api/v1/stocks/all') return 'STOCK_ALL'
  if (/^\/api\/v1\/stocks\/[^/]+\/(investor-trading|program-trades|short-selling|credit-trades|securities-lending)$/.test(p)) {
    return 'STOCK_TRADING_TREND'
  }
  if (p.startsWith('/api/v1/stocks')) return 'STOCK'
  if (p === '/api/v1/candles') return 'MARKET_DATA_CHART'
  if (/^\/api\/v1\/(orderbook|prices|trades|price-limits)$/.test(p)) return 'MARKET_DATA'
  if (p === '/api/v1/exchange-rate' || p.startsWith('/api/v1/market-calendar')) return 'MARKET_INFO'
  if (p.startsWith('/api/v1/rankings')) return 'RANKING'
  if (p === '/api/v1/market-indicators/prices') return 'MARKET_INDICATOR_PRICE'
  if (/^\/api\/v1\/market-indicators\/[^/]+\/candles$/.test(p)) return 'MARKET_INDICATOR_CHART'
  if (p.startsWith('/api/v1/market-indicators')) return 'MARKET_INDICATOR'
  if (p === '/api/v1/sectors/rankings') return 'SECTOR_RANKING'
  if (p.startsWith('/api/v1/sectors')) return 'SECTOR'
  if (p.startsWith('/api/v1/conditional-orders')) return 'CONDITIONAL_ORDER_HISTORY'
  if (p.startsWith('/api/v1/orders')) return 'ORDER_HISTORY'
  if (/^\/api\/v1\/(buying-power|sellable-quantity|commissions)$/.test(p)) return 'ORDER_INFO'
  return 'STOCK'
}

/** @param {Date} now */
function isPeakWindow(now) {
  const kst = new Date(now.getTime() + 9 * 3600_000)
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes()
  return minutes >= 540 && minutes < 550
}

export class TossApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, requestId?: string, data?: unknown, path?: string }} [info]
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'TossApiError'
    this.status = info.status
    this.code = info.code
    this.requestId = info.requestId
    this.data = info.data
    this.path = info.path
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @typedef {{
 *   clientId: string,
 *   clientSecret: string,
 *   tokenFile?: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => Date,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   maxRetries?: number,
 * }} TossClientOptions
 */

export class TossClient {
  /** @param {TossClientOptions} opts */
  constructor(opts) {
    if (!opts.clientId || !opts.clientSecret) {
      throw new Error('TOSS_CLIENT_ID / TOSS_CLIENT_SECRET 가 필요합니다')
    }
    this.clientId = opts.clientId
    this.clientSecret = opts.clientSecret
    this.tokenFile = opts.tokenFile ?? null
    this.fetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = opts.now ?? (() => new Date())
    this.sleep = opts.sleepImpl ?? sleep
    this.maxRetries = opts.maxRetries ?? 3
    /** @type {{ accessToken: string, expiresAt: number | null } | null} */
    this.token = null
    /** @type {Map<string, number>} 그룹별 다음 호출 가능 시각(ms) */
    this.nextSlot = new Map()
    /** 호출 수 집계 (동기화 로그용) */
    this.calls = 0
  }

  /** @param {string} group */
  async throttle(group) {
    const base = TOSS_RATE_LIMITS[group] ?? 5
    const limit = isPeakWindow(this.now()) && PEAK_RATE_LIMITS[group] ? PEAK_RATE_LIMITS[group] : base
    const interval = Math.ceil(1000 / (limit * RATE_SAFETY))
    const nowMs = this.now().getTime()
    const slot = Math.max(nowMs, this.nextSlot.get(group) ?? 0)
    this.nextSlot.set(group, slot + interval)
    if (slot > nowMs) await this.sleep(slot - nowMs)
  }

  async loadCachedToken() {
    if (this.token || !this.tokenFile) return
    try {
      const raw = JSON.parse(await fs.readFile(this.tokenFile, 'utf8'))
      if (raw?.clientId === this.clientId && typeof raw.accessToken === 'string') {
        this.token = { accessToken: raw.accessToken, expiresAt: raw.expiresAt ?? null }
      }
    } catch {
      // 캐시 없음
    }
  }

  async saveToken() {
    if (!this.tokenFile || !this.token) return
    await fs.mkdir(path.dirname(this.tokenFile), { recursive: true })
    await fs.writeFile(
      this.tokenFile,
      JSON.stringify({ clientId: this.clientId, ...this.token }),
      { mode: 0o600 },
    )
  }

  /** 새 토큰 발급 — 이전 토큰은 토스 쪽에서 폐기된다 */
  async issueToken() {
    await this.throttle('AUTH')
    this.calls += 1
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
    })
    const res = await this.fetch(`${TOSS_BASE_URL}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.access_token) {
      const code = typeof json?.error === 'string' ? json.error : json?.error?.code
      const hint = code === 'access_denied'
        ? ' — 이 기기 공인 IP 가 토스 WTS 설정 > Open API > 허용 IP 관리에 등록돼 있는지 확인하세요'
        : ''
      throw new TossApiError(`토큰 발급 실패 (${res.status} ${typeof code === 'string' ? code : ''})${hint}`, {
        status: res.status,
        code: typeof code === 'string' ? code : undefined,
        path: '/oauth2/token',
      })
    }
    const expiresIn = Number(json.expires_in)
    this.token = {
      accessToken: json.access_token,
      // 만료 60초 전에 갱신. 응답에 만료가 없으면 expired-token 오류를 받을 때 갱신한다.
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0
        ? this.now().getTime() + (expiresIn - 60) * 1000
        : null,
    }
    await this.saveToken()
    return this.token.accessToken
  }

  async accessToken() {
    await this.loadCachedToken()
    if (this.token && (this.token.expiresAt == null || this.token.expiresAt > this.now().getTime())) {
      return this.token.accessToken
    }
    return this.issueToken()
  }

  /**
   * GET 호출. 응답의 `result` 를 돌려준다.
   * @param {string} pathname `/api/v1/...`
   * @param {Record<string, string | number | boolean | null | undefined>} [query]
   * @param {{ accountSeq?: string | number }} [opts]
   */
  async get(pathname, query = {}, opts = {}) {
    if (!pathname.startsWith('/api/v1/')) throw new Error(`허용되지 않은 경로: ${pathname}`)
    const url = new URL(TOSS_BASE_URL + pathname)
    for (const [k, v] of Object.entries(query)) {
      if (v == null || v === '') continue
      url.searchParams.set(k, String(v))
    }
    const group = rateGroupFor(pathname)

    let refreshed = false
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.accessToken()
      await this.throttle(group)
      this.calls += 1
      /** @type {Record<string, string>} */
      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
      if (opts.accountSeq != null) headers['X-Tossinvest-Account'] = String(opts.accountSeq)

      const res = await this.fetch(url, { method: 'GET', headers })
      const json = await res.json().catch(() => null)

      if (res.ok) return json && 'result' in json ? json.result : json

      const err = json?.error ?? {}
      const code = typeof err.code === 'string' ? err.code : undefined

      if (res.status === 401 && !refreshed && (code === 'expired-token' || code === 'token-revoked' || code === 'invalid-token')) {
        refreshed = true
        this.token = null
        await this.issueToken()
        continue
      }
      if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers?.get?.('Retry-After'))
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt)
        continue
      }
      const hint = code === 'ip-not-allowed' ? ' — 허용 IP 에 이 기기 공인 IP 가 없습니다' : ''
      throw new TossApiError(`${pathname} 실패 (${res.status} ${code ?? ''})${hint}${err.message ? `: ${err.message}` : ''}`, {
        status: res.status,
        code,
        requestId: err.requestId,
        data: err.data,
        path: pathname,
      })
    }
  }

  /**
   * 커서 페이지를 끝까지(최대 maxPages) 모은다.
   * @param {string} pathname
   * @param {Record<string, any>} query
   * @param {{ accountSeq?: string | number, listKey: string, maxPages?: number }} opts
   */
  async getAllPages(pathname, query, opts) {
    const items = []
    let cursor
    const maxPages = opts.maxPages ?? 20
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.get(pathname, { ...query, cursor }, { accountSeq: opts.accountSeq })
      const list = pickList(result, opts.listKey)
      items.push(...list)
      cursor = result?.nextCursor
      if (!cursor || result?.hasNext === false) break
    }
    return items
  }
}

/**
 * 페이지 응답에서 목록 배열을 꺼낸다. 필드 이름이 문서와 다르면 첫 배열 필드를 쓴다.
 * @param {any} result
 * @param {string} listKey
 * @returns {any[]}
 */
export function pickList(result, listKey) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.[listKey])) return result[listKey]
  for (const v of Object.values(result ?? {})) {
    if (Array.isArray(v)) return v
  }
  return []
}

/** 6자리 국내 종목코드인지 */
export function isKrSymbol(symbol) {
  return /^[0-9A-Z]{6}$/.test(String(symbol ?? '')) && /\d/.test(String(symbol))
}
