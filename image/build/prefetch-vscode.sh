#!/usr/bin/bash
# ビルドのときに 1 度だけ動かす。serve-web を起動して VS Code のサーバーを取得させ、
# そのサーバーで Claude Code の拡張を入れ、Machine の設定を置く。
set -euo pipefail
. /opt/gekko16/versions.env

DEV_HOME=/home/dev
CLI_DATA=$DEV_HOME/.vscode-cli
SERVER_DATA=$DEV_HOME/.vscode-server
as_dev() { runuser -u dev -- env HOME=$DEV_HOME VSCODE_CLI_DATA_DIR=$CLI_DATA "$@"; }

as_dev /opt/vscode/code serve-web --host 127.0.0.1 --port 8000 \
  --without-connection-token --accept-server-license-terms --disable-telemetry \
  --server-data-dir "$SERVER_DATA" --commit-id "$VSCODE_COMMIT" >/tmp/serve-web-build.log 2>&1 &
pid=$!

status=000
for _ in $(seq 1 240); do
  status=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/ || true)
  [ "$status" = 200 ] && break
  sleep 1
done
kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
cat /tmp/serve-web-build.log
if [ "$status" != 200 ]; then
  echo "serve-web did not answer 200 (last status $status)" >&2
  exit 1
fi

server=$(find "$CLI_DATA" -path "*$VSCODE_COMMIT*" -name code-server -type f -perm -u+x | head -1)
if [ -z "$server" ]; then
  echo "code-server for $VSCODE_COMMIT not found under $CLI_DATA" >&2
  find "$CLI_DATA" -maxdepth 4 >&2
  exit 1
fi
echo "server: $server"

as_dev "$server" --server-data-dir "$SERVER_DATA" --extensions-dir "$SERVER_DATA/extensions" \
  --install-extension /opt/gekko16/vsix/claude-code.vsix
ls "$SERVER_DATA/extensions" | grep -q "^anthropic.claude-code-$CLAUDE_CODE_VERSION"

# Machine の設定は root が持ち、利用者（dev）は書き換えられない
install -d -o root -g root -m 0755 "$SERVER_DATA/data" "$SERVER_DATA/data/Machine"
install -o root -g root -m 0644 /opt/gekko16/vscode/machine-settings.json "$SERVER_DATA/data/Machine/settings.json"
rm -f /tmp/serve-web-build.log
echo "prefetch done"
