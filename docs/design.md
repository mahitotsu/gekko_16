# gekko_16 は、1 人 1 台の Lambda MicroVM の中で、Claude Code を Strands Box に閉じ込めて動かす（設計書）

**この文書の読み手:** gekko_16 を作る人と、設計をレビューする人。AWS の IAM と VPC は分かるが、Lambda MicroVMs と Strands Box には詳しくない人を想定する。何を誰のために作るかは [PRFAQ](prfaq.md) にあり、この文書はその実現の方式を書く。PoC は、本番前の小規模な検証を指す。

## 要旨
- **解くこと:** AI エージェントを使う開発で、誰が何をしたかを記録し、許可しない宛先への通信を止める。開発者は、いつもの VS Code と Claude Code を使える。
- **採る方式:** 開発者 1 人に Lambda MicroVM を 1 台割り当て、中でブラウザ版の VS Code を動かす。Claude Code は Strands Box の中で動かし、通信を 1 件ずつ許可・拒否する。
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
- **イミュータブル:** 承認したイメージだけが動き、新しく起動すると初期状態から始まる。MicroVM のイメージは、Dockerfile から作る版付きの成果物である（[What's New](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-lambda-microvms/)）。新しく起動すると、イメージを作ったときのスナップショットから始まる（AWS の Lambda MicroVMs ガイドによる）。再開した場合は前回の状態が残るが、最長 8 時間で破棄される。作業ディレクトリだけは EFS に置き、MicroVM が破棄されても残す（[5-7](#5-7-作業ディレクトリは利用者ごとの-efs-に置き8-時間を超えて残す)）。
- **小ささ:** 常時動くサーバーや専用の基盤を持たず、置いただけでかかる費用を最小にする。

**非目標:**
- **IP アドレスを直接指定した通信まで止めること:** Box の外の通信は名前解決の段階で止め、IP を直接指定した通信までは止めない。止めるには Network Firewall が要り、固定費がかかるため（[7 節](#7-横断的な関心事)）。
- **人が指示を出して任せる自律実行:** 対話型の開発を先に作る。自律実行は AgentCore Runtime と Box で後から足す（[9 節](#9-移行と展開)）。
- **数十人を超える規模の運用:** 入口と出口を厚くする必要があり、別の設計になる（[9 節](#9-移行と展開)）。

## 3. 方式の概要
開発者は、自分の PC で動かす接続用プロキシを通じて、自分専用の MicroVM に入る。MicroVM の中では、ブラウザ版の VS Code が動く。Claude Code は Box の中で動き、外への通信は Box のゲートウェイが判定してから、VPC を通って出る。推論の認証情報は、Box の外のゲートウェイだけが持つ。

![構成の全体図。入口、MicroVM の中の構成、通信の出口、ログを示す](figures/architecture.svg)

図のアイコンは、AWS Architecture Icons（2026 年 7 月版）を使った（[AWS Architecture Icons](https://aws.amazon.com/architecture/icons/)）。

## 4. 構成要素
| 要素 | 役割 | 使うもの |
|---|---|---|
| 接続用プロキシ | 開発者の PC で動き、MicroVM の起動とトークンの付与をする | AWS CLI と小さなスクリプト |
| MicroVM | 1 人 1 台の作業環境 | Lambda MicroVMs |
| UI | ブラウザで使う VS Code | `code serve-web`（条件付き。[5-2](#5-2-ui-は公式のブラウザ版-vs-code-を第一候補にしライセンスの確認を条件にする)） |
| エージェント | Claude Code を、ポリシーの下で動かす | Strands Box |
| 出口 | VPC を通し、名前解決でも絞る | VPC_EGRESS コネクタ（AWS 管理の公開 IP）、DNS Firewall |
| 作業領域 | 8 時間を超えて残る作業ディレクトリ | Amazon EFS（利用者ごとのアクセスポイント） |
| Git | ソースコードの置き場所 | GitHub |
| 推論 | Claude Code が対応する契約から選ぶ | Bedrock、claude.ai、Anthropic API |
| 記録 | 判定、AWS の操作、モデル呼び出し | CloudWatch Logs、CloudTrail、Bedrock の呼び出しログ |

## 5. インターフェースとデータ
### 5-1. 入口は、IAM で発行する短命のトークンで守る
MicroVM の URL へ届くには、IAM で発行する認証トークンが要る。トークンは、通すポートを指定して発行し、有効期限は最長 60 分である（[CreateMicrovmAuthToken](https://docs.aws.amazon.com/lambda/latest/microvm-api/API_CreateMicrovmAuthToken.html)）。このため、URL を知られただけでは入られない。

ただし、このトークンは、MicroVM へのすべての HTTP 要求のヘッダー（`X-aws-proxy-auth`）に付ける必要がある。ブラウザは、開いたページが出す要求に、自分でヘッダーを足せない。このため、ブラウザから MicroVM の URL を直接開いても入れない。

そこで、開発者の PC で接続用プロキシ（ローカルプロキシ）を動かす。接続用プロキシは、Node.js と AWS SDK で書いた 1 つのスクリプトで、実験 4 で動いた（[接続用プロキシ](../proxy/README.md)、[実験の記録](findings.md)）。役目は、`aws ssm start-session` のポート転送と同じである。

1. IAM Identity Center の SSO で入った資格情報で、本人の MicroVM を起動するか再開する。
2. トークンを発行し、期限の前に更新する。
3. ブラウザから `http://localhost:8000` への要求を受け、トークンのヘッダーを付けて MicroVM に転送する。

転送のとき、`Host` はエンドポイントの名前に書き換え、ブラウザが見ている元の `Host` を `X-Forwarded-Host` で渡す。VS Code のサーバーは、この値から、ブラウザが WebSocket をつなぐ先を決める。元の値を渡さないと、ブラウザが接続用プロキシを通らずにエンドポイントへつなごうとして失敗する（実験 4）。

認可は IAM で決める。MicroVM の起動、トークンの発行、自分用の実行ロールを渡すことを、利用者ごとに許可する。利用者ごとに渡せる実行ロールを絞る IAM の条件は、PoC で確かめる。

### 5-2. UI は公式のブラウザ版 VS Code を第一候補にし、ライセンスの確認を条件にする
第一候補は、Microsoft 公式の VS Code CLI に入っている `code serve-web` である。本家と同じ VS Code で、Marketplace の拡張機能を使える。接続用プロキシ経由で、ブラウザ版の VS Code が開き、ターミナルも動いた（[実験の記録](findings.md)）。

採用の条件は、ライセンスの確認である。VS Code Server のライセンスには、次の 2 つが並んでいる（[ライセンス](https://code.visualstudio.com/license/server)）。

- **認めていること:** 社内ネットワークの機器に、自社アプリの設計・開発・試験のために配置すること。
- **禁じていること:** ソフトウェアをホストすること、ほかの人が使えるように提供すること。

公式の FAQ も、サービスとしてのホストは認めず、1 つのサーバーは 1 人が使う前提だとしている（[VS Code Server](https://code.visualstudio.com/docs/remote/vscode-server)）。1 人 1 台は FAQ の前提に合う。ただし、AWS 上の MicroVM が「社内ネットワークの機器」に当たるかは、条文だけでは判断できない。法務に確かめ、認められない場合は code-server（Coder 社の OSS、MIT ライセンス）に切り替える。code-server の拡張機能は、Open VSX から入れる。

`code serve-web` は、最初の接続のときにサーバーの本体を Microsoft から取得する。そこで、イメージのビルドのときに一度起動して取得させ、拡張機能もそのサーバーに入れておく。版は commit で固定する。実行中は Microsoft のドメインを DNS Firewall で許可しないが、VS Code は動いた（[実験の記録](findings.md)）。`serve-web` 自身の接続トークンは使わず（`--without-connection-token`）、入口は MicroVM の認証トークンで守る。

### 5-3. Claude Code は Box の中でだけ動かす
Claude Code は、VS Code の統合ターミナルで `box run claude` として使う。これが確実に Box の中で動く方法である。

Claude Code の VS Code 拡張（チャット欄と差分の表示）も、本体を Box の中で動かして使える。拡張には、本体を起動するコマンドを差し替える設定 `claudeProcessWrapper` がある（[VS Code の設定](https://code.claude.com/docs/en/vs-code-settings)）。ここにラッパー（`box-claude`）を指定する。ラッパーは、拡張が渡す本体のパスを捨て、`box run` で Box の中の本体を起動する。ブラウザ版の VS Code で、拡張のチャット欄が応答し、本体が Box の中で動いた。`box run` は、拡張と本体の間の標準入出力をそのまま中継した（[実験の記録](findings.md)）。

`claudeProcessWrapper` は、利用者が変えられない Machine の設定としてイメージに焼き込む。設定を外して拡張を使うと、本体が Box の外で動き、ポリシーも認証情報の隠し方も効かなくなるからである。チャット欄から頼んだファイルの書き込みは、本体が Box の中で行った。プロジェクトの外への書き込みは、Box のファイルシステムが読み取り専用のため失敗した（[実験の記録](findings.md)）。

Box は、自分以外のユーザーが持つプロファイルを読まない。そこで、root が持つ原本をイメージに置き、ラッパーが実行のたびに利用者のフォルダへ写して使う。毎回上書きするので、写しを書き換えても次の実行で原本に戻る。ただし、利用者が `box run` を直接使えば、緩めたポリシーで動かせる（[8 節](#8-リスクと対策)）。

拡張は、認証情報がないと判断すると、サインインの画面とリンクを出す。これを避けるため、次の 3 つを組み合わせる。

- **画面を出さない:** イメージの VS Code の Machine の設定に、`claudeCode.disableLoginPrompt: true` を入れる（[VS Code の設定](https://code.claude.com/docs/en/vs-code-settings)）。serve-web の環境には、`CLAUDE_CODE_SKIP_AUTH_LOGIN=1` も入れる。拡張のコードが読む環境変数で、公式の文書にはない。
- **認証は環境変数で渡す:** ラッパーが、選んだ契約の認証情報を `box run` の環境に渡す。Box の中のエージェントには偽の値が見え、本物はゲートウェイが付ける（[5-5](#5-5-推論の契約はclaude-code-が対応するものから選べる)）。
- **ログインを完了させない:** ログインの画面のドメインは、Box の許可リストにも DNS Firewall にも入れない。設定を外してリンクを押しても、本物の資格情報は MicroVM に入らない。

claude.ai のプランのトークンで、拡張はログインの画面を出さずに応答した（[実験の記録](findings.md)）。2 つの設定のどちらが効いたかは、切り分けていない。

### 5-4. エージェントの通信は、Box のゲートウェイで 1 件ずつ判定する
Box は、エージェントを Linux の名前空間と seccomp で囲む。外への通信は、Box のゲートウェイを通る。ゲートウェイは、`box.toml`（Box の設定ファイル）の `[egress.*]` に書いた宛先と、ポリシー（Dogwood という言語で書く `policy.dw`）に照らして、通信を 1 件ずつ許可・拒否する（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。ポリシーは既定で拒否で、`forbid` が `permit` に勝つ（[policy](https://github.com/strands-agents/box/blob/main/docs/user/policy.md)）。

| 設定 | 内容 |
|---|---|
| 宛先 | 推論先（5-5）、GitHub、パッケージの置き場所など、プロジェクトが許可するものだけを書く |
| 認証情報 | 推論の認証情報と GitHub の PAT は、ゲートウェイが Box の外で付ける。エージェントには偽の値だけが見える |
| メタデータ | IMDS（169.254.169.254）への通信を `forbid` で禁じる |
| 移行 | 試行中は `log_only` で判定だけを記録し、誤検知を減らしてから `enforce` に切り替える |
| そろえ方 | プロファイルと pack（Box の設定とポリシーをまとめた部品）を Git で管理し、MicroVM のイメージに焼き込む |

IMDS を禁じるのは、MicroVM の実行ロールの一時的な資格情報が、IMDSv2 で MicroVM の中に見えるからである（[実験の記録](findings.md)）。Box の外のゲートウェイはこの資格情報で Bedrock に署名し、Box の中のエージェントからは IMDS を塞ぐ。gekko_15（社内の過去の試作。AgentCore Runtime と Box でエージェントを動かした）でも、同じ形（`aws-metadata-block.dw`）で塞いだ。

Box の外にも、出口の制限を 1 つ置く。MicroVM は、既定ではインターネットへ自由に出られる。VPC_EGRESS コネクタで自分の VPC に通す。NAT ゲートウェイは置かず、コネクタに AWS 管理の公開 IPv4 アドレスを付けて外に出す（`ElasticIpConfiguration: ServiceManaged`。AWS の Lambda MicroVMs ガイドによる）。そのうえで、Route 53 Resolver DNS Firewall で、許可したドメインしか名前解決できないようにする（[DNS Firewall](https://docs.aws.amazon.com/vpc/latest/userguide/resolver-dns-firewall.html)）。DNS Firewall は、MicroVM の名前解決に効いた（[実験の記録](findings.md)）。コネクタのセキュリティグループでは、受信のルールを置かず、出口のポートを 443 と、EFS への 2049 に絞る。Box の判定を通らない経路（VS Code の拡張、人が打つコマンド）でも、名前解決を経る通信はこれで止まる。

### 5-5. 推論の契約は、Claude Code が対応するものから選べる
推論の契約は、プロジェクトや開発者が、Claude Code が対応するものから選べるようにする。基準は、VS Code の Claude Code 拡張でも選べる契約である（[認証](https://code.claude.com/docs/en/authentication)、[VS Code](https://code.claude.com/docs/en/vs-code)）。どれを選んでも、エージェントは同じ Box の中で動き、同じポリシーで判定される。

| 契約 | 認証の仕方 | Box の許可リストに加える宛先 |
|---|---|---|
| claude.ai のプラン（Pro、Max、Team、Enterprise） | `claude setup-token` で発行する 1 年有効のトークン（`CLAUDE_CODE_OAUTH_TOKEN`） | `api.anthropic.com`、`platform.claude.com` |
| Anthropic API（Claude Console） | API キー（`ANTHROPIC_API_KEY`） | `api.anthropic.com` |
| Amazon Bedrock | MicroVM の実行ロール（`CLAUDE_CODE_USE_BEDROCK=1`） | `bedrock-runtime.<リージョン>.amazonaws.com` |

宛先は、Claude Code の通信の要件の文書による（[ネットワーク](https://code.claude.com/docs/en/network-config)）。ログインの画面（`claude.ai` など）は、開発者の PC のブラウザで開くため、MicroVM の許可リストには加えない。Claude Code が送る利用統計は、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` で止め、宛先を増やさない。この設定がない実験では、本体が外部のテレメトリの宛先へ送ろうとし、Box が拒否した（[実験の記録](findings.md)）。

認証情報の本物は、Box の外のゲートウェイだけが持つ。エージェントには偽の値を渡し、ゲートウェイが外へ出る要求にだけ本物を付ける（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。MicroVM の中でも、claude.ai のトークンと GitHub の PAT をこの形で渡し、Box の中の値が本物と違うことを確かめた（[実験の記録](findings.md)）。Box には、claude.ai のプランで推論する pack（`@box/claude-subscription`）がある。

このため、Box の中で `/login` をしない。`/login` は Box の中に本物の資格情報を書き、エージェントが読めてしまうからである。トークンや API キーは、開発者が自分の PC で発行し、自分専用の Parameter Store の暗号化パラメータに置く。手順は次のとおり。

1. **発行する:** claude.ai のプランは、PC のターミナルで `claude setup-token` を実行する。Anthropic API は、Claude Console の画面で API キーを作る。
2. **格納する:** 接続用プロキシの格納のコマンドに、画面に表示しない入力で渡す。コマンドは、接続用プロキシと同じ SSO の資格情報で、本人のパス（例: `/gekko16/users/<利用者>/claude-oauth-token`）に SecureString として書く。`aws ssm put-parameter --value` に直接書くと、シェルの履歴とプロセスの一覧に値が残るため、使わない。
3. **読む:** ラッパーが Box を起動するたびに、利用者ごとの実行ロールでこれを読み、`box run` の環境にだけ渡す。ディスクには書かない。イメージのビルドのときには読まない。ビルドのときの状態はスナップショットになり、同じイメージから起動する全員に配られるからである。

格納の記録は CloudTrail に残る。値は `HIDDEN_DUE_TO_SECURITY_REASONS` に伏せられ、格納した利用者のロールとセッション名が残った（[実験の記録](findings.md)）。

書けるのは本人のパスだけにする。IAM Identity Center の権限セットで、`PutParameter` を `${aws:PrincipalTag/userName}` を含むパスに限る。読む側の実行ロールも、本人のパスに限る。他人のパラメータは、書けず読めない。トークンを更新するときは、同じコマンドで上書きする。

使える契約は、Claude Code の管理設定 `allowedProviders` で、プロジェクトが認める推論先だけに絞れる（v2.1.285 以降）。管理設定は、MicroVM のイメージに焼き込む。claude.ai のプランは、個人向けの Pro と Max も、組織向けの Team と Enterprise も使えるようにする。PoC での検証を、手元にある個人のプランで始められるようにするためである。本番で組織の契約に限りたい場合は、管理設定の `forceLoginOrgUUID` で、指定した組織のプランに限れる（[認証](https://code.claude.com/docs/en/authentication)）。Claude Code の文書は、チームには Team か Enterprise を勧めている。

トークンは、本人のものを本人の MicroVM でだけ使う。他人のプランのトークンを預かることは、Anthropic の規約が認めていない（gekko_15 の判断 1 による）。

### 5-6. 記録は 4 つのログを、利用者に結び付けて集める
「誰が何をしたか」を辿るため、実行ロールを利用者ごとに分け、MicroVM のログストリーム名に利用者名を入れる。少人数のチームなら、ロールの数は管理できる（推定）。各ログと利用者の結び付けは、次のとおり。

| ログ | 分かること | 利用者との結び付け |
|---|---|---|
| CloudTrail | AWS API の呼び出し。MicroVM の起動とトークンの発行は、データイベントで残す | IAM Identity Center の利用者のロールとセッション名 |
| Box の判定記録 | 通信、Box のシェルと Python を通した操作の許可・拒否と、当たったルール。Claude Code の操作（ツールの名前と成否。プロンプトの本文は伏せ字） | 利用者名を入れたログストリーム |
| Bedrock の呼び出しログ（Bedrock を選んだ場合） | 呼び出したモデル、トークン数。設定すれば入出力の本文 | `identity.arn` の実行ロール |
| DNS Firewall のログ | 問い合わせたドメインと、止めたもの | 結び付かない。送信元はコネクタの ENI の IP で、コネクタを共有する MicroVM で同じになる（[実験の記録](findings.md)） |

MicroVM の起動（`RunMicrovm`）、入口のトークンの発行（`CreateMicrovmAuthToken`）、一時停止、再開、終了は、CloudTrail のデータイベントである。既定の管理イベントには残らず、trail で資源の型 `AWS::Lambda::MicrovmImage` のデータイベントを有効にしたときだけ残る（[Lambda MicroVMs の監視](https://docs.aws.amazon.com/lambda/latest/dg/microvms-monitoring.html)）。有効にすると、SSO の利用者のセッション名つきで、約 5 分後に届いた。入口のトークンの値と、起動の引数の利用者名は伏せられる。どの利用者の環境かは、記録の実行ロールの ARN（`gekko16-exec-<利用者>`）で分かる（[実験の記録](findings.md)）。実行ロールを `iam:PassRole` の条件で本人のものに限れば、他人の実行ロールで起動することも防げる（推定。PoC で確かめる）。Bedrock の呼び出しログは、呼び出し元のロールを `identity.arn` に残す（[呼び出しログ](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)）。Box の判定記録は、`[telemetry]` に `kind = "cloudwatch_logs"` を書いて、CloudWatch Logs に直接送る。署名には MicroVM の実行ロールを使い、本人のログストリームにだけ書ける権限を与える。MicroVM の中で、この形で送れることを確かめた（[実験の記録](findings.md)）。

記録の厚さは、推論の契約によって違う。Bedrock を選ぶと、AWS の中に呼び出しログが残り、IAM で統制できる。ほかの契約では、モデル呼び出しの記録は各社の管理画面にあり、AWS の中には残らない。どの契約でも、Box の判定記録には、推論先への要求と、その許可・拒否が残る。記録を AWS の中で完結させたいプロジェクトは、Bedrock を選ぶ。

MicroVM の中に残る Box の記録は、改ざん防止の監査ログではないと、Box の文書自身が書いている（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。このため、外へすぐ送る。

### 5-7. 作業ディレクトリは、利用者ごとの EFS に置き、8 時間を超えて残す
MicroVM は最長 8 時間で破棄され、Lambda MicroVMs には、それを超えて残る保存領域を付ける機能がない。そこで、作業ディレクトリを Amazon EFS に置き、MicroVM の中からマウントする。追加の OS 権限 `ALL` を付けたイメージで、IAM 認証と TLS でマウントでき、一時停止と再開、作り直しをまたいで内容が残った。権限を付けないイメージでは、マウントできなかった（[実験の記録](findings.md)）。

EFS への通信は、VPC の中で閉じる。EFS には VPC の外から入る口がなく、入口はサブネットに置くマウントターゲット（私設 IP を持つ ENI）だけである（[EFS](https://docs.aws.amazon.com/efs/latest/ug/accessing-fs.html)）。MicroVM は VPC_EGRESS コネクタで VPC に入り、マウントターゲットへ NFS（TCP 2049）で接続する。公開 IP とインターネットゲートウェイは通らない。

| 設定 | 内容 |
|---|---|
| 分け方 | 利用者ごとにアクセスポイントを作り、ルートのディレクトリと POSIX の利用者を固定する |
| 認可 | ファイルシステムポリシーで IAM 認可と TLS を必須にする。実行ロールには、本人のアクセスポイントだけをマウントする権限を与える |
| マウント | Box の外で、起動と再開のときに、efs-utils の IAM 認証で行う。資格情報は実行ロールのものを使う |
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
| UI | `code serve-web` | code-server | 本家と違い、拡張は Open VSX からに限られる | ライセンスの確認が要る |
| 推論 | 契約を選べる | Bedrock だけ | 個人のプランで検証を始められない | 契約によって記録の厚さが違う |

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
| 推論 | 選んだ契約による | Bedrock は呼び出しログで、ほかは各社の管理画面で測る |
| 作業領域（EFS） | 保存した容量に比例 | マウントターゲットに固定費はない。PoC は 1 つの AZ に置く（[EFS の料金](https://aws.amazon.com/efs/pricing/)） |
| 認証情報の保管 | 置いただけの費用はない | Parameter Store の標準のパラメータは追加料金なし（[Systems Manager の料金](https://aws.amazon.com/systems-manager/pricing/)） |

## 8. リスクと対策
| リスク | 影響 | 対策 |
|---|---|---|
| Lambda MicroVMs の仕様が変わり、`ALL` の MicroVM でも Box が動かなくなる | この方式が成り立たない | 基盤イメージの版を固定し、更新のたびにプローブ（`probes/box-microvm/`）で確かめる。動かなければ EC2 の 1 人 1 台に切り替える |
| Box の仕様が変わる（プレビュー版） | 設定やポリシーが動かなくなる | 版を固定し、更新はイメージの作り直しで行う |
| Box と EFS のマウントに、追加の OS 権限（`ALL`）が要る。権限なしでは、Box は `/proc` を作れず起動しない（[実験の記録](findings.md)） | MicroVM の中の制限が緩む | 利用者どうしは VM で隔てられたまま。エージェントは Box の中に閉じ、マウントは Box の外で行う |
| Box の中でポートを開けない | 開発サーバーを Box の中で動かせない | 画面を確かめる作業は、Box の外で人が行う（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)） |
| Claude Code 自身のファイル操作（Write、Read）は、ポリシーの判定外で、判定記録にも残らない | 見せたディレクトリの中は読み書きされ、その記録は Box に残らない | プロジェクトに `.env` や鍵を置かない。プロジェクトの外は、Box がエージェントに見せないことを確かめた（[実験の記録](findings.md)） |
| 社内の独自 CA を足せない（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)） | 社内の CA で署名したホストに、Box の中から届かない | Box の外で取得したものをエージェントに渡す。gekko_15 でも、この形をとった |
| IP を直接指定した通信 | Box の外では止まらない | 厳しく止める必要が出たら、Network Firewall を足す |
| 判定記録の送信の失敗 | 再送されず、記録が失われる（[テレメトリ](https://github.com/strands-agents/box/blob/main/docs/user/telemetry.md)） | 書き込みの失敗を、Box の出力で監視する |
| MicroVM の寿命（最長 8 時間） | EFS の外に置いたものが消える | 作業ディレクトリを EFS に置く。EFS がマウントできなければ、こまめに GitHub に push する運用に戻る |
| 公開 IP を持つ ENI | インターネットから届くアドレスを持つ | セキュリティグループに受信のルールを置かない |
| MicroVM の起動とトークンの発行が、CloudTrail のデータイベントでしか残らない（[実験の記録](findings.md)） | trail の設定を外すと、誰が作業環境を起動し、入口を開いたかを辿れない | trail を基盤のスタックに含め、データイベントを有効にしておく |
| 利用者が、自分の Box のポリシーを書き換えられる | 利用者が意図して `box run` を直接使えば、緩めたポリシーでエージェントを動かせる | ラッパーが毎回原本で上書きする。DNS Firewall の許可リストは利用者には変えられない。エージェント自身は、Box の規則でプロファイルを書き換えられない |
| 拡張は、1 回のチャットで本体を複数起動する | Box の実行が同時に増え、MicroVM のメモリを使う | イメージの最低メモリを 4 GB にした。PoC で使い方に応じて測る |
| DNS のログから利用者を辿れない | 名前解決の記録が、利用者に結び付かない | 利用者は、Box の判定記録と CloudTrail で辿る。DNS でも辿る必要があれば、利用者ごとにコネクタを分ける（公開 IP も利用者ごとに要る） |
| 1 つの AZ の障害 | 外に出られなくなる | PoC は 1 つの AZ で始め、本番で 2 つに増やすかを決める |
| VS Code のライセンス | 公式版を使えない | code-server に切り替えられるようにしておく |

## 9. 移行と展開
新しく作るため、既存からの移行はない。展開は、次の順に進める。

1. Box と EFS が Lambda MicroVM の中で動くことを確かめる。`ALL` の権限で動くことを確かめた（[実験の記録](findings.md)）。
2. 1 人分の MicroVM のイメージを作り、接続用プロキシからブラウザで VS Code を開けることを確かめる。VS Code 拡張を Box の中で動かせること、拡張がログインの画面を出さないことを確かめた（[実験の記録](findings.md)）。Box の中から GitHub に push でき、PAT がエージェントに見えないことも確かめた（[実験の記録](findings.md)）。
3. Box のポリシーを `log_only` で動かし、許可リストを固める。
4. 許可しない宛先への通信が止まること、4 つのログから利用者を辿れることを試験する。
5. VS Code Server のライセンスを法務に確かめ、UI を決める。
6. 1 つのプロジェクトで使い始める。

利用者が数十人を超える場合や、プロジェクトごとに統制の水準を変える場合は、構成を広げる。入口は Coder（OSS の開発環境基盤）に、出口は AWS Network Firewall のプロジェクト別の許可リストにする。人が指示を出して任せる自律実行は、AgentCore Runtime と Box で足す。

## 10. 未決事項
- **この設計の承認までに:** PoC の期間（2〜4 週間の見込み。推定）と、PoC に参加するプロジェクト。
- **実装の間に:**
  - 利用者ごとに実行ロールを絞る IAM の条件と、Identity Center のタグの渡し方
  - EFS の watchdog なしで、8 時間に近い利用でマウントが続くか
  - 判定記録とデータイベントの保存期間と、読める人の範囲
- **この設計の範囲外:** 人が指示を出して任せる自律実行。
