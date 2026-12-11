# 接続用プロキシ（gekko16-connect）

**この文書の読み手:** 作業環境を使う開発者。AWS の SSO でログインできる。PC から、自分の作業環境（Lambda MicroVM の中の VS Code）につなぐ手順を書く。

## 要点
- `up` で、自分の MicroVM を起動か再開し、`http://localhost:8000` で VS Code を開ける。
- 推論のトークンは、最初に 1 度だけ `set-credential` で格納する。トークンは画面に出ず、AWS の Parameter Store に暗号化して置かれる。
- 作業ファイルは `/workspace`（EFS）に置く。MicroVM を終了しても残る。

## 準備
1. Node.js 24 以上を入れる。
2. このフォルダで `npm install` を実行する。
3. `aws sso login --profile <プロファイル>` でログインし、`export AWS_PROFILE=<プロファイル>` とする。
4. `export GEKKO16_USER=<自分の利用者名>` とする。管理者がデプロイのときに登録した名前を使う。

## 推論のトークンを格納する（最初の 1 回）
1. PC で `claude setup-token` を実行し、claude.ai のプランでログインする。表示されたトークンをコピーする。
2. `node gekko16-connect.mjs set-credential claude-oauth` を実行し、トークンを貼り付けて Enter を押す。入力は画面に出ない。

トークンは `/gekko16/users/<利用者名>/claude-oauth-token` に、SecureString で入る。MicroVM の中では、Box のゲートウェイだけが本物を使い、AI エージェントには偽の値が見える。

## GitHub に push する（任意）
1. GitHub で、push 先のリポジトリだけに Contents の読み書きを許す fine-grained PAT を作る。
2. `node gekko16-connect.mjs set-credential github-pat` を実行し、PAT を貼り付けて Enter を押す。入力は画面に出ない。

PAT は `/gekko16/users/<利用者名>/github-pat` に、SecureString で入る。Box のゲートウェイが、`github.com` への git の要求にだけ付ける。PAT を格納しなければ、Box の中から `github.com` には届かない。

## 使う
| したいこと | コマンド |
|---|---|
| 作業環境を開く | `node gekko16-connect.mjs up` を実行し、ブラウザで `http://localhost:8000` を開く |
| 中継を止める | `up` を Ctrl-C で止める。MicroVM は動いたままで、1 時間使わなければ一時停止する |
| 一時停止する | `node gekko16-connect.mjs down` |
| 状態を見る | `node gekko16-connect.mjs status` |
| 終了する | `node gekko16-connect.mjs terminate`。次の `up` で新しく起動する |

## VS Code の中で Claude Code を使う
- **チャット欄:** 拡張の Claude Code をそのまま使う。本体は Box の中で動く。
- **ターミナル:** `box-claude` を実行する。`box-claude -p "こんにちは"` のように、Claude Code の引数を渡せる。

## 届く宛先
作業環境から名前を引けるのは、`api.anthropic.com`、`github.com`、`api.github.com`、`*.amazonaws.com` だけである。拡張の Marketplace と、VS Code の更新には届かない。
