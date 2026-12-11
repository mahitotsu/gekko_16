# 作業環境の入口（ブラウザだけで使う）

**この文書の読み手:** 作業環境を使う開発者と、入口を用意する管理者。開発者の PC にはブラウザだけがあればよく、AWS の資格情報も道具も要らない。

## 要点
- 管理者から渡された URL をブラウザで開き、ログインすると、自分の作業環境（MicroVM の中の VS Code）が開く。
- 作業環境が止まっていれば、起動待ちの画面が出て、自動で起動する。通常は 20 秒ほどで使い始められる。
- 推論のトークンと GitHub の PAT は、ブラウザの画面から 1 度だけ格納する。値は暗号化して保存され、画面には二度と出ない。

## 開発者の手順

### 使い始める
1. 管理者から渡された URL（`https://<ドメイン>/`）を開く。
2. ログインの画面で、管理者から渡された利用者名と、自分で決めたパスワードを入れる。
3. 起動待ちの画面が出たら、そのまま待つ。通常は 20 秒ほどで VS Code に切り替わる。タブを閉じても、起動は続く。

VS Code は英語の表示に固定している。作業のファイルは `/workspace` に置く。`/workspace` は EFS にあり、作業環境が終了しても残る。

### 推論のトークンを格納する（最初の 1 回）
1. 自分の PC で `claude setup-token` を実行し、claude.ai のプランでログインする。表示されたトークンをコピーする。
2. ブラウザで `https://<ドメイン>/_gekko16/settings` を開く。
3. 種類で「claude.ai のトークン」を選び、値にトークンを貼り付けて、「格納する」を押す。

トークンは `/gekko16/users/<利用者名>/claude-oauth-token` に、SecureString で入る。作業環境の中では、Box のゲートウェイだけが本物を使い、AI エージェントには偽の値が見える。

`claude setup-token` を PC で実行できないときは、作業環境のターミナルで実行してもよい。

### GitHub に push する（任意）
1. GitHub で、push 先のリポジトリだけに Contents の読み書きを許す fine-grained PAT を作る。
2. 設定の画面で、種類に「GitHub の PAT」を選び、PAT を貼り付けて「格納する」を押す。

PAT を格納しなければ、Box の中から `github.com` には届かない。

### VS Code の中で Claude Code を使う
- **チャット欄:** 拡張の Claude Code をそのまま使う。本体は Box の中で動く。
- **ターミナル:** **Terminal** → **New Terminal** で開き、`box-claude` を実行する。

### 止める・ログアウトする
- 作業環境は、1 時間使われなければ自動で一時停止し、最長 8 時間で終了する。次に URL を開けば、再開か新しい起動が自動で行われる。
- ブラウザのタブを開いたままにすると、VS Code の通信が続くので、一時停止しない。使い終わったらタブを閉じる。
- ログアウトは `https://<ドメイン>/_gekko16/logout` を開く。

## 管理者の手順

### 用意する
1. 利用者を決めて、2 つのスタックをデプロイする。
   ```sh
   cd infra
   npx cdk deploy Gekko16Workspace Gekko16Edge -c users=alice,bob
   ```
2. 出力の `KeyValueStoreArn` を使い、セッションに署名する鍵を作る。鍵の値は表示されない。
   ```sh
   (cd edge/app && npm install)
   node edge/setup-key.mjs <KeyValueStoreArn>
   ```
3. 出力の `Url` を、利用者に渡す。

### 利用者のパスワードを決める
パスワードは、利用者本人が自分のターミナルで決める。管理者は値を見ない。`UserPoolId` はデプロイの出力にある。
```sh
read -rs -p 'password: ' P; echo
aws cognito-idp admin-set-user-password --user-pool-id <UserPoolId> --username alice --password "$P" --permanent
unset P
```
パスワードは 12 文字以上で、英大文字・英小文字・数字・記号を含める。

### 仕組みを知る
- CloudFront の関数が、署名付きのクッキーで利用者を決める。そのうえで、KVS から本人の MicroVM の行き先と入口のトークンを引き、要求に付けて中継する。クッキーのない要求は、MicroVM に届かない。
- 起動とトークンの更新は、SQS（FIFO）とワーカーの Lambda が行う。トークンは 45 分ごとに発行し直す。作業環境が止まると、KVS の行を消す。
- ワーカーは、操作用のロールを、利用者名を SourceIdentity にして引き受ける。CloudTrail では、`RunMicrovm` などを利用者ごとに辿れる。
- ログは、`/gekko16/edge/web`、`/gekko16/edge/worker`、CloudFront のアクセスログ（S3）にある。
