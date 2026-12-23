#!/usr/bin/env node
/**
 * 토스증권 → Supabase 동기화 (조회 전용). 토스 허용 IP 로 등록한 Mac 에서 실행한다.
 *
 *   node scripts/toss-sync.mjs --check               # 공인 IP·토큰·계좌 목록만 확인
 *   node scripts/toss-sync.mjs --tier=account        # tier 1회 (account,market,flow,ranking,daily 중 쉼표로 여러 개)
 *   node scripts/toss-sync.mjs --all                 # 모든 tier 1회
 *   node scripts/toss-sync.mjs --all --backfill-days=365   # 체결 내역 1년치 채우기
 *   node scripts/toss-sync.mjs --loop                # 시간대별 간격으로 계속 실행 (launchd 용)
 *
 * 필요한 .env (저장소 루트, git 에 올리지 않음)
 *   TOSS_CLIENT_ID, TOSS_CLIENT_SECRET
 *   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *   MCP_USER_ID (또는 TOSS_SYNC_USER_ID) — 저장할 Signal15 사용자
 *   TOSS_INDICATOR_SYMBOLS (선택, 기본 KOSPI,KOSDAQ)
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { getSupabaseService } from '../server/lib/supabaseService.mjs'
import { TossClient } from '../server/toss/tossClient.mjs'
import { SYNC_TIERS, runTier, tierIntervals } from '../server/toss/tossSync.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
dotenv.config({ path: path.join(ROOT, '.env'), override: false, quiet: true })
dotenv.config({ path: path.join(ROOT, '.env.local'), override: false, quiet: true })

const DATA_DIR = path.join(ROOT, '.data')
const TOKEN_FILE = path.join(DATA_DIR, 'toss-token.json')
const IP_FILE = path.join(DATA_DIR, 'toss-public-ip.txt')

/** @param {string} name */
function arg(name) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return null
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : 'true'
}

/** @param {string} msg */
function log(msg) {
  const t = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
  console.log(`[${t} KST] ${msg}`)
}

/**
 * macOS 알림센터 알림 (실패해도 무시)
 * @param {string} title
 * @param {string} message
 */
function notify(title, message) {
  if (process.platform !== 'darwin') return
  const esc = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  execFile('osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Basso"`], () => {})
}

/** 공인 IP — 토스 허용 IP 와 비교하려고 확인한다 */
async function publicIp() {
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) })
    const json = await res.json()
    return typeof json?.ip === 'string' ? json.ip : null
  } catch {
    return null
  }
}

/** IP 가 바뀌었으면 알림. 토스 허용 IP 를 새 IP 로 바꿔야 동기화가 다시 돈다. */
async function checkIpChange(ip) {
  if (!ip) return
  let prev = null
  try {
    prev = (await fs.readFile(IP_FILE, 'utf8')).trim()
  } catch {
    // 처음
  }
  if (prev && prev !== ip) {
    log(`⚠ 공인 IP 변경: ${prev} → ${ip}. 토스 WTS 설정 > Open API > 허용 IP 관리에서 새 IP 를 등록하세요.`)
    notify('Signal15 토스 동기화', `공인 IP가 ${prev} → ${ip} 로 바뀌었어요. 토스 허용 IP를 바꿔 주세요.`)
  }
  await fs.mkdir(DATA_DIR, { recursive: true })
  await fs.writeFile(IP_FILE, ip)
}

function buildContext() {
  const userId = (process.env.TOSS_SYNC_USER_ID || process.env.MCP_USER_ID || '').trim()
  if (!userId) throw new Error('MCP_USER_ID (또는 TOSS_SYNC_USER_ID) 가 필요합니다')
  const supabase = getSupabaseService()
  if (!supabase) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 가 필요합니다')
  const client = new TossClient({
    clientId: (process.env.TOSS_CLIENT_ID || '').trim(),
    clientSecret: (process.env.TOSS_CLIENT_SECRET || '').trim(),
    tokenFile: TOKEN_FILE,
  })
  const indicatorSymbols = (process.env.TOSS_INDICATOR_SYMBOLS || '')
    .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  const backfill = Number(arg('backfill-days'))
  return {
    client,
    supabase,
    userId,
    log,
    indicatorSymbols: indicatorSymbols.length ? indicatorSymbols : undefined,
    closedOrderDays: Number.isFinite(backfill) && backfill > 0 ? Math.min(backfill, 3650) : 7,
    // 토스 체결 → Signal15 매매일지 자동 기록 (끄려면 .env 에 TOSS_AUTO_RECORD=0)
    autoRecord: (process.env.TOSS_AUTO_RECORD || '1').trim() !== '0',
    recordGroupId: (process.env.TOSS_SIGNAL15_GROUP_ID || '').trim() || undefined,
  }
}

const RECORD_BLOCKED_FILE = path.join(DATA_DIR, 'toss-record-blocked.txt')

/** 자동 기록이 막힌 체결이 새로 생겼을 때만 알린다 (5분마다 같은 알림이 뜨지 않게) */
async function notifyRecordBlocked(record) {
  const blocked = record?.blocked ?? []
  const stamp = blocked.map((b) => b.orderId).sort().join(',')
  let prev = ''
  try {
    prev = (await fs.readFile(RECORD_BLOCKED_FILE, 'utf8')).trim()
  } catch {
    // 처음
  }
  if (stamp === prev) return
  await fs.mkdir(DATA_DIR, { recursive: true })
  await fs.writeFile(RECORD_BLOCKED_FILE, stamp)
  if (!blocked.length) return
  const first = blocked[0]
  const more = blocked.length > 1 ? ` 외 ${blocked.length - 1}건` : ''
  notify('Signal15 자동 기록 멈춤', `${first.name ?? first.code} 매도 ${first.quantity}주가 Signal15 보유(${first.signal15Quantity}주)보다 많아요${more}. 앱에서 보유를 맞춰 주세요.`)
}

/** @param {any} ctx @param {string} tier @param {string | null} ip */
async function runAndReport(ctx, tier, ip) {
  log(`▶ ${tier}`)
  const r = await runTier(ctx, tier, { publicIp: ip })
  const status = r.fatal ? `중단: ${r.fatal}` : r.errors.length ? `오류 ${r.errors.length}건` : '정상'
  log(`  ${tier} — 호출 ${r.calls} · 저장 ${r.saved} · ${status}`)
  if (r.fatal && /허용 IP|ip-not-allowed|access_denied/.test(r.fatal)) {
    notify('Signal15 토스 동기화', `허용 IP 문제로 멈췄어요 (현재 IP ${ip ?? '확인 못 함'})`)
  }
  if (r.record) {
    if (r.record.applied || r.record.linked) {
      log(`  Signal15 자동 기록 — 새로 ${r.record.applied}건 · 수기 기록 연결 ${r.record.linked}건`)
    }
    await notifyRecordBlocked(r.record).catch((e) => log(`  ✗ 알림 상태 저장 실패: ${e?.message ?? e}`))
  }
  return r
}

async function check() {
  const ip = await publicIp()
  log(`공인 IP: ${ip ?? '확인 못 함'} — 이 값이 토스 허용 IP 에 있어야 합니다`)
  await checkIpChange(ip)
  const ctx = buildContext()
  const accounts = await ctx.client.get('/api/v1/accounts')
  log(`토큰 발급 정상, 계좌 ${Array.isArray(accounts) ? accounts.length : '?'}개: ${JSON.stringify(accounts)}`)
  const { error } = await ctx.supabase.from('toss_sync_runs').select('id').limit(1)
  if (error) {
    throw new Error(`Supabase 확인 실패: ${error.message} — SUPABASE_SERVICE_ROLE_KEY 값(Vercel 환경변수와 같은 값)과 테이블(scripts/supabase-toss-sync.sql)을 확인하세요`)
  }
  log('Supabase 쓰기 키·테이블 정상')
}

async function once(tiers) {
  const ip = await publicIp()
  await checkIpChange(ip)
  const ctx = buildContext()
  let failed = false
  for (const tier of tiers) {
    const r = await runAndReport(ctx, tier, ip)
    if (r.fatal) { failed = true; break }
    if (tier === 'account' && ctx.closedOrderDays >= 365) {
      await fs.writeFile(BACKFILL_MARKER, new Date().toISOString()).catch(() => {})
    }
  }
  process.exitCode = failed ? 1 : 0
}

const BACKFILL_MARKER = path.join(DATA_DIR, 'toss-backfill-365.done')

/** 코드·.env 가 바뀌면 프로세스를 끝내 launchd(KeepAlive)가 새 코드로 다시 띄우게 한다 */
const WATCHED = [
  path.join(ROOT, 'scripts', 'toss-sync.mjs'),
  path.join(ROOT, 'server', 'toss', 'tossClient.mjs'),
  path.join(ROOT, 'server', 'toss', 'tossSync.mjs'),
  path.join(ROOT, '.env'),
]
async function watchedStamp() {
  const parts = []
  for (const f of WATCHED) {
    try {
      parts.push(String((await fs.stat(f)).mtimeMs))
    } catch {
      parts.push('-')
    }
  }
  return parts.join('|')
}

async function loop() {
  const ctx = buildContext()
  const startStamp = await watchedStamp()
  // 체결 내역 1년치를 아직 못 채웠으면 첫 account 실행에서 채운다
  let needBackfill = true
  try {
    await fs.access(BACKFILL_MARKER)
    needBackfill = false
  } catch {
    // 없음
  }
  if (needBackfill) {
    ctx.closedOrderDays = 365
    log('체결 내역 1년치 백필 예정 (첫 account 실행)')
  }
  /** @type {Map<string, number>} */
  const lastRun = new Map()
  const { data } = await ctx.supabase
    .from('toss_sync_runs')
    .select('tier, finished_at')
    .eq('user_id', ctx.userId)
    .order('finished_at', { ascending: false })
    .limit(50)
  for (const r of data ?? []) {
    if (!lastRun.has(r.tier)) lastRun.set(r.tier, new Date(r.finished_at).getTime())
  }
  // 백필이 남아 있으면 account 를 바로 돌린다
  if (needBackfill) lastRun.delete('account')
  log(`루프 시작 — 마지막 실행: ${JSON.stringify(Object.fromEntries([...lastRun].map(([k, v]) => [k, new Date(v).toISOString()])))}`)

  let backoffUntil = 0
  for (;;) {
    const now = new Date()
    if (now.getTime() >= backoffUntil) {
      const intervals = tierIntervals(now)
      const due = SYNC_TIERS.filter((t) => {
        const every = intervals[t]
        if (every == null) return false
        return now.getTime() - (lastRun.get(t) ?? 0) >= every * 60_000 - 15_000
      })
      if (due.length) {
        const ip = await publicIp()
        await checkIpChange(ip)
        for (const tier of due) {
          const r = await runAndReport(ctx, tier, ip)
          lastRun.set(tier, Date.now())
          if (tier === 'account' && needBackfill && !r.fatal) {
            needBackfill = false
            await fs.writeFile(BACKFILL_MARKER, new Date().toISOString()).catch(() => {})
          }
          if (r.fatal) {
            // IP·인증 문제면 10분 쉬었다 다시 시도
            backoffUntil = Date.now() + 10 * 60_000
            break
          }
        }
        // 백필이 끝났으면 이후엔 최근 7일만
        if (!needBackfill) ctx.closedOrderDays = 7
        if (due.includes('daily')) {
          // 실행 기록은 30일만 보관
          const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString()
          const { error } = await ctx.supabase.from('toss_sync_runs').delete().eq('user_id', ctx.userId).lt('finished_at', cutoff)
          if (error) log(`  ✗ 오래된 실행 기록 정리 실패: ${error.message}`)
        }
      }
    }
    await new Promise((r) => setTimeout(r, 30_000))
    if ((await watchedStamp()) !== startStamp) {
      log('코드 또는 .env 가 바뀌어 다시 시작합니다 (launchd 가 새로 띄움)')
      process.exit(0)
    }
  }
}

async function main() {
  if (arg('check')) return check()
  if (arg('loop')) return loop()
  if (arg('all')) return once(SYNC_TIERS)
  const tierArg = arg('tier')
  if (tierArg) {
    const tiers = tierArg.split(',').map((s) => s.trim()).filter(Boolean)
    const bad = tiers.filter((t) => !SYNC_TIERS.includes(t))
    if (bad.length) throw new Error(`알 수 없는 tier: ${bad.join(', ')} (가능: ${SYNC_TIERS.join(', ')})`)
    return once(tiers)
  }
  console.log('사용법: node scripts/toss-sync.mjs --check | --tier=account[,market...] | --all [--backfill-days=365] | --loop')
}

main().catch((e) => {
  log(`✗ ${e?.message ?? e}`)
  process.exitCode = 1
})
