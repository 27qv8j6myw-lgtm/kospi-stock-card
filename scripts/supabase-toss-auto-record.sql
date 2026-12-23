-- 토스 체결 → Signal15 매매일지 자동 기록
--
-- Mac 동기화(scripts/toss-sync.mjs)가 account tier 마다 호출한다.
-- 앱의 거래 입력(server/pro/proTradesRoutes.mjs)과 같은 규칙으로 보유·평단·실현손익을 갱신한다.
--   매수: 평단 = (기존수량×평단 + 수량×가격) / 합계수량
--   매도: 실현손익 = (매도가 − 평단) × 수량 → pro_groups.realized_profit 가산, 평단 유지
-- 한 번 호출이 한 트랜잭션이라 기록·보유·실현손익이 어긋난 채로 남지 않는다.

alter table public.pro_trades add column if not exists toss_order_id text;

create unique index if not exists pro_trades_user_toss_order_uidx
  on public.pro_trades (user_id, toss_order_id)
  where toss_order_id is not null;

create or replace function public.toss_apply_fills_to_signal15(
  p_user uuid,
  p_group uuid,
  p_since timestamptz default now() - interval '14 days'
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  r record;
  h record;
  v_date date;
  v_manual uuid;
  v_name text;
  v_avg_at numeric;
  v_rp numeric;
  v_applied int := 0;
  v_linked int := 0;
  v_realized numeric := 0;
  v_blocked jsonb := '[]'::jsonb;
  v_blocked_codes text[] := '{}';
  v_trades jsonb := '[]'::jsonb;
begin
  -- 그룹 행을 잠가 동시에 두 번 돌아도 순서대로 처리되게 한다
  perform 1 from pro_groups where id = p_group and user_id = p_user for update;
  if not found then
    raise exception 'pro_groups % 이(가) 사용자 % 에게 없습니다', p_group, p_user;
  end if;

  for r in
    select o.order_id,
           upper(o.symbol) as code,
           lower(o.side) as side,
           o.filled_quantity::numeric as q,
           o.average_filled_price::numeric as p,
           o.filled_at as ts
      from toss_orders o
     where o.user_id = p_user
       and o.filled_quantity > 0
       and o.filled_at is not null
       and o.filled_at >= p_since
       -- 끝난 주문만 (부분 체결 후 취소도 체결분은 반영)
       and o.status in ('FILLED', 'CANCELED', 'CANCELLED', 'EXPIRED')
       -- Signal15 매매일지는 국내 6자리 종목코드만 받는다
       and upper(o.symbol) ~ '^[0-9A-Z]{6}$'
       and lower(o.side) in ('buy', 'sell')
       and not exists (
         select 1 from pro_trades t where t.user_id = p_user and t.toss_order_id = o.order_id
       )
     order by o.filled_at, o.order_id
  loop
    -- 앞선 매도가 막힌 종목은 뒤 체결도 평단이 틀어지므로 건너뛴다
    if r.code = any(v_blocked_codes) then
      continue;
    end if;

    v_date := (r.ts at time zone 'Asia/Seoul')::date;

    -- 앱에서 이미 손으로 넣은 같은 거래가 있으면 새로 넣지 않고 주문번호만 연결한다
    select t.id into v_manual
      from pro_trades t
     where t.user_id = p_user and t.group_id = p_group and t.toss_order_id is null
       and t.code = r.code and t.side = r.side and t.traded_at = v_date and t.quantity = r.q
     order by t.created_at
     limit 1;
    if v_manual is not null then
      update pro_trades set toss_order_id = r.order_id where id = v_manual;
      v_linked := v_linked + 1;
      continue;
    end if;

    select id, name, quantity::numeric as quantity, avg_price::numeric as avg_price into h
      from pro_holdings
     where user_id = p_user and group_id = p_group and code = r.code
     for update;

    v_name := coalesce(
      h.name,
      (select t.name from pro_trades t where t.user_id = p_user and t.code = r.code and t.name is not null
        order by t.created_at desc limit 1)
    );

    if r.side = 'buy' then
      v_rp := null;
      if h.id is null then
        v_avg_at := null;
        insert into pro_holdings (user_id, group_id, code, name, quantity, avg_price, updated_at)
        values (p_user, p_group, r.code, v_name, r.q, r.p, now());
      else
        v_avg_at := h.avg_price;
        update pro_holdings
           set quantity = h.quantity + r.q,
               avg_price = (h.quantity * h.avg_price + r.q * r.p) / (h.quantity + r.q),
               updated_at = now()
         where id = h.id;
      end if;
    else
      if h.id is null or h.quantity < r.q then
        v_blocked := v_blocked || jsonb_build_object(
          'orderId', r.order_id, 'code', r.code, 'name', v_name, 'quantity', r.q,
          'signal15Quantity', coalesce(h.quantity, 0), 'filledAt', r.ts);
        v_blocked_codes := v_blocked_codes || r.code;
        continue;
      end if;
      v_avg_at := h.avg_price;
      v_rp := (r.p - h.avg_price) * r.q;
      v_realized := v_realized + v_rp;
      if h.quantity - r.q <= 0 then
        delete from pro_holdings where id = h.id;
      else
        update pro_holdings set quantity = h.quantity - r.q, updated_at = now() where id = h.id;
      end if;
    end if;

    insert into pro_trades (
      user_id, group_id, code, name, side, quantity, price, traded_at, memo,
      avg_price_at_trade, realized_profit, created_at, toss_order_id
    ) values (
      p_user, p_group, r.code, v_name, r.side, r.q, r.p, v_date, '토스 자동 기록',
      v_avg_at, v_rp, r.ts, r.order_id
    );
    v_applied := v_applied + 1;
    v_trades := v_trades || jsonb_build_object(
      'code', r.code, 'name', v_name, 'side', r.side, 'quantity', r.q, 'price', r.p,
      'realizedProfit', v_rp, 'filledAt', r.ts);
  end loop;

  if v_realized <> 0 then
    update pro_groups set realized_profit = coalesce(realized_profit, 0) + v_realized where id = p_group;
  end if;

  return jsonb_build_object(
    'applied', v_applied,
    'linked', v_linked,
    'realizedProfit', v_realized,
    'trades', v_trades,
    'blocked', v_blocked
  );
end;
$$;

-- 사용자 id 를 인자로 받으므로 서비스 키(Mac 동기화)만 부를 수 있게 한다
revoke all on function public.toss_apply_fills_to_signal15(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.toss_apply_fills_to_signal15(uuid, uuid, timestamptz) to service_role;
