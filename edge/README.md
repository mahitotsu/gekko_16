# 作業環境の入口（ブラウザだけで使う）

**この文書の読み手:** 作業環境を使う開発者と、入口を用意する管理者。開発者の PC にはブラウザだけがあればよく、AWS の資格情報も道具も要らない。

## 要点
- 管理者から渡された URL をブラウザで開くと、トップページが出る。ログインすると、開発環境（MicroVM の中の VS Code）、鍵の登録、gekko_16 の紹介ページへ進める。
- VS Code は `https://<ドメイン>/code/` にある。
- 作業環境が止まっていれば、起動待ちの画面が出て、自動で起動する。通常は 1 分ほどで使い始められる。
- 推論のトークンと GitHub の PAT は、ブラウザの画面から 1 度だけ格納する。値は暗号化して保存され、画面には二度と出ない。

## 開発者の手順

### 使い始める
1. 管理者から渡された URL（`https://<ドメイン>/`）を開き、「ログインする」を押す。
2. ログインの画面で、管理者から渡された利用者名と、自分で決めたパスワードを入れる。トップページに戻る。
3. 「開発環境に入る」を押す。起動待ちの画面が出たら、そのまま待つ。通常は 1 分ほどで VS Code に切り替わる。タブを閉じても、起動は続く。

`https://<ドメイン>/code/` をブックマークしておけば、トップページを通らずに VS Code を開ける。

VS Code は英語の表示に固定している。作業のファイルは `/workspace` に置く。`/workspace` は EFS にあり、作業環境が終了しても残る。

### 推論のトークンを登録する（最初の 1 回）
1. 自分の PC で `claude setup-token` を実行し、claude.ai のプランでログインする。表示されたトークンをコピーする。
2. トップページの「鍵を登録する」を押す（`https://<ドメイン>/_gekko16/settings`）。ログインから 1 時間を過ぎていると、ログインの画面が出る。パスワードを入れると、設定の画面に戻る。
3. 種類で「claude.ai のトークン」を選び、値にトークンを貼り付けて、「登録する」を押す。起動待ちの画面の下にある「鍵の登録」からも開ける。

トークンは `/gekko16/users/<利用者名>/claude-oauth-token` に、SecureString で入る。復号できるのは、本人の作業環境だけで、管理者も読めない。作業環境の中では、Box のゲートウェイだけが本物を使い、AI エージェントには偽の値が見える。

トークンを替えるときも、同じ画面で登録し直す。

`claude setup-token` を PC で実行できないときは、作業環境のターミナルで実行してもよい。

### GitHub に push する（任意）
1. GitHub で、push 先のリポジトリだけに Contents の読み書きを許す fine-grained PAT を作る。
2. 設定の画面で、種類に「GitHub の PAT」を選び、PAT を貼り付けて「登録する」を押す。

PAT を登録しなければ、Box の中から `github.com` には届かない。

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
2. 出力の `KeyValueStoreArn` を使い、セッションに署名する鍵を作る。鍵の値は表示されない。
   ```sh
   (cd edge/app && npm install)
   node edge/setup-key.mjs <KeyValueStoreArn>
   ```
3. 出力の `Url` を、利用者に渡す。

作業環境を持たない閲覧だけの利用者（デモを見せるリーダーなど）は、`-c viewers=<名前>[,<名前>...]` で足す。閲覧だけの利用者は、ログインしてトップページと紹介ページ（`/about/`）を見られる。開発環境と鍵の登録は使えない。パスワードは、下の手順で同じように決める。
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
入口の画面（起動待ち、鍵の登録、ログアウトなど）の見た目は [ui.mjs](app/ui.mjs) にある。マスコットのヤモリの絵（SVG）、配色（ライトとダーク）、共通の枠を、ここでまとめて変える。外部のフォントや画像は読まない（画面の CSP が許さない）。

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
- CloudFront の関数が、署名付きのクッキーで利用者を決める。そのうえで、KVS から本人の MicroVM の行き先と入口のトークンを引き、要求に付けて中継する。クッキーのない要求は、MicroVM に届かない。
- 起動とトークンの更新は、SQS（FIFO）とワーカーの Lambda が行う。トークンは 45 分ごとに発行し直す。作業環境が止まると、KVS の行を消す。
- ワーカーは、操作用のロールを、利用者名を SourceIdentity にして引き受ける。CloudTrail では、`RunMicrovm` などを利用者ごとに辿れる。
- 作業環境が予定外に終わると、KVS の行は次の更新まで残る。そのとき中継が 5xx になるので、CloudFront のエラー応答で `/_gekko16/unavailable` を返し、起動待ちの画面へ送る。
- 秘密の格納は、画面の Lambda が、本人の ID トークンを Cognito の ID プールで資格情報に換えて行う。暗号化は専用の KMS の鍵（`alias/gekko16-secrets`）で、本人の実行ロールだけが復号できる。管理者が読むには鍵のポリシーの書き換えが要り、CloudTrail に残る（[設計書 5-5](../docs/design.md#5-5-推論の契約はclaude-code-が対応するものから選べる)）。
- 鍵を作る前に格納した秘密は、AWS 管理の鍵のままである。利用者に、設定の画面で格納し直してもらう。
- VS Code には、ビルドのときに手を入れている。workspace trust の確認を切り、Marketplace の URL を空にしている。VS Code の版を上げると、手直しが効かなくなりうる。ビルドは、書き換えた箇所の数が合わなければ止まる（[設計書 5-2](../docs/design.md#5-2-ui-は公式のブラウザ版-vs-code-を第一候補にしライセンスの確認を条件にする)）。
- ログは、`/gekko16/edge/web`、`/gekko16/edge/worker`、CloudFront のアクセスログ（S3）にある。
