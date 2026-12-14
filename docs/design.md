# gekko_16 は、1 人 1 台の Lambda MicroVM の中で、Claude Code を Strands Box に閉じ込めて動かす（設計書）

**この文書の読み手:** gekko_16 を作る人と、設計をレビューする人。AWS の IAM と VPC は分かるが、Lambda MicroVMs と Strands Box には詳しくない人を想定する。何を誰のために作るかは [PRFAQ](prfaq.md) にあり、この文書はその実現の方式を書く。PoC は、本番前の小規模な検証を指す。

## 要旨
- **解くこと:** AI エージェントを使う開発で、誰が何をしたかを記録し、許可しない宛先への通信を止める。開発者は、いつもの VS Code と Claude Code を使える。
- **採る方式:** 開発者 1 人に Lambda MicroVM を 1 台割り当て、中でブラウザ版の VS Code を動かす。開発者はブラウザだけで、CloudFront の入口からログインして入る。Claude Code は Strands Box の中で動かし、通信を 1 件ずつ許可・拒否する。
- **主な判断:** 置いただけでかかる費用を、出口の公開 IP 1 つに抑える。常時動くサーバーや専用の基盤を持たない（[代替案とトレードオフ](#6-代替案とトレードオフ)）。
- **リスク:** Box はプレビュー版で、Lambda MicroVMs の中では追加の OS 権限 `ALL` を付けたときだけ動く。仕様が変わって動かなくなれば、1 人 1 台の EC2 に切り替える。作業環境の起動は、CloudTrail のデータイベントを有効にしたときだけ辿れる。

## 1. 背景と範囲
コーディングエージェントは、開発者の権限でコマンドを実行し、外部と通信する。エージェントが読んだファイルや Web ページに仕込まれた指示で、秘密情報が外へ送られうる。Claude Code の公式文書も、権限確認を省く設定では、届く範囲のものを攻撃者に持ち出されうると警告している（[Development containers](https://code.claude.com/docs/en/devcontainer)）。

この設計は、プロジェクトのチームが AI エージェントで開発する環境を、AWS 上に作る範囲を扱う。使う主な部品は次の 2 つである。

- **Lambda MicroVMs:** Firecracker（AWS の軽量な仮想化技術）の VM を、API で起動する基盤。2026 年 6 月に出た（[What's New](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-lambda-microvms/)）。
- **Strands Box:** エージェントの各操作をポリシーで許可・拒否する OSS のサンドボックス。プレビュー版である（[Strands Box](https://github.com/strands-agents/box)）。

## 2. 目標と非目標
**目標:**
- **記録:** AWS の操作、モデル呼び出し、エージェントの通信を、利用者まで辿れる。
- **遮断:** プロジェクトが許可しない宛先への、エージェントの通信を止める。
- **隔離:** エージェントが環境を壊しても、ほかの利用者と AWS アカウントに及ばない。
- **認証:** 社内の ID で入り、自分の環境にだけ入れる。
- **開発体験:** VS Code と Claude Code を使える。コーディングの大半はエージェントが担う前提で、UI はブラウザで足りる。
- **イミュータブル:** 承認したイメージだけが動き、新しく起動すると初期状態から始まる。MicroVM のイメージは、Dockerfile から作る版付きの成果物である（[What's New](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-lambda-microvms/)）。新しく起動すると、イメージを作ったときのスナップショットから始まる（AWS の Lambda MicroVMs ガイドによる）。再開した場合は前回の状態が残るが、最長 8 時間で破棄される。作業ディレクトリだけは EFS に置き、MicroVM が破棄されても残す（[5-7](#5-7-作業ディレクトリはアカウントごとの-efs-の領域に置き8-時間を超えて残す)）。
- **小ささ:** 常時動くサーバーや専用の基盤を持たず、置いただけでかかる費用を最小にする。

**非目標:**
- **IP アドレスを直接指定した通信まで止めること:** Box の外の通信は名前解決の段階で止め、IP を直接指定した通信までは止めない。止めるには Network Firewall が要り、固定費がかかるため（[7 節](#7-横断的な関心事)）。
- **人が指示を出して任せる自律実行:** 対話型の開発を先に作る。自律実行は AgentCore Runtime と Box で後から足す（[9 節](#9-移行と展開)）。
- **数十人を超える規模の運用:** 入口と出口を厚くする必要があり、別の設計になる（[9 節](#9-移行と展開)）。

## 3. 方式の概要
開発者は、ブラウザで入口の URL を開き、ログインして、自分専用の MicroVM に入る。PC に入れるものはない。入口は CloudFront で、本人の MicroVM にだけ、入口のトークンを付けて中継する。MicroVM の中では、ブラウザ版の VS Code が動く。Claude Code は Box の中で動き、外への通信は Box のゲートウェイが判定してから、VPC を通って出る。推論の認証情報は、Box の外のゲートウェイだけが持つ。

![構成の全体図。入口、MicroVM の中の構成、通信の出口、ログを示す](figures/architecture.svg)

図のアイコンは、AWS Architecture Icons（2026 年 7 月版）を使った（[AWS Architecture Icons](https://aws.amazon.com/architecture/icons/)）。

### MicroVM の中で、人の領分と AI の囲いを分ける
この節の「Box の外」は、Strands Box の囲い（サンドボックス）の外を指す。信頼の境界は、囲いの内と外の間に引く。囲いの外は利用者本人の領分なので、本人の GitHub のトークンが見えてよい。全員で共有する実行ロールの資格情報は、門番だけが使う。囲いの中の AI には、本物の資格情報を見せない。門番（Box のゲートウェイ）は Strands Box の部品だが、囲いの外で動く。

![MicroVM の中の、人の領分と AI の囲い。VS Code は囲いの外、Claude Code は囲いの中にある。AI の通信は門番を通り、人の通信は門番を通らない。どちらも出口を通って外へ出る](figures/boundaries.svg)

MicroVM の中の 3 つの場所は、次の役割を持つ。

- **Box の外（人の領分）:** ブラウザ版の VS Code、統合ターミナル、人が打つコマンド（git を含む）。OS の利用者 dev で動く。人の通信は、門番を通らずに出口へ向かう。
- **門番:** 囲いの外、Box の境目にいて、AI の通信を 1 件ずつ判定する。OS の利用者 agent で動く。許した要求にだけ、署名や認証を付けて出口へ送る（[5-4](#5-4-エージェントの通信はbox-のゲートウェイで-1-件ずつ判定する)）。
- **囲いの中:** Claude Code だけが動く。VS Code の Claude Code 拡張が、ラッパー `box-claude` で本体を囲いの中に起動し、標準入出力でやりとりする。Box ごと agent で動く。ターミナルからは `box-claude` で起動する（[5-3](#5-3-claude-code-は-box-の中でだけ動かす)）。

どちらの通信も、最後は MicroVM の出口（VPC と DNS Firewall）を通る。このため、門番を通らない人の通信も、名前解決できるのは許可したドメインだけになる。IP を直接指定した通信は止めない（[2 節](#2-目標と非目標)）。人の通信は Box の記録に残らない。人の GitHub の操作は、トークンの受け取りが仲介の記録に残る。

場所ごとの、値の見え方と使い方は次のとおりである。

| 値 | 人（Box の外） | 門番 | AI（囲いの中） |
|---|---|---|---|
| 実行ロールの資格情報 | 見えない。dev から IMDS（MicroVM のメタデータのサービス。実行ロールの資格情報を返す）への通信を止める | 使う。Bedrock、Box のログ（CloudWatch Logs）、GitHub MCP の中継への要求に署名する | 見えない。Box が IMDS への通信を塞ぐ |
| GitHub のトークン | 見える。git の credential helper が、そのたびに受け取る | 今は、Claude Code の起動から終わりまで持ち、AI の github.com への要求にだけ付ける（[5-5](#5-5-推論は-bedrock-に固定しclaude-haiku-45-だけを使う)） | 見えない。環境変数には偽の値が入り、門番が要求を送るときに本物に差し替える |
| 作業のファイル | 見える | 扱わない | 見える。書けるのはプロジェクトの中だけ |

AI に GitHub で何を許すかは、門番のポリシーと、GitHub MCP の許可リストで決まる。ここで許す操作を変えても、上の表の見え方は変わらない。

この境界は、AI が囲いの外で動けないことを前提にしている。この前提は、推論に使える資格情報を門番だけが持つことで守る。AI は Bedrock でしか考えられず、Anthropic の API とログインのドメインは DNS Firewall で止めてある。このため、資格情報がなければ、囲いの外で起動した Claude Code は推論できない。残るのは、IP を直接指定して外のサーバーを経由する道だけである（[2 節](#2-目標と非目標)）。

- **人から資格情報を外す:** 人のプロセスは OS の利用者 dev で、門番は別の利用者 agent で動く。ランチャー（root）が起動のたびに nftables（Linux のパケットの規則）を入れ、dev から IMDS への通信を捨てる。dev から届かないことを確かめられなければ、VS Code を起動しない。
- **dev は別の利用者に変われない:** MicroVM の最初のプロセスには、Lambda MicroVMs が NoNewPrivs を付ける。NoNewPrivs は、プロセスとその子が新しい特権を得られなくする Linux の印である。setuid も、ファイルに付けた特権（file capabilities）も効かないので、dev は sudo も使えない。Docker も入れていない（[5-3](#5-3-claude-code-は-box-の中でだけ動かす)）。
- **agent で動かすのは 2 つのコマンドだけ:** ランチャーは、Unix ソケットで dev の依頼を受ける。agent で起動するのは、Box で Claude Code を動かすコマンドと、GitHub のトークンを受け取るコマンドだけである。つないだ相手の uid は、SO_PEERCRED（OS が教える接続元の uid）で dev に限る。Claude Code を動かすのは、作業のフォルダが /workspace の中のときだけである。プロファイルは root が持つ原本を使い、dev が書いたものは使わない。

人がターミナルで Claude Code の本体を直接実行しても、自分で書いたプロファイルで `box run` を使っても、資格情報がなく推論できなかった（[実験の記録](findings.md)）。

## 4. 構成要素
| 要素 | 役割 | 使うもの |
|---|---|---|
| 入口 | 利用者を決め、本人の MicroVM へトークンを付けて中継する | CloudFront、CloudFront Functions、KeyValueStore |
| ログインと画面 | ログイン、起動待ちの画面、GitHub との連携 | Amazon Cognito（ユーザープール）、Lambda（関数 URL） |
| 起動と更新 | 初期化、MicroVM の起動と再開、トークンの発行と更新 | SQS FIFO、Lambda、EventBridge Scheduler、DynamoDB（利用者と MicroVM の記録） |
| MicroVM | 1 人 1 台の作業環境 | Lambda MicroVMs |
| UI | ブラウザで使う VS Code | `code serve-web`（条件付き。[5-2](#5-2-ui-は公式のブラウザ版-vs-code-を第一候補にしライセンスの確認を条件にする)） |
| エージェント | Claude Code を、ポリシーの下で動かす | Strands Box |
| 出口 | VPC を通し、名前解決でも絞る | VPC_EGRESS コネクタ（AWS 管理の公開 IP）、DNS Firewall |
| 作業領域 | 8 時間を超えて残る作業ディレクトリ | Amazon EFS（初期化のときに作る、アカウントごとのアクセスポイント） |
| Git | ソースコードの置き場所 | GitHub |
| 推論 | Claude Code のモデルを、会社の AWS アカウントで呼ぶ | Amazon Bedrock（Claude Haiku 4.5） |
| GitHub の連携 | 利用者ごとの GitHub のトークンを置き、本人の作業環境にだけ渡す | AgentCore Identity（トークンボールト）、GitHub App、Lambda（仲介） |
| 記録 | 判定、AWS の操作、モデル呼び出し | CloudWatch Logs、CloudTrail、Bedrock の呼び出しログ |

## 5. インターフェースとデータ
### 5-1. 入口は、IAM で発行する短命のトークンで守る
MicroVM の URL へ届くには、IAM で発行する認証トークンが要る。トークンは、通すポートを指定して発行し、有効期限は最長 60 分である（[CreateMicrovmAuthToken](https://docs.aws.amazon.com/lambda/latest/microvm-api/API_CreateMicrovmAuthToken.html)）。このため、URL を知られただけでは入られない。

ただし、このトークンは、MicroVM へのすべての HTTP 要求のヘッダー（`X-aws-proxy-auth`）に付ける必要がある。ブラウザは、開いたページが出す要求に、自分でヘッダーを足せない。このため、ブラウザから MicroVM の URL を直接開いても入れない。

そこで、CloudFront を入口に置き、ヘッダーを付ける役を CloudFront Functions に持たせる。開発者の PC には何も入れない。実験 6 で、2 人がブラウザだけで別々の作業環境を使えた（[実験の記録](findings.md)）。

![入口の仕組み。CloudFront が、画面の Lambda、CloudFront Functions、S3 に要求を分け、ワーカーが MicroVM の起動とトークンの発行を受け持つ](figures/entry.svg)

1. **利用者を決める:** 関数は、セッションのクッキーだけで利用者を決める。クッキーには推測できない乱数（セッション ID）だけが入り、関数はそのハッシュで KVS のセッションの行を引く。URL や本文の値は使わない。クッキーがないか、KVS に行がなければ、ログインの画面へ送る。どちらの場合も、要求は MicroVM に届かない。
2. **行き先を取り出す:** 関数は、CloudFront の KeyValueStore（KVS）から、本人の MicroVM のエンドポイントと入口のトークンを取り出す。要求の行き先を本人の MicroVM に差し替え、トークンのヘッダーを付けて中継する。利用者が送った同じ名前のヘッダーは捨てる。
3. **ログインする:** CloudFront は、`/code/*`（VS Code）だけを関数に通して MicroVM へ中継する。トップページの `/` と `/_gekko16/*` は、画面の Lambda の関数 URL に送る。紹介ページの `/about/*` は、セッションを確かめずに S3 の静的なページを返す（関数は URL に index.html を足すだけ）。紹介ページは公開で、ログインは要らない。VS Code は serve-web の `--server-base-path` で `/code/` に置く。Lambda は、Amazon Cognito のログイン（認可コードと PKCE。クライアントの秘密を持つコンフィデンシャルクライアント）を済ませ、クッキーを発行する。Cognito のトークンはブラウザに渡さず、利用者名を取り出したら捨てる（[認証と認可の方式](auth.md#画面の-lambda-は-bff-でトークンをブラウザに渡さない)）。クッキーの期限は、MicroVM の最長と同じ 8 時間にする。セッションは 1 人 1 つで、新しくログインすると前のセッションは使えなくなり、前のブラウザには「別のブラウザでログインした」と知らせる。ログアウトでも行を消すので、控えたクッキーはその場で使えなくなる。KVS の書き込みがエッジに届くまで数秒から 1 分ほどかかるので、ログインの直後は、起動待ちの画面で `/code/` が通るまで試してから移る（[認証と認可の方式](auth.md#画面の-lambda-は-bff-でトークンをブラウザに渡さない)）。
4. **起動する:** KVS に行き先がなければ、起動待ちの画面を出す。画面の Lambda は、SQS FIFO に起動の指示を入れるだけである。ワーカーの Lambda が、MicroVM を起動または再開し、入口のトークンを発行して KVS に書く。同じ利用者の指示は順に処理されるので、タブを 2 つ開いても 1 台しか起動しない。タブを閉じても、起動は最後まで進む。
5. **更新する:** 入口のトークンは最長 60 分なので、ワーカーが 45 分ごとに発行し直す。EventBridge Scheduler の 1 回だけの予約で、次の更新を入れる。期限が切れても、つながっている WebSocket は切れない。
6. **片付ける:** MicroVM の状態の変化は、EventBridge に通知されない。そこで、ワーカーが予約のたびに状態を問い合わせ、一時停止か終了していれば、KVS の行を消して予約をやめる。動いている MicroVM がなければ、予約も書き込みも起きない。
7. **終了に追いつく:** MicroVM が予定外に終わると、次の予約までの最長 45 分、KVS に古い行き先が残り、中継が 5xx になる。CloudFront のカスタムエラー応答で、5xx のときは起動待ちの画面へ送る。ワーカーは終了を見て、新しい MicroVM を起動する。

割り当て、更新と解除、終了からの復旧の流れは、次の 3 つの図のとおりである。

![作業環境の割り当ての流れ。行き先がなければ起動待ちの画面へ送り、ワーカーが MicroVM を再開か起動して、行き先とトークンを KVS に書く](figures/seq-assign.svg)

![トークンの更新と割り当ての解除の流れ。ワーカーが 45 分ごとに状態を問い合わせ、動いていればトークンを発行し直し、止まっていれば KVS の行を消す](figures/seq-refresh.svg)

![終了した作業環境からの復旧の流れ。古い行き先への中継が 5xx になると、エラーのページが起動待ちの画面を開き直させ、ワーカーが新しく起動する](figures/seq-recover.svg)

起動待ちの時間は、通常 1 分ほどである。ワーカーは 10 秒以内に KVS へ書き終えるが、KVS の変更が CloudFront の拠点に届くまでの時間がばらつく（[実験の記録](findings.md)）。

中継のとき、ブラウザが見ている元の `Host` を `X-Forwarded-Host` で渡す。VS Code のサーバーは、この値から、ブラウザが WebSocket をつなぐ先を決める。元の値を渡さないと、ブラウザが入口を通らずにエンドポイントへつなごうとして失敗する（実験 4）。

認可は IAM で決める。MicroVM の起動、トークンの発行、実行ロールを渡すことは、ワーカーにだけ許す。ワーカーは操作用のロールを、利用者名を SourceIdentity にして引き受けるので、CloudTrail で利用者ごとに辿れる。作業環境を持てるのは、Cognito のグループ `workspace` の人だけである。

利用者は、管理者が [edge/admin-user.mjs](../edge/admin-user.mjs) で登録する。デプロイは要らない。Cognito が仮のパスワードを招待メールで送り、利用者は初回のログインでパスワードを決める。続けて、トップページのボタンで作業環境を初期化する。ワーカーが本人のアクセスポイントを作り、DynamoDB の表 `gekko16-users` に状態を書く。初期化に失敗したら画面に出し、利用者が押し直す。

### 5-2. UI は公式のブラウザ版 VS Code を第一候補にし、ライセンスの確認を条件にする
第一候補は、Microsoft 公式の VS Code CLI に入っている `code serve-web` である。本家と同じ VS Code で、Marketplace の拡張機能を、イメージに入れて使える。入口を通して、ブラウザ版の VS Code が開き、ターミナルも動いた（[実験の記録](findings.md)）。

採用の条件は、ライセンスの確認である。VS Code Server のライセンスには、次の 2 つが並んでいる（[ライセンス](https://code.visualstudio.com/license/server)）。

- **認めていること:** 社内ネットワークの機器に、自社アプリの設計・開発・試験のために配置すること。
- **禁じていること:** ソフトウェアをホストすること、ほかの人が使えるように提供すること。

公式の FAQ も、サービスとしてのホストは認めず、1 つのサーバーは 1 人が使う前提だとしている（[VS Code Server](https://code.visualstudio.com/docs/remote/vscode-server)）。1 人 1 台は FAQ の前提に合う。ただし、AWS 上の MicroVM が「社内ネットワークの機器」に当たるかは、条文だけでは判断できない。法務に確かめ、認められない場合は code-server（Coder 社の OSS、MIT ライセンス）に切り替える。code-server の拡張機能は、Open VSX から入れる。

`code serve-web` は、最初の接続のときにサーバーの本体を Microsoft から取得する。そこで、イメージのビルドのときに一度起動して取得させ、拡張機能もそのサーバーに入れておく。版は commit で固定する。実行中は Microsoft のドメインを DNS Firewall で許可しないが、VS Code は動いた（[実験の記録](findings.md)）。`serve-web` 自身の接続トークンは使わず（`--without-connection-token`）、入口は MicroVM の認証トークンで守る。

VS Code には、ビルドのときに 2 つの手直しを入れる（[実験の記録](findings.md)）。

- **workspace trust を切る:** フォルダを信頼するかの確認を出さない。`serve-web` には切る引数がないので、サーバーの起動行に `--disable-workspace-trust` を足す。
- **Marketplace の参照を空にする:** 実行中は Marketplace に届かないので、拡張の Update のボタンを押しても失敗する。サーバーの `product.json` と、サーバーとブラウザに埋め込まれた設定の両方で、Marketplace の URL を空にする。ボタンは出なくなる。

拡張は、イメージで更新する。Marketplace から版と SHA-256 を取るスクリプト（`image/build/bump-claude-code.mjs`）で版を上げ、イメージを作り直す。

手直しは、VS Code の版を上げると効かなくなりうる。ビルドは、書き換えた箇所の数が合わなければ止まるので、気づかずに配ることはない。

### 5-3. Claude Code は Box の中でだけ動かす
Claude Code は、VS Code の統合ターミナルで `box-claude` として使う。ランチャーが agent で Box を起動し、その中で本体を動かす（[3 節](#microvm-の中で人の領分と-ai-の囲いを分ける)）。

Claude Code の VS Code 拡張（チャット欄と差分の表示）も、本体を Box の中で動かして使える。拡張には、本体を起動するコマンドを差し替える設定 `claudeProcessWrapper` がある（[VS Code の設定](https://code.claude.com/docs/en/vs-code-settings)）。ここにラッパー（`box-claude`）を指定する。ラッパーは、拡張が渡す本体のパスを捨て、`box run` で Box の中の本体を起動する。ブラウザ版の VS Code で、拡張のチャット欄が応答し、本体が Box の中で動いた。`box run` は、拡張と本体の間の標準入出力をそのまま中継した（[実験の記録](findings.md)）。

`claudeProcessWrapper` は、利用者が変えられない Machine の設定としてイメージに焼き込む。設定を外して拡張を使うと、本体が Box の外で起動し、資格情報がないので応答できない。利用者が迷わないよう、設定を固定する。チャット欄から頼んだファイルの書き込みは、本体が Box の中で行った。プロジェクトの外への書き込みは、Box のファイルシステムが読み取り専用のため失敗した（[実験の記録](findings.md)）。

Box は、自分以外のユーザーが持つプロファイルを読まない。そこで、root が持つ原本をイメージに置き、ラッパーが実行のたびに agent のフォルダへ写して使う。dev は agent のフォルダに書けない。利用者が `box run` を直接使っても、dev には資格情報がないので推論できない（[3 節](#microvm-の中で人の領分と-ai-の囲いを分ける)）。

拡張は、認証情報がないと判断すると、サインインの画面とリンクを出す。これを避けるため、次の 3 つを組み合わせる。

- **画面を出さない:** イメージの VS Code の Machine の設定に、`claudeCode.disableLoginPrompt: true` を入れる（[VS Code の設定](https://code.claude.com/docs/en/vs-code-settings)）。serve-web の環境には、`CLAUDE_CODE_SKIP_AUTH_LOGIN=1` も入れる。拡張のコードが読む環境変数で、公式の文書にはない。
- **認証は Box の外で付ける:** 推論は Bedrock で、Box の外のゲートウェイが実行ロールで署名する。Box の中のエージェントは資格情報を持たない（[5-5](#5-5-推論は-bedrock-に固定しclaude-haiku-45-だけを使う)）。
- **ログインを完了させない:** ログインの画面のドメインは、Box の許可リストにも DNS Firewall にも入れない。設定を外してリンクを押しても、本物の資格情報は MicroVM に入らない。

claude.ai のプランのトークンで動かしていたときに、拡張はログインの画面を出さずに応答した（[実験の記録](findings.md)）。2 つの設定のどちらが効いたかは、切り分けていない。

アプリの動作の確認は、人がコンテナを使わずに確かめるときは作業環境の中で行い、AI に任せるときは作業環境の外の検証の環境を使う。Box の中の AI は、サーバーを立てられず、人が端末で立てたサーバーにも、127.0.0.1 への接続が届かない（[実験の記録](findings.md)）。

作業環境には Docker を入れない。`docker` グループの利用者は、特権のコンテナでホストを丸ごと扱え、root になれる。dev が root になれると、IMDS の規則を外して資格情報を取れる。rootless の Docker は、NoNewPrivs のために uid の割り当て（newuidmap）が効かず、動かなかった（[実験の記録](findings.md)）。人がアプリを依存のサービスと一緒に動かして確かめる場所は、未決である（[10 節](#10-未決事項)）。

AI に動作の確認まで任せる場合は、作業環境の外の検証の環境を使う。検証の環境の仕組みは未決である（[10 節](#10-未決事項)）。

### 5-4. エージェントの通信は、Box のゲートウェイで 1 件ずつ判定する
Box は、エージェントを Linux の名前空間と seccomp で囲む。外への通信は、Box のゲートウェイを通る。ゲートウェイは、`box.toml`（Box の設定ファイル）の `[egress.*]` に書いた宛先と、ポリシー（Dogwood という言語で書く `policy.dw`）に照らして、通信を 1 件ずつ許可・拒否する（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。ポリシーは既定で拒否で、`forbid` が `permit` に勝つ（[policy](https://github.com/strands-agents/box/blob/main/docs/user/policy.md)）。

| 設定 | 内容 |
|---|---|
| 宛先 | 推論先（5-5）、GitHub、パッケージの置き場所など、プロジェクトが許可するものだけを書く |
| 認証情報 | 推論の認証情報と GitHub のトークンは、ゲートウェイが Box の外で付ける。エージェントには偽の値だけが見える |
| メタデータ | IMDS（169.254.169.254）への通信を `forbid` で禁じる |
| 移行 | 試行中は `log_only` で判定だけを記録し、誤検知を減らしてから `enforce` に切り替える |
| そろえ方 | プロファイルと pack（Box の設定とポリシーをまとめた部品）を Git で管理し、MicroVM のイメージに焼き込む |

許可と拒否の流れは、次の図のとおりである。

![AI の通信を 1 件ずつ判定する流れ。許可した要求には、ゲートウェイが本物の認証情報を付けて送り、許可していない要求は止める。判定はどちらも記録する](figures/seq-egress.svg)

IMDS を禁じるのは、MicroVM の実行ロールの一時的な資格情報が、IMDSv2 で MicroVM の中に見えるからである（[実験の記録](findings.md)）。Box の外のゲートウェイはこの資格情報で Bedrock に署名し、Box の中のエージェントからは IMDS を塞ぐ。gekko_15（社内の過去の試作。AgentCore Runtime と Box でエージェントを動かした）でも、同じ形（`aws-metadata-block.dw`）で塞いだ。

Box の外にも、出口の制限を 1 つ置く。MicroVM は、既定ではインターネットへ自由に出られる。VPC_EGRESS コネクタで自分の VPC に通す。NAT ゲートウェイは置かず、コネクタに AWS 管理の公開 IPv4 アドレスを付けて外に出す（`ElasticIpConfiguration: ServiceManaged`。AWS の Lambda MicroVMs ガイドによる）。そのうえで、Route 53 Resolver DNS Firewall で、許可したドメインしか名前解決できないようにする（[DNS Firewall](https://docs.aws.amazon.com/vpc/latest/userguide/resolver-dns-firewall.html)）。DNS Firewall は、MicroVM の名前解決に効いた（[実験の記録](findings.md)）。コネクタのセキュリティグループでは、受信のルールを置かず、出口のポートを 443 と、EFS への 2049 に絞る。Box の判定を通らない経路（VS Code の拡張、人が打つコマンド）でも、名前解決を経る通信はこれで止まる。

### 5-5. 推論は Bedrock に固定し、Claude Haiku 4.5 だけを使う
推論は Amazon Bedrock に固定する。Claude Code は Bedrock のモデルを呼び（`CLAUDE_CODE_USE_BEDROCK=1`）、Box の外のゲートウェイが、MicroVM の実行ロールで各要求に署名する。Box には、この形の pack（`@box/bedrock`、`sign-in = "aws"`）がある。Box の中のエージェントは資格情報を持たないので、利用者が Claude の鍵を発行して登録する手順もない。理由は次の 3 つである。

- **鍵がない:** Claude の鍵を、利用者が発行し、預け、更新する必要がない。漏れる鍵もない。
- **記録と統制が AWS の中で閉じる:** モデルの呼び出しを IAM で許す。Bedrock の呼び出しログには、実行ロールのセッション名（MicroVM の ID）が残る（[5-6](#5-6-記録は-4-つのログを利用者に結び付けて集める)）。
- **契約がまとまる:** 費用は会社の AWS アカウントに付く。開発者ごとに Claude の契約を用意しなくてよい。

モデルは、費用を抑えるため Claude Haiku 4.5 だけにする。日本国内（東京と大阪）だけで推論する推論プロファイル `jp.anthropic.claude-haiku-4-5-20251001-v1:0` を使う。守りは次の 2 段である。

- **既定のモデル:** ラッパーが、`ANTHROPIC_MODEL` と、`/model` で選べる 3 つの既定（`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL`）を、すべてこのプロファイルにする。どれを選んでも Haiku で応答する。
- **IAM:** 実行ロールは、このプロファイルと、その裏の基盤モデル（条件 `bedrock:InferenceProfileArn` でこのプロファイル経由に限る）だけを呼べる。利用者が環境変数を変えて Sonnet や Opus を指定しても、Bedrock が拒否する。

Bedrock の宛先（`bedrock-runtime.ap-northeast-1.amazonaws.com`）は、DNS Firewall で許可済みの `*.amazonaws.com` に含まれる。Claude Code が送る利用統計は、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` で止め、宛先を増やさない。この設定がない実験では、本体が外部のテレメトリの宛先へ送ろうとし、Box が拒否した（[実験の記録](findings.md)）。

Anthropic のモデルを Bedrock で初めて使うときは、アカウントで利用の申請と、Marketplace の利用契約が要る。どちらも、アカウントで 1 回だけ行う。Claude の 5 系（Haiku 5.5 など）は、2026 年 12 月の時点で、このアカウントでは利用契約を結べず（`agreementAvailability` が `NOT_AVAILABLE`）、呼び出しも拒否された。東京のほか、米国、欧州、シドニー、大阪でも同じだった。このため、これまで利用実績のある Haiku 4.5 を使う。5 系を使うには、AWS への問い合わせが要る。

#### GitHub のトークンは、ボタン 1 つの連携で得て、AgentCore Identity に置く
利用者は鍵を発行しない。入口の設定の画面で「GitHub と連携する」を押し、GitHub の画面で許可するだけで済む。この連携は、OAuth の認可コードフロー（ユーザーが同意する 3-legged OAuth。以下 3LO）である。GitHub 側には GitHub App を 1 つ作り、利用者の認可でユーザートークンを得る。トークンは Amazon Bedrock AgentCore Identity のトークンボールトに置く（[AgentCore Identity](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity.html)）。理由は次の 3 つである。

- **鍵を手で扱わない:** 発行、貼り付け、更新の手順がなく、鍵を取り違える余地もない。
- **短命で範囲が狭い:** GitHub App のユーザートークンは 8 時間で切れ、ボールトが更新する。触れるのは、App をインストールしたリポジトリだけである。
- **GitHub 側で止められる:** 利用者は、GitHub の設定（Applications）で許可を取り消せる。

連携と取り出しの流れは、次の図のとおりである。

![GitHub との連携と、トークンの取り出しの流れ。画面の Lambda がクッキーの本人として連携を始めて完了させ、仲介の Lambda が呼び出し元の MicroVM の本人の分だけを返す](figures/seq-github-link.svg)

トークンを読み書きできるのは、利用者を確かに決められる 2 つの Lambda だけにする。AgentCore Identity の `GetWorkloadAccessTokenForUserId` は、渡された利用者の ID を検証しない（[AWS 管理ポリシーの注意](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-iam-awsmanpol.html)）。この権限を作業環境の実行ロールに与えると、alice の環境から bob を名乗れてしまう。そこで、利用者を次の 2 か所だけで決める。ボールトの中では、どちらも `gekko16-<sub>` という同じ ID を使う。sub は Cognito のアカウントごとの ID で、同じ名前で登録し直した別の人には届かない。

- **連携（画面の Lambda）:** 署名付きのセッションのクッキーで利用者を決め、認可を始め、GitHub から戻ったときに完了させる（`CompleteResourceTokenAuth`）。始めた人と完了させる人が違えば、AgentCore Identity が拒否する。
- **取り出し（仲介の Lambda）:** IAM 認証の関数 URL で受ける。呼び出し元の ARN のセッション名から MicroVM の ID を取り、ワーカーが書いた記録（表 `gekko16-microvms`）で利用者を決める。要求の本文は見ない。自前の Lambda をこの形にそろえる方針と、ほかの呼び出し先の扱いは、[認証と認可の方式](auth.md) にある。

作業環境の実行ロールに許すのは、仲介を呼ぶことだけである。AgentCore Identity の API と、GitHub App のシークレットは、ポリシーシミュレーターで拒否されることを確かめた（[実験の記録](findings.md)）。作業環境の中では、2 つの経路が仲介からトークンを受け取る。

- **Claude Code（Box の中）:** ラッパーが Box を起動するたびに受け取り、`box run` の環境にだけ渡す。ゲートウェイが github.com への要求にだけ本物を付け、エージェントには偽の値が見える（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。連携していなければ、github.com への経路を消して起動し、連携の画面の URL を利用者に伝えるよう Claude Code に指示する。
- **ターミナルの git（Box の外）:** git の credential helper が、github.com の認証を求められるたびに受け取る。dev は仲介を直接は呼べないので、helper がランチャーの口に頼み、agent が仲介から受け取って返す。保存はしない。使うのは利用者自身の git だけで、Box の中のエージェントは helper にも仲介にも届かない。

ディスクにはトークンを書かない。イメージのビルドのときにも読まない。ビルドのときの状態はスナップショットになり、同じイメージから起動する全員に配られるからである。

この方式では、2 つの保証を手放す。

- **管理者も読めない:** PAT を専用の KMS の鍵で守っていた方式では、管理者も読めなかった。AgentCore Identity の権限を持つ管理者は、利用者の ID を指定してトークンを取り出せる見込みである（推定。未確認）。代わりに、トークンは短命で範囲が狭く、GitHub 側で取り消せる。
- **1 つのトークンが Box の起動時に固定される:** Claude Code の 1 つの会話を 8 時間より長く続けると、トークンの期限が切れて GitHub に届かなくなる（推定）。新しい会話を始めれば、新しいトークンを受け取る。

App をインストールしていないリポジトリは、public でも、ターミナルの git で clone できない。トークンを付けると、GitHub が 403 を返すからである（[実験の記録](findings.md)）。トークンを付けずに試し直すかは未決である（[10 節](#10-未決事項)）。

### 5-6. 記録は 4 つのログを、利用者に結び付けて集める
「誰が何をしたか」を辿るため、MicroVM の ID と利用者の対応をワーカーが記録し、Box のログストリーム名に利用者名と sub を入れる。実行ロールは全員で 1 つなので、AWS の記録に残る身元は MicroVM の ID までである。各ログと利用者の結び付けは、次のとおり。

| ログ | 分かること | 利用者との結び付け |
|---|---|---|
| CloudTrail | AWS API の呼び出し。MicroVM の起動とトークンの発行は、データイベントで残す | ワーカーが引き受けたロールの SourceIdentity（利用者名） |
| Box の判定記録 | 通信、Box のシェルと Python を通した操作の許可・拒否と、当たったルール。Claude Code の操作（ツールの名前と成否。プロンプトの本文は伏せ字） | ログストリーム `<利用者>/<sub>`。名前はランチャーが決め、IAM では本人の分に絞れない |
| Bedrock の呼び出しログ（設定は未実施） | 呼び出したモデル、トークン数。設定すれば入出力の本文 | `identity.arn` のセッション名（MicroVM の ID）を、ワーカーの記録と照らす |
| DNS Firewall のログ | 問い合わせたドメインと、止めたもの | 結び付かない。送信元はコネクタの ENI の IP で、コネクタを共有する MicroVM で同じになる（[実験の記録](findings.md)） |

このほかに、入口の CloudFront のアクセスログを S3 に残す。要求ごとに、時刻、パス、結果（中継したか、ログインや起動待ちの画面へ送ったか）が分かる。クッキーは残さないので、利用者名は入らない。クッキーを残すと、ログを読める人が 8 時間なりすませるからである。利用者は、CloudTrail と Box の判定記録で辿る。

MicroVM の起動（`RunMicrovm`）、入口のトークンの発行（`CreateMicrovmAuthToken`）、一時停止、再開、終了は、CloudTrail のデータイベントである。既定の管理イベントには残らず、trail で資源の型 `AWS::Lambda::MicrovmImage` のデータイベントを有効にしたときだけ残る（[Lambda MicroVMs の監視](https://docs.aws.amazon.com/lambda/latest/dg/microvms-monitoring.html)）。有効にすると、ワーカーが引き受けたロールの SourceIdentity（利用者名）つきで残った（実験 6）。届くまでには、約 5 分かかった（実験 5）。入口のトークンの値と、起動の引数の利用者名は伏せられる。どの利用者の環境かは、MicroVM の ID をワーカーの記録（表 `gekko16-microvms` と、ワーカーのログの `run`）と照らして分かる。実行ロールは、EFS とボールトに直接は届かない。本人の作業領域と GitHub のトークンは、仲介の Lambda が MicroVM の ID で本人を決めて渡す（[実験 13](findings.md#実験-132026-12-1314)）。Bedrock の呼び出しログは、呼び出し元のロールとセッション名を `identity.arn` に残す（[呼び出しログ](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)）。Box の判定記録は、`[telemetry]` に `kind = "cloudwatch_logs"` を書いて、CloudWatch Logs に直接送る。署名には MicroVM の実行ロールを使う。実行ロールは全員で共有するので、ロググループの中のどのストリームにも書ける。MicroVM の中で、この形で送れることを確かめた（[実験の記録](findings.md)）。

推論は Bedrock なので、モデル呼び出しの記録は AWS の中で完結する。Box の判定記録には、Bedrock への要求と、その許可・拒否が残る。Bedrock の呼び出しログはアカウント単位の設定で、CloudFormation の資源がない。設定の方法は未決である（[10 節](#10-未決事項)）。

MicroVM の中に残る Box の記録は、改ざん防止の監査ログではないと、Box の文書自身が書いている（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。このため、外へすぐ送る。

### 5-7. 作業ディレクトリは、アカウントごとの EFS の領域に置き、8 時間を超えて残す
MicroVM は最長 8 時間で破棄され、Lambda MicroVMs には、それを超えて残る保存領域を付ける機能がない。そこで、作業ディレクトリを Amazon EFS に置き、MicroVM の中からマウントする。追加の OS 権限 `ALL` を付けたイメージで、IAM 認証と TLS でマウントでき、一時停止と再開、作り直しをまたいで内容が残った。権限を付けないイメージでは、マウントできなかった（[実験の記録](findings.md)）。

EFS への通信は、VPC の中で閉じる。EFS には VPC の外から入る口がなく、入口はサブネットに置くマウントターゲット（私設 IP を持つ ENI）だけである（[EFS](https://docs.aws.amazon.com/efs/latest/ug/accessing-fs.html)）。MicroVM は VPC_EGRESS コネクタで VPC に入り、マウントターゲットへ NFS（TCP 2049）で接続する。公開 IP とインターネットゲートウェイは通らない。

| 設定 | 内容 |
|---|---|
| 分け方 | 初期化のときに、ワーカーがアカウントごとにアクセスポイントを作る。ルートのディレクトリを `/users/<sub>` に、POSIX の利用者を uid 1000 に固定する |
| 認可 | ファイルシステムポリシーで IAM 認可と TLS を必須にする。実行ロールには EFS の権限を与えない。マウント用のロールは、タグ `ap` と同じアクセスポイントだけを許す |
| マウント | Box の外で、起動と再開のときに、efs-utils の IAM 認証で行う。資格情報は、仲介の Lambda が本人のアクセスポイントのタグを付けてマウント用のロールを引き受け、15 分の分を渡す |
| Box との関係 | Box には、EFS 上のプロジェクトのディレクトリだけを見せる |
| 置かないもの | HOME、Claude Code の設定（`CLAUDE_CONFIG_DIR`）、Box の状態のディレクトリ（`box_dir`）、git の認証情報は、MicroVM のローカルに置く。`box_dir` には Box が中継に使う CA の秘密鍵がある。EFS に置くと、8 時間を超えて残り、バックアップにも入る |
| 名前解決 | DNS Firewall の許可リストに、ファイルシステムの名前（`fs-….efs.<リージョン>.amazonaws.com`）を加える |

残るのは作業ディレクトリだけで、環境そのものはイメージから毎回作り直す。ツールを足したいときは、各自の領域に入れず、イメージに入れて版を上げる。これで、イミュータブルな環境と、残る作業を分けられる。

残る懸念は 2 つある。

- **補助プロセスが動かない:** efs-utils の watchdog は、コンテナに systemd がないため起動しない。watchdog は TLS の接続を見張り、証明書を更新する。8 時間に近い利用でマウントが続くかは、PoC で確かめる。
- **権限が広い:** 追加の OS 権限は `ALL` しか選べず、MicroVM の中のコンテナの制限が広く緩む。利用者どうしは VM で隔てられたままだが、Box の外側の守りは薄くなる。Box もこの権限を要するので（[8 節](#8-リスクと対策)）、EFS のために新たに緩めるものはない。

## 6. 代替案とトレードオフ
| 論点 | 採る案 | 退けた案 | 退けた理由 | 採る案の欠点 |
|---|---|---|---|---|
| 動かす場所 | Lambda MicroVMs | EC2 の 1 人 1 台 | OS の更新と停止の管理が要る | 追加の OS 権限 `ALL` が要る。寿命は最長 8 時間 |
| 動かす場所 | Lambda MicroVMs | ECS 上で Box | 外側のコンテナの seccomp と AppArmor を緩める必要がある（[Box の Linux 要件](https://github.com/strands-agents/box/blob/main/docs/user/linux-requirements.md)） | 同上 |
| 動かす場所 | Lambda MicroVMs | AgentCore Runtime と Box | HTTP で呼び出して任せる基盤で、人が中に入って作業する用途に向かない | 同上 |
| 動かす場所 | Lambda MicroVMs | Coder on EKS と 4 層の防御 | EKS、Network Firewall、有償ライセンスの運用が要る | 統制は薄くなる |
| 動かす場所 | Lambda MicroVMs | 何もしない（各自の PC） | 記録と遮断が人ごとにばらつく | 作る手間がかかる |
| 作業の保存 | EFS | GitHub への push だけ | push していない変更が 8 時間で消える | 追加の OS 権限が要る |
| 作業の保存 | EFS | 一時停止の合図で S3 に同期 | 合図の持ち時間が最長 60 秒で、同期しきれない | 同上 |
| 出口 | 公開 IPv4 を 1 つ | NAT ゲートウェイ | 置いている時間ごとに課金される（米国東部で $0.045/時。[VPC の料金](https://aws.amazon.com/vpc/pricing/)） | 公開 IP の分の費用がかかる |
| 出口 | 公開 IPv4 を 1 つ | IPv6 だけ | GitHub と Bedrock の推論が IPv4 だけで、NAT64 に NAT ゲートウェイが要る | 同上 |
| 入口 | CloudFront と関数 | 開発者の PC の接続用プロキシ | PC に道具と AWS の資格情報が要る | WAF を付けないので、回数の制限がない |
| 入口 | CloudFront と関数 | EC2 のゲートウェイ | 常時動くサーバーの費用と、OS の管理が要る | 起動の待ちが 1 分ほどある |
| 入口 | CloudFront と関数 | API Gateway の WebSocket API | 要求をメッセージに分けて扱い、VS Code の HTTP と WebSocket をそのまま中継できない | 同上 |
| 入口 | 従量課金の CloudFront | 定額の Free プラン | KVS を使えない | 利用量に比例して課金される |
| 終了の検知 | カスタムエラー応答 | Lambda@Edge の origin response | us-east-1 への複製と費用が増える | 5xx のたびに、起動待ちの画面を通る |
| GitHub の鍵 | GitHub App の 3LO と AgentCore Identity | 利用者が PAT を発行して貼る（Parameter Store と専用の KMS の鍵） | 利用者が鍵を発行し、期限と範囲を自分で管理する。長命の鍵が残りやすい | 管理者がトークンを取り出せる見込み。App を入れたリポジトリにしか届かない |
| トークンの受け渡し | 仲介の Lambda が、呼び出し元のセッション名と記録で利用者を決める | 実行ロールに AgentCore Identity の権限を与える | 利用者の ID を検証しない API なので、alice の環境から bob を名乗れる | Lambda が 1 つ増える |
| 仲介の入口 | IAM 認証の関数 URL | API Gateway の HTTP API | DNS Firewall を変えずに済むが、`*.amazonaws.com` で既にどのアカウントの API にも届くので、守りは変わらない。資源が増える | DNS Firewall に `*.lambda-url.ap-northeast-1.on.aws` を足す（ホスト名がデプロイで決まるため） |
| 仲介の入口 | IAM 認証の関数 URL | Lambda の Invoke API | 関数の側で、呼び出し元が分からない | 同上 |
| UI | `code serve-web` | code-server | 本家と違い、拡張は Open VSX からに限られる | ライセンスの確認が要る |
| 人と門番の分け方 | 別の OS の利用者にし、dev から IMDS への通信を nftables で捨てる | 同じ利用者のまま、Box の外の起動を禁じる | 人は Claude Code の本体を直接起動でき、止める手段がない | root で動く依頼の口を自前で持つ。起動の仕組みが増える |
| agent で動かす手段 | ランチャーの Unix ソケット | sudo で、決まったコマンドだけを許す | NoNewPrivs のため、sudo が動かない | 依頼を確かめるコードを自前で保守する。root で動くので、確かめの誤りがそのまま穴になる |
| IMDS の規則 | dev の通信だけを捨てる | root と agent だけを通す | MicroVM の中の Lambda の中継（別の uid）も止まり、VS Code に届かなくなった | 利用者を足すと、その利用者も IMDS に届く |
| コンテナ | 作業環境に入れない | rootless の Docker | NoNewPrivs のため動かない | 人がコンテナで依存のサービスを動かせない。代わりの場所は未決（[10 節](#10-未決事項)） |
| コンテナ | 作業環境に入れない | root の Docker を `docker` グループで使う | dev が root になり、IMDS の規則を外せる | 同上 |
| 動作の確認 | 人は作業環境の中、AI は外の検証の環境 | 入口で、開発用のポートにも中継する | 外から届く対象が、VM の中で立てたサーバーすべてに広がる。パスの先頭に入口の経路が付くので、絶対パスで資源を読むアプリは壊れる | 検証の環境を、別に作って守る必要がある |
| 動作の確認 | 人は作業環境の中、AI は外の検証の環境 | 作業環境の中で、AI が確かめる | Box の中ではポートを開けず、127.0.0.1 にも届かない | 同上 |
| 実行ロール | 全員で 1 つを共有し、セッション名の MicroVM の ID と記録で利用者を決める | 利用者ごとに CDK でロールを作る | 利用者を足すたびにデプロイが要る | ロールの ARN だけでは利用者が分からない。ARN だけを受け取る相手（Gateway のインターセプター）は使えない |
| 実行ロール | 同上 | 利用者を足すときに、ロールを動的に作る | 権限の管理が CDK の外に出て、レビューを通らないロールができる | 同上 |
| 推論 | Bedrock だけ（Haiku 4.5） | Claude Code が対応する契約から選べる（claude.ai のプラン、Anthropic API） | 利用者が鍵を発行して預ける。モデル呼び出しの記録が AWS の外に出る | Haiku で足りない難しい作業は、時間がかかるか失敗しうる |

IPv6 だけの案は、2026 年 12 月に DNS を引いて確かめた。github.com と ssh.github.com、Bedrock の推論のエンドポイントは、IPv6 のアドレスを持っていなかった。Git を CodeCommit に、モデルを Anthropic API に替えれば IPv6 だけで済むが、GitHub と Bedrock の統制を手放すことになる。

AgentCore Runtime も、セッションごとに microVM で分かれる。gekko_15 では、AgentCore Runtime の中で Box が seccomp を緩めずに動いた。この結果は、Lambda MicroVMs でも Box が動く見込みの根拠になるが、確証ではない。

## 7. 横断的な関心事
- **セキュリティ:** 4 つの層で守る。VM で利用者を隔て、Box で操作を判定し、DNS Firewall で名前解決を絞り、IAM で入口、認証情報、作業領域を守る。IP を直接指定した通信は、Box の外では止まらない。
- **プライバシー:** プロンプトとモデルの入出力の本文は、既定では記録しない。Bedrock の呼び出しログで本文を残すかは、個人情報と機密情報の扱いを決めてから選ぶ。
- **可観測性:** 4 つのログを CloudWatch Logs と CloudTrail に集める（[5-6](#5-6-記録は-4-つのログを利用者に結び付けて集める)）。
- **運用:** 常時動くサーバーはない。イメージの更新は、作り直して新しい版で起動することで行う。
- **費用:** 置いただけでかかる費用は、出口の公開 IP 1 つ分だけである。費用の項目は次のとおりで、金額は PoC で利用量を測ってから出す。

| 項目 | 見積もり | 根拠 |
|---|---|---|
| MicroVM | 動いている時間に比例 | 一時停止中はコンピュートの料金が止まる（[Lambda の FAQ](https://aws.amazon.com/lambda/faqs/)） |
| MicroVM のイメージ | 版ごとの保管料 | 使わない版は消す |
| 出口の公開 IP | IP 1 つにつき時間課金（月に数ドル） | 置いただけでかかる唯一の費用。PoC は 1 つの AZ で 1 つ |
| DNS Firewall | 登録したドメイン数と問い合わせ数に比例 | 置いただけの費用はほぼない（[Route 53 の料金](https://aws.amazon.com/route53/pricing/)） |
| 推論 | Bedrock の入出力のトークン数に比例 | Haiku 4.5 だけを許す。呼び出しログで測る |
| 作業領域（EFS） | 保存した容量に比例 | マウントターゲットに固定費はない。PoC は 1 つの AZ に置く（[EFS の料金](https://aws.amazon.com/efs/pricing/)） |
| 入口（CloudFront、関数、KVS、Lambda、SQS、Cognito） | 少人数ならほぼ 0 | 関数と KVS の読み出しは月 200 万回まで無料。KVS の書き込みは 1,000 回あたり 1 ドルで、動いている MicroVM ごとに 45 分に 1 回（[CloudFront の料金](https://aws.amazon.com/cloudfront/pricing/)） |
| GitHub の連携 | トークンの要求の回数に比例 | Runtime と Gateway を通さずに使うので、AgentCore Identity のトークンの要求が課金される（[AgentCore の料金](https://aws.amazon.com/bedrock/agentcore/pricing/)）。要求は、Box の起動と git の操作のたびに起きる。App のシークレットを置く Secrets Manager は 1 つにつき月 0.40 ドル（[Secrets Manager の料金](https://aws.amazon.com/secrets-manager/pricing/)） |

## 8. リスクと対策
| リスク | 影響 | 対策 |
|---|---|---|
| Lambda MicroVMs の仕様が変わり、`ALL` の MicroVM でも Box が動かなくなる | この方式が成り立たない | 基盤イメージの版を固定し、更新のたびにプローブ（`probes/box-microvm/`）で確かめる。動かなければ EC2 の 1 人 1 台に切り替える |
| Box の仕様が変わる（プレビュー版） | 設定やポリシーが動かなくなる | 版を固定し、更新はイメージの作り直しで行う |
| Box と EFS のマウントに、追加の OS 権限（`ALL`）が要る。権限なしでは、Box は `/proc` を作れず起動しない（[実験の記録](findings.md)） | MicroVM の中の制限が緩む | 利用者どうしは VM で隔てられたまま。エージェントは Box の中に閉じ、マウントは Box の外で行う |
| Box の中でポートを開けず、127.0.0.1 にも届かない | AI は、開発サーバーやテスト用のサーバーを使った動作の確認ができない。ポートを開くテストも、Box の中では失敗する（推定） | 動作の確認は、作業環境の外の検証の環境で行う（[5-3](#5-3-claude-code-は-box-の中でだけ動かす)）。Box が制約を解消したら見直す（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)） |
| Claude Code 自身のファイル操作（Write、Read）は、ポリシーの判定外で、判定記録にも残らない | 見せたディレクトリの中は読み書きされ、その記録は Box に残らない | プロジェクトに `.env` や鍵を置かない。プロジェクトの外は、Box がエージェントに見せないことを確かめた（[実験の記録](findings.md)） |
| 社内の独自 CA を足せない（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)） | 社内の CA で署名したホストに、Box の中から届かない | Box の外で取得したものをエージェントに渡す。gekko_15 でも、この形をとった |
| IP を直接指定した通信 | Box の外では止まらない | 厳しく止める必要が出たら、Network Firewall を足す |
| 判定記録の送信の失敗 | 再送されず、記録が失われる（[テレメトリ](https://github.com/strands-agents/box/blob/main/docs/user/telemetry.md)） | 書き込みの失敗を、Box の出力で監視する |
| MicroVM の寿命（最長 8 時間） | EFS の外に置いたものが消える | 作業ディレクトリを EFS に置く。EFS がマウントできなければ、こまめに GitHub に push する運用に戻る |
| 公開 IP を持つ ENI | インターネットから届くアドレスを持つ | セキュリティグループに受信のルールを置かない |
| MicroVM の起動とトークンの発行が、CloudTrail のデータイベントでしか残らない（[実験の記録](findings.md)） | trail の設定を外すと、誰が作業環境を起動し、入口を開いたかを辿れない | trail を基盤のスタックに含め、データイベントを有効にしておく |
| 利用者が、Box を緩めたり外したりしてエージェントを動かそうとする | `box run` を直接使ったり、Claude Code の本体をターミナルから実行したりすれば、エージェントは Box の判定を受けずに動きうる | dev から IMDS に届かないので、推論できない。dev は sudo も Docker も使えず、別の利用者に変われない（[3 節](#microvm-の中で人の領分と-ai-の囲いを分ける)）。IP を直接指定して外のサーバーを経由する道は、DNS Firewall の範囲の外として残る（[2 節](#2-目標と非目標)） |
| 拡張は、1 回のチャットで本体を複数起動する | Box の実行が同時に増え、MicroVM のメモリを使う | イメージの最低メモリを 4 GB にした。PoC で使い方に応じて測る |
| DNS のログから利用者を辿れない | 名前解決の記録が、利用者に結び付かない | 利用者は、Box の判定記録と CloudTrail で辿る。DNS でも辿る必要があれば、利用者ごとにコネクタを分ける（公開 IP も利用者ごとに要る） |
| 1 つの AZ の障害 | 外に出られなくなる | PoC は 1 つの AZ で始め、本番で 2 つに増やすかを決める |
| VS Code のライセンス | 公式版を使えない | code-server に切り替えられるようにしておく |
| 入口に WAF がなく、回数の制限がない | ログインの画面やワーカーへの要求を、大量に送られうる | MicroVM には、有効なセッションのクッキーがなければ届かない。起動の指示は、利用者ごとに順に処理される。外に開くときは WAF を足す |
| ワーカーは、全員の分を扱える | ワーカーは、全員の MicroVM のトークンを発行できる | 利用者は、セッションのクッキーでだけ決める。ワーカーの操作は SourceIdentity つきで CloudTrail に残る。秘密の書き込みは、ワーカーにも画面の Lambda にも許さない |
| 失敗した指示が、その利用者の後の指示を止める | 指示は利用者ごとに順に処理されるので、失敗した指示を渡し直すまで、同じ利用者の次の指示も止まる。ほかの利用者には及ばない | 初期化の失敗は渡し直さず、画面に出して押し直させる。ほかの失敗は 15 秒後に渡し直し、3 回失敗したらデッドレターキューに移す。初期化中のまま 5 分を過ぎたら、押し直せる |
| 実行ロールを全員で共有する | 実行ロールの権限は、全員の分に及ぶ。Box のログストリームは、他人の名前のものにも書ける | EFS とボールトへは、仲介の Lambda が MicroVM の ID で本人を決めて渡す。記録を書くのはワーカーだけにする。ログストリームの名前は、Box の外のランチャーが決める |
| 管理者は、トークンを直接発行できる | 管理者の権限があれば、利用者の作業環境に入れる | CloudTrail のデータイベントで、発行した主体を辿る |
| 管理者は、鍵のポリシーを書き換えられる | 書き換えれば、誰の秘密でも復号できる | 書き換えは CloudTrail に `PutKeyPolicy` として残る。この記録を監視する |
| 管理者は、KVS に書ける | KVS にセッションの行を足せば、誰のセッションでも作れ、その利用者の作業環境に入れる | KVS にはセッション ID のハッシュだけを置くので、読むだけではクッキーを作れない。KVS への書き込みは CloudTrail に残る |
| 開いたままのタブ | VS Code の通信が続くので、MicroVM が最長の 8 時間まで止まらず、課金が続く | 使い終わったらタブを閉じるよう案内する。対策は未決（[10 節](#10-未決事項)） |
| root のランチャーが、dev の依頼を受ける | 依頼の確かめに誤りがあれば、dev が agent の権限でコマンドを動かせ、資格情報に届く | 受けるのは 2 つのコマンドだけ。つないだ相手の uid を SO_PEERCRED で確かめ、作業のフォルダを /workspace の中に限る。環境変数は引き継がない |
| 人は、GitHub のトークンを受け取れる | 人は自分のトークンで、GitHub に何でもできる | 人の領分なので許す。トークンは本人の分だけで、受け取りは仲介の記録に残る |
| タブを閉じると、VS Code のターミナルが消える | ターミナルで動かしていたプロセスが止まる。再開しても戻らない | 長く動かす処理は、`setsid` でターミナルから切り離すよう案内する。切り離したプロセスは、タブを閉じたあとも、一時停止から再開したあとも残った（[実験の記録](findings.md)） |
| VS Code に手を入れている | 版を上げると、手直しが効かなくなりうる | ビルドは、書き換えた箇所の数が合わなければ止まる（[5-2](#5-2-ui-は公式のブラウザ版-vs-code-を第一候補にしライセンスの確認を条件にする)） |
| 一時停止の途中で、MicroVM が終了した例がある（2 件） | EFS の外に置いたものが消える。入口は、次の予約まで古い行き先へ中継する | 作業ディレクトリを EFS に置く。中継が 5xx になれば、起動待ちの画面へ送り、新しい MicroVM を起動する（[5-1](#5-1-入口はiam-で発行する短命のトークンで守る)） |

## 9. 移行と展開
新しく作るため、既存からの移行はない。展開は、次の順に進める。

1. Box と EFS が Lambda MicroVM の中で動くことを確かめる。`ALL` の権限で動くことを確かめた（[実験の記録](findings.md)）。
2. 1 人分の MicroVM のイメージを作り、ブラウザで VS Code を開けることを確かめる。ブラウザだけの入口で、2 人が同時に別々の作業環境を使え、互いの資源に届かないことを確かめた（[実験の記録](findings.md)）。VS Code 拡張を Box の中で動かせること、拡張がログインの画面を出さないことを確かめた（[実験の記録](findings.md)）。Box の中から GitHub に push でき、PAT がエージェントに見えないことも確かめた。その後、PAT を GitHub App の 3LO の連携に替え、Box の中から push できることを確かめた。Box の中に偽の値しか見えないことは、3LO のトークンではまだ確かめていない。渡し方は PAT と同じである（[実験の記録](findings.md)）。
3. Box のポリシーを `log_only` で動かし、許可リストを固める。
4. 許可しない宛先への通信が止まること、4 つのログから利用者を辿れることを試験する。
5. VS Code Server のライセンスを法務に確かめ、UI を決める。
6. 1 つのプロジェクトで使い始める。

利用者が数十人を超える場合や、プロジェクトごとに統制の水準を変える場合は、構成を広げる。入口は Coder（OSS の開発環境基盤）に、出口は AWS Network Firewall のプロジェクト別の許可リストにする。人が指示を出して任せる自律実行は、AgentCore Runtime と Box で足す。

## 10. 未決事項
- **この設計の承認までに:** PoC の期間（2〜4 週間の見込み。推定）と、PoC に参加するプロジェクト。
- **実装の間に:**
  - 人がアプリを依存のサービスと一緒に動かして確かめる場所（作業環境から Docker を外したため）
  - 入口のログインに、組織の IdP（Identity Center など）をつなぐ方法
  - 入口に独自のドメインを使うか（DNS と証明書の公開が要る）
  - 開いたままのタブへの対策（MicroVM の最長の時間を短くするか、操作のない時間を MicroVM の中で測って止めるか）
  - EFS の watchdog なしで、8 時間に近い利用でマウントが続くか
  - 判定記録とデータイベントの保存期間と、読める人の範囲
  - Bedrock の呼び出しログの設定（アカウント単位で、CloudFormation の資源がない。カスタムリソースか手順書か）と、本文を残すか
  - Haiku 4.5 で足りない作業が多いときに、Sonnet を許すか
  - App を入れていないリポジトリで、ターミナルの git がトークンを付けずに試し直すか
  - GitHub MCP の経路。方針は [認証と認可の方式](auth.md#6-github-mcp-は中継の-lambda-で利用者を特定し同じボールトのトークンを使う) にあり、AgentCore Gateway を前に置けるかを試してから決める
  - PAT の方式で使っていた資源（Cognito の ID プール、専用の KMS の鍵、保存済みの PAT）を消す時期
  - 消した利用者の GitHub のトークンが、ボールトに残る。消す API と、消す時期
  - 動作を確かめる検証の環境の仕組み（CodeBuild、ECS のタスク、GitHub Actions など）。誰が起動できるか、出口の制限、記録、AI からの呼び方、確認用の画面の守り方を決める
  - VS Code の画面が出てから使えるまでの 30 秒ほどを縮める方法（使わない Agent Host を止める、ビルドの時点で拡張の実行環境まで起動しておく、など）
- **この設計の範囲外:** 人が指示を出して任せる自律実行。
