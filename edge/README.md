# 作業環境の入口（ブラウザだけで使う）

**この文書の読み手:** 作業環境を使う開発者と、入口を用意する管理者。開発者の PC にはブラウザだけがあればよく、AWS の資格情報も道具も要らない。

## 要点
- 管理者から渡された URL をブラウザで開くと、トップページが出る。ログインすると、開発環境（MicroVM の中の VS Code）、GitHub との連携、gekko_16 の紹介ページへ進める。
- VS Code は `https://<ドメイン>/code/` にある。
- 作業環境が止まっていれば、起動待ちの画面が出て、自動で起動する。通常は 1 分ほどで使い始められる。
- GitHub は、ブラウザの画面のボタン 1 つで連携する。鍵を発行したり貼り付けたりしない。Claude の推論は Bedrock で、鍵は要らない。

## 開発者の手順

### 使い始める
1. 管理者から渡された URL（`https://<ドメイン>/`）を開き、「ログインする」を押す。
2. ログインの画面で、管理者から渡された利用者名と、自分で決めたパスワードを入れる。トップページに戻る。
3. 「開発環境に入る」を押す。起動待ちの画面が出たら、そのまま待つ。通常は 1 分ほどで VS Code に切り替わる。タブを閉じても、起動は続く。

`https://<ドメイン>/code/` をブックマークしておけば、トップページを通らずに VS Code を開ける。

VS Code は英語の表示に固定している。作業のファイルは `/workspace` に置く。`/workspace` は EFS にあり、作業環境が終了しても残る。

### Claude Code の推論
推論は Amazon Bedrock の Claude Haiku 4.5（推論プロファイル `jp.anthropic.claude-haiku-4-5-20251001-v1:0`）で行う。作業環境の実行ロールで署名するので、Claude の鍵の登録は要らない。`/model` でほかのモデルを選んでも、Haiku で応答する。

### GitHub と連携する（任意）
1. トップページの「GitHub と連携する」を押す（`https://<ドメイン>/_gekko16/settings`）。
2. 「GitHub と連携する」を押し、GitHub の画面で **Authorize** を押す。
3. 設定の画面に戻り、「連携しました」と出れば済む。

連携すると、作業環境の Claude Code とターミナルの git が、GitHub に clone と push をできるようになる。届くのは、管理者が GitHub App をインストールしたリポジトリだけである。ほかのリポジトリは、public でも `Write access to repository not granted`（403）で断られる。

- **Claude Code:** 連携した後に始めた会話から使える。1 つの会話を 8 時間より長く続けると、GitHub に届かなくなる。そのときは新しい会話を始める。連携していなければ、Claude Code が連携の画面の URL を案内する。
- **ターミナル:** `git clone https://github.com/<持ち主>/<リポジトリ>` のように、HTTPS の URL で使う。利用者名やパスワードを聞かれない。

トークンは AWS の中（AgentCore Identity）に置かれ、作業環境は使うたびに受け取る。Box の中の AI には偽の値が見える。連携をやめるときは、GitHub の **Settings** → **Applications** で、App の許可を取り消す。

### VS Code の中で Claude Code を使う
- **チャット欄:** 拡張の Claude Code をそのまま使う。本体は Box の中で動く。
- **ターミナル:** **Terminal** → **New Terminal** で開き、`box-claude` を実行する。

開発中のアプリのサーバーは、ターミナルで動かせる。ただし、画面は手元のブラウザで見られない。Claude Code からも、開発中のサーバーには届かない。

### コンテナを使う
ターミナルで、`docker` と `docker compose` を使える。イメージは、Docker Hub からではなく、ECR から取る。Docker の公式イメージは、名前の前に ECR のリポジトリの接頭辞を付けて指定する。

```bash
ACC=$(aws sts get-caller-identity --region ap-northeast-1 --query Account --output text)
R=$ACC.dkr.ecr.ap-northeast-1.amazonaws.com/ecr-public/docker/library
docker run --rm -p 8080:80 $R/nginx:alpine
```

`compose.yaml` でも、`image:` を同じ形で書く。コンテナからも、許可した宛先のほかには名前を引けない。Claude Code は `docker` を使えない。

拡張の画面に Update のボタンは出ない。作業環境から Marketplace には届かないので、拡張は管理者がイメージで更新する。

### 止める・ログアウトする
- 作業環境は、1 時間使われなければ自動で一時停止し、最長 8 時間で終了する。次に URL を開けば、再開か新しい起動が自動で行われる。
- 「作業環境に接続できません」と出たら、そのまま待つ。作業環境が終了していたときの画面で、起動待ちの画面に切り替わり、新しい作業環境が開く。
- ブラウザのタブを開いたままにすると、VS Code の通信が続くので、一時停止しない。使い終わったらタブを閉じる。
- タブを閉じると、ターミナルとその中で動かしていたプロセスは止まる。次に開いたとき、ターミナルは新しく始まる。長く動かす処理は、`setsid nohup <コマンド> > out.log 2>&1 &` のように、ターミナルから切り離して動かす。切り離したプロセスは、タブを閉じても、一時停止から戻ったあとも残る。
- ログアウトは、トップページの右上の「ログアウト」か、`https://<ドメイン>/_gekko16/logout` を開く。

## 管理者の手順

### 用意する
1. 利用者を決めて、2 つのスタックをデプロイする。
   ```sh
   cd infra
   npx cdk deploy Gekko16Workspace Gekko16Edge -c users=alice,bob
   ```
2. ログインの途中のクッキーに署名する鍵を作る。鍵の値は表示されない。セッションのクッキーはセッション ID 方式で、この鍵を使わない。
   ```sh
   (cd edge/app && npm install)
   node edge/setup-key.mjs
   ```
3. 出力の `Url` を、利用者に渡す。

GitHub との連携を使うときは、先に GitHub App を作る。
1. GitHub の **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App** で、次のように作る。
   - **Homepage URL:** 入口の URL。
   - **Expire user authorization tokens:** チェックしたまま。
   - **Webhook** の **Active:** チェックを外す。
   - **Repository permissions:** **Contents** を **Read and write** にする。
2. App の **Install App** から、利用者が使うリポジトリのあるアカウントにインストールする。ほかのアカウントや Organization に入れるときは、App を公開（**Make public**）する。
3. App の Client ID を付けてデプロイする。付け忘れると、GitHub の資源が消える。
   ```sh
   npx cdk deploy Gekko16Workspace Gekko16Edge -c users=alice,bob -c githubClientId=<Client ID>
   ```
4. 出力の `GithubCallbackUrl` を、App の **Callback URL** に登録する。
5. App で **Generate a new client secret** を押し、値を Secrets Manager の `gekko16/github-app` に入れる。値は画面にも履歴にも残さない。
   ```sh
   read -rs S && aws secretsmanager put-secret-value --region ap-northeast-1 \
     --secret-id gekko16/github-app --secret-string "{\"clientSecret\":\"$S\"}"; unset S
   ```

作業環境を持たない閲覧だけの利用者（デモを見せるリーダーなど）は、`-c viewers=<名前>[,<名前>...]` で足す。閲覧だけの利用者は、ログインしてトップページと紹介ページ（`/about/`）を見られる。開発環境と GitHub との連携は使えない。パスワードは、下の手順で同じように決める。
```sh
npx cdk deploy Gekko16Workspace Gekko16Edge -c users=alice,bob -c viewers=carol
```

### 利用者のパスワードを決める
パスワードは、利用者本人が自分のターミナルで決める。管理者は値を見ない。`UserPoolId` はデプロイの出力にある。
```sh
read -rs -p 'password: ' P; echo
aws cognito-idp admin-set-user-password --user-pool-id <UserPoolId> --username alice --password "$P" --permanent
unset P
```
パスワードは 12 文字以上で、英大文字・英小文字・数字・記号を含める。

### Claude Code の拡張を更新する
1. Marketplace から最新の版と SHA-256 を取り、`image/versions.env` を書き換える。版を指定するときは、引数に版を渡す。
   ```sh
   node image/build/bump-claude-code.mjs
   ```
2. 作業環境のスタックをデプロイして、イメージを作り直す。
   ```sh
   cd infra
   npx cdk deploy Gekko16Workspace -c users=alice,bob
   ```
3. 利用者の作業環境は、次に新しく起動したときから新しい版になる。一時停止から再開した作業環境は、前の版のままである。

### 画面の見た目を変える
入口の画面（起動待ち、GitHub との連携、ログアウトなど）の見た目は [ui.mjs](app/ui.mjs) にある。マスコットのヤモリの絵（SVG）、配色（ライトとダーク）、共通の枠を、ここでまとめて変える。外部のフォントや画像は読まない（画面の CSP が許さない）。

ログインの画面は Cognito の画面で、ロゴと、Cognito が決めたクラスの CSS だけを変えられる。文言は英語のままで、外側の灰色の背景は変えられない。CSS は [edge-stack.ts](../infra/lib/edge-stack.ts) の `LOGIN_CSS`、ロゴは [branding/logo.png](branding/logo.png) にある。ヤモリの絵を変えたら、ロゴも作り直す。

1. ロゴの元になる HTML を書き出す。
   ```sh
   node edge/branding/make-logo.mjs /tmp/logo.html
   ```
2. ヘッドレスの Chromium で、透明な背景の PNG にする（350×178 の 2 倍。Cognito の上限は 100 KB）。
   ```sh
   chrome-headless-shell --no-sandbox --hide-scrollbars --force-device-scale-factor=2 --window-size=350,178 \
     --default-background-color=00000000 --screenshot=edge/branding/logo.png file:///tmp/logo.html
   ```
   WSL で Chromium が動かないときは、Windows の Chrome（`chrome.exe --headless`）に同じオプションを付けて使う。Chrome が読み書きできるように、HTML と PNG は Windows 側のフォルダ（`%TEMP%` など）に置き、できた PNG を `edge/branding/logo.png` に写す。
3. 入口のスタックをデプロイする。ロゴと CSS は、カスタムリソースが `SetUICustomization` で設定する。

### 紹介ページを直す
紹介ページ（`/about/`）は静的なページで、S3 から配る。ログインした人だけが見られる（`/about/*` に付けた CloudFront の関数 [site-auth.js](site-auth.js) が、セッションのクッキーを確かめる）。

1. 本文は [site/about.mjs](site/about.mjs) にある。表の中身は [PRFAQ](../docs/prfaq.md)、開いて読む技術の項目は [設計書](../docs/design.md) から取り、確かめた事実の範囲を超えて書かない。
2. 静的な HTML に書き出す。書き出した `site/public/` もコミットする。構成図とシーケンス図は、`about.mjs` の `FIGURES` に挙げたものを、`docs/figures/` から `site/public/about/assets/` に写す。図を直したときも、書き出し直す。
   ```sh
   node edge/site/build.mjs
   ```
3. 画像や動画（デモの録画など）は `site/public/about/assets/` に置き、ページからは `assets/<名前>` で参照する。CloudFront が S3 に送るのは `/about/*` だけなので、ほかの場所に置くと届かない。CSP は、同じサイトの画像と動画を許す。
4. 入口のスタックをデプロイする。CDK が S3 に上げ、CloudFront のキャッシュを消す。

### 仕組みを知る
- CloudFront の関数が、セッションのクッキー（セッション ID）のハッシュで KVS のセッションの行を引き、利用者を決める。そのうえで、KVS から本人の MicroVM の行き先と入口のトークンを引き、要求に付けて中継する。クッキーのない要求は、MicroVM に届かない。
- 起動とトークンの更新は、SQS（FIFO）とワーカーの Lambda が行う。トークンは 45 分ごとに発行し直す。作業環境が止まると、KVS の行を消す。
- ワーカーは、操作用のロールを、利用者名を SourceIdentity にして引き受ける。CloudTrail では、`RunMicrovm` などを利用者ごとに辿れる。
- 作業環境が予定外に終わると、KVS の行は次の更新まで残る。そのとき中継が 5xx になるので、CloudFront のエラー応答で `/_gekko16/unavailable` を返し、起動待ちの画面へ送る。
- GitHub との連携は、画面の Lambda が、セッションのクッキーで決めた本人として AgentCore Identity で始めて完了させる。作業環境は、トークンの仲介（IAM 認証の関数 URL）を実行ロールで呼んで受け取る。仲介は、呼び出し元のロールで利用者を決める。作業環境の実行ロールは、AgentCore Identity を直接は呼べない（[設計書 5-5](../docs/design.md#github-のトークンはボタン-1-つの連携で得てagentcore-identity-に置く)）。
- VS Code には、ビルドのときに手を入れている。workspace trust の確認を切り、Marketplace の URL を空にしている。VS Code の版を上げると、手直しが効かなくなりうる。ビルドは、書き換えた箇所の数が合わなければ止まる（[設計書 5-2](../docs/design.md#5-2-ui-は公式のブラウザ版-vs-code-を第一候補にしライセンスの確認を条件にする)）。
- ログは、`/gekko16/edge/web`、`/gekko16/edge/worker`、`/gekko16/edge/broker`（トークンの受け渡し）、CloudFront のアクセスログ（S3）にある。
