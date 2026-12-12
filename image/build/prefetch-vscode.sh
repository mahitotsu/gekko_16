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
# 入口の画面とそろえたテーマ（自作）。VSIX に固めてから入れる
python3 -I /opt/gekko16/build/pack-vsix.py /opt/gekko16/vscode/theme /tmp/gekko16-theme.vsix
as_dev "$server" --server-data-dir "$SERVER_DATA" --extensions-dir "$SERVER_DATA/extensions" \
  --install-extension /tmp/gekko16-theme.vsix
rm -f /tmp/gekko16-theme.vsix
ls "$SERVER_DATA/extensions" | grep -q "^gekko16.theme-"

# VS Code のサーバーの手直し。版を固定しているので、置き換える箇所は毎回同じ。数が合わなければビルドを止める
root="${server%/bin/code-server}"
[ -f "$root/out/server-main.js" ] || { echo "server root not found from $server" >&2; exit 1; }
# 1. フォルダの trust の確認を出さない。serve-web にはこの引数がないので、サーバーの起動スクリプトに足す
sed -i 's|"$ROOT/out/server-main.js" "$@"|"$ROOT/out/server-main.js" --disable-workspace-trust "$@"|' "$server"
grep -qF -- '--disable-workspace-trust' "$server" || { echo "could not add --disable-workspace-trust" >&2; exit 1; }
# 2. Marketplace を見せない。中からは拡張を入れられず、画面の Update を押しても失敗するため。
#    サーバーは product.json を読み、ブラウザに渡す。サーバーとブラウザのコードにも同じ URL が埋め込まれている（6 か所）。
#    どれも空にすると、VS Code は Marketplace を使えないと判断する
python3 -I - "$root/product.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as f:
    product = json.load(f)
if not product.get("extensionsGallery", {}).get("serviceUrl", "").startswith("https://marketplace.visualstudio.com/"):
    sys.exit("product.json: extensionsGallery.serviceUrl is not the Marketplace")
product["extensionsGallery"]["serviceUrl"] = ""
with open(path, "w") as f:
    json.dump(product, f, indent="\t")
PY
gallery='serviceUrl:"https://marketplace.visualstudio.com/_apis/public/gallery"'
mapfile -t files < <(grep -rlF "$gallery" "$root/out")
if [ "${#files[@]}" != 6 ]; then
  echo "expected the Marketplace URL in 6 files, found ${#files[@]}" >&2
  exit 1
fi
sed -i 's|serviceUrl:"https://marketplace\.visualstudio\.com/_apis/public/gallery"|serviceUrl:""|' "${files[@]}"
if grep -rqF "$gallery" "$root/out"; then
  echo "the Marketplace URL is still there" >&2
  exit 1
fi

# Machine の設定は root が持ち、利用者（dev）は書き換えられない
install -d -o root -g root -m 0755 "$SERVER_DATA/data" "$SERVER_DATA/data/Machine"
install -o root -g root -m 0644 /opt/gekko16/vscode/machine-settings.json "$SERVER_DATA/data/Machine/settings.json"
rm -f /tmp/serve-web-build.log
echo "prefetch done"
