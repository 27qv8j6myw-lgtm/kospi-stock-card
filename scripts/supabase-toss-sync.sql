-- 토스증권 Open API 동기화 테이블 (Supabase SQL Editor 에서 1회 실행)
--
-- 토스 API 는 허용 IP 에서만 열리므로 Vercel 이 아니라 Mac 의 scripts/toss-sync.mjs 가 조회해서 여기에 쌓고,
-- MCP 도구(get_toss_*)는 이 테이블만 읽는다. 조회 전용이라 주문 관련 쓰기는 없다.
-- 서비스 롤만 쓰므로 RLS 는 켜되 정책은 두지 않는다 (anon/authenticated 접근 불가).

-- 종류(kind)·키(key)마다 최신 응답 1건. data 는 토스 응답의 result 원본.
create table if not exists public.toss_snapshots (
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null,
  key text not null,
  data jsonb,
  fetched_at timestamptz not null default now(),
  primary key (user_id, kind, key)
);
create index if not exists toss_snapshots_kind_idx on public.toss_snapshots (user_id, kind, fetched_at desc);
alter table public.toss_snapshots enable row level security;

-- 주문 1건당 1행. 대기 주문이 체결·취소되면 같은 order_id 로 덮어쓴다.
create table if not exists public.toss_orders (
  user_id uuid not null references auth.users (id) on delete cascade,
  order_id text not null,
  account_seq text not null,
  symbol text,
  side text,
  status text,
  ordered_at timestamptz,
  filled_at timestamptz,
  filled_quantity numeric,
  average_filled_price numeric,
  data jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (user_id, order_id)
);
create index if not exists toss_orders_ordered_idx on public.toss_orders (user_id, ordered_at desc);
create index if not exists toss_orders_symbol_idx on public.toss_orders (user_id, symbol, ordered_at desc);
alter table public.toss_orders enable row level security;

-- 동기화 실행 기록 — MCP get_toss_sync_status 가 최근 성공 시각·오류·공인 IP 를 보여 준다.
create table if not exists public.toss_sync_runs (
  id bigserial primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  tier text not null,
  ok boolean not null,
  calls integer not null default 0,
  saved integer not null default 0,
  errors jsonb not null default '[]'::jsonb,
  public_ip text,
  started_at timestamptz not null,
  finished_at timestamptz not null default now()
);
create index if not exists toss_sync_runs_recent_idx on public.toss_sync_runs (user_id, finished_at desc);
alter table public.toss_sync_runs enable row level security;

-- 실행 기록은 30일만 보관 (선택: pg_cron 이 있으면 주기 실행)
-- delete from public.toss_sync_runs where finished_at < now() - interval '30 days';
