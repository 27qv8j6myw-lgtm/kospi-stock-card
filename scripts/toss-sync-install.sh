#!/bin/bash
# 토스 동기화를 macOS launchd 로 등록한다 (로그인하면 자동 시작, 죽으면 재시작).
#
#   bash scripts/toss-sync-install.sh            # 등록·시작
#   bash scripts/toss-sync-install.sh uninstall  # 해제
#
# 로그: ~/Library/Logs/signal15-toss-sync.log
set -euo pipefail

LABEL="com.signal15.toss-sync"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/signal15-toss-sync.log"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

if [[ "${1:-}" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "해제했습니다: $LABEL"
  exit 0
fi

NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "node 를 찾을 수 없습니다. Node 22 이상을 설치하세요." >&2
  exit 1
fi
if [[ ! -f "$REPO/.env" && ! -f "$REPO/.env.local" ]]; then
  echo "$REPO/.env 가 없습니다. TOSS_CLIENT_ID 등을 먼저 넣으세요 (docs/toss-sync.md)." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>ProgramArguments</key>
  <array>
    <!-- caffeinate -i: 동기화가 도는 동안 유휴 잠자기를 막는다 (덮개를 닫으면 잠자기는 막지 못함) -->
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>$NODE</string>
    <string>$REPO/scripts/toss-sync.mjs</string>
    <string>--loop</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "등록했습니다: $LABEL"
echo "로그 보기: tail -f $LOG"
