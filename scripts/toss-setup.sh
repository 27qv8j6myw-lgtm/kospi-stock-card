#!/bin/bash
# 토스 동기화 한 번에 설정: 키 입력 → 공인 IP 확인 → (허용 IP 등록 대기) → 1년치 채우기 → launchd 등록
#
#   bash scripts/toss-setup.sh
#
# 키는 이 터미널에서만 입력받아 .env 에 저장한다 (화면에 표시하지 않음, git 에 올라가지 않음).
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=".env"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

has() { grep -qE "^$1=.+" "$ENV_FILE" .env.local 2>/dev/null; }

ask_secret() {
  local name="$1" label="$2" value
  if has "$name"; then echo "✓ $name 있음"; return; fi
  read -r -s -p "$label: " value; echo
  [[ -z "$value" ]] && { echo "$name 가 비어 있습니다." >&2; exit 1; }
  printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
  echo "✓ $name 저장"
}

echo "== 1/5 환경변수 =="
ask_secret TOSS_CLIENT_ID "토스 client_id"
ask_secret TOSS_CLIENT_SECRET "토스 client_secret"
has NEXT_PUBLIC_SUPABASE_URL || ask_secret NEXT_PUBLIC_SUPABASE_URL "Supabase 주소 (https://xxxx.supabase.co)"
# 서비스 키는 eyJ… (legacy service_role) 또는 sb_secret_… 로 시작한다. 변수 이름을 잘못 붙여 넣은 경우를 걸러낸다.
if has SUPABASE_SERVICE_ROLE_KEY; then
  cur="$(grep -E '^SUPABASE_SERVICE_ROLE_KEY=' "$ENV_FILE" | tail -1 | cut -d= -f2-)"
  if [[ ! "$cur" =~ ^(eyJ|sb_secret_) || ${#cur} -lt 40 ]]; then
    echo "✗ SUPABASE_SERVICE_ROLE_KEY 값이 키 모양이 아닙니다. 다시 입력합니다."
    sed -i.bak '/^SUPABASE_SERVICE_ROLE_KEY=/d' "$ENV_FILE" && rm -f "$ENV_FILE.bak"
  fi
fi
while ! has SUPABASE_SERVICE_ROLE_KEY; do
  read -r -s -p "Supabase 서비스 키 (eyJ… 또는 sb_secret_…, Vercel 환경변수 SUPABASE_SERVICE_ROLE_KEY 값): " value; echo
  if [[ "$value" =~ ^(eyJ|sb_secret_) && ${#value} -ge 40 ]]; then
    printf 'SUPABASE_SERVICE_ROLE_KEY=%s\n' "$value" >> "$ENV_FILE"; echo "✓ SUPABASE_SERVICE_ROLE_KEY 저장"
  else
    echo "✗ 키 모양이 아닙니다 (변수 이름이 아니라 값을 붙여 넣으세요). 다시 입력하세요."
  fi
done
if ! has MCP_USER_ID && ! has TOSS_SYNC_USER_ID; then
  ask_secret MCP_USER_ID "MCP_USER_ID (Vercel 환경변수와 같은 값)"
fi

echo "== 2/5 의존성 =="
[[ -d node_modules ]] || npm ci --no-audit --no-fund

echo "== 3/5 공인 IP·토큰 확인 =="
IP="$(curl -s --max-time 5 https://api.ipify.org || true)"
echo "이 Mac 의 공인 IP: ${IP:-확인 못 함}"
until node scripts/toss-sync.mjs --check; do
  echo
  echo "위 ✗ 오류를 확인하세요."
  echo "- 허용 IP 문제면: 토스증권 PC(WTS) → 설정 → Open API → 허용 IP 관리에 ${IP:-위 IP} 를 등록"
  echo "- Supabase 문제면: .env 의 SUPABASE_SERVICE_ROLE_KEY 줄을 지우고 이 스크립트를 다시 실행"
  echo "고친 뒤 Enter (그만두려면 Ctrl+C)"
  read -r
done

echo "== 4/5 첫 동기화 (체결 내역 1년치 포함, 몇 분 걸림) =="
node scripts/toss-sync.mjs --all --backfill-days=365 || echo "일부 오류가 있었습니다. 위 로그를 확인하세요 (상시 실행은 계속 등록합니다)."

echo "== 5/5 상시 실행 등록 =="
bash scripts/toss-sync-install.sh

echo
echo "완료. Claude 에서 Signal15 커넥터를 다시 연결하면 get_toss_* 도구가 보입니다."
