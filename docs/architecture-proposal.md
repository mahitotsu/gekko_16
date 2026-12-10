# AI 開発の環境は、1 人 1 台の Lambda MicroVM と Strands Box で小さく作る（提案書）

**この文書の読み手:** プロジェクトの技術リーダーと、セキュリティ・基盤の担当者。AWS の IAM と VPC は分かるが、Lambda MicroVMs と Strands Box には詳しくない人を想定する。選択肢を比べ、1 つを推奨して、採否の判断に必要なことだけを伝える。PoC は、本番前の小規模な検証を指す。

## 要旨
- **決めてほしいこと:** AI エージェントを使うプロジェクト開発の環境を、どの方式で AWS 上に作るか。
- **推奨:** 開発者 1 人に Lambda MicroVM を 1 台割り当てる。中でブラウザ版の VS Code を使い、Claude Code は Strands Box の中で動かす。推論の契約は、Bedrock、claude.ai のプラン、Anthropic API など、Claude Code が対応するものから選べるようにする。
- **理由:** 専用の基盤を持たずに、VM 単位の隔離、イミュータブルな環境、エージェントの通信を 1 件ずつ許可・拒否する仕組みが手に入る。
- **前提:** Box が MicroVM の中で動くかは未検証である。PoC の最初に確かめ、動かなければ EC2 の 1 人 1 台（選択肢 B）に切り替える。
- **用語:** Lambda MicroVMs は、AWS が 2026 年 6 月に出した、Firecracker（AWS の軽量な仮想化技術）の VM を、API で起動する基盤である。Strands Box は、エージェントの各操作をポリシーで許可・拒否する OSS のサンドボックスで、まだプレビュー版である。

## 1. なぜ今、決めるのか
PoC に着手する前に決める。決めないと、各プロジェクトが個別に環境を作り、記録と遮断の水準がそろわない。

コーディングエージェントは、開発者の権限でコマンドを実行し、外部と通信する。人が自分で操作する前提の従来の統制では、エージェントの操作を記録しきれず、止めきれない。

- **状況:** Claude Code、Codex、Kiro CLI などのエージェントが、ファイル編集、シェル実行、外部通信を自律的にこなす。
- **危険:** エージェントが読んだファイルや Web ページに仕込まれた指示で、秘密情報が外へ送られうる。Claude Code の公式文書も、この危険を警告している。権限確認を省く設定では、開発コンテナ内の認証情報を含め、届く範囲のものを攻撃者に持ち出されうる（[Development containers](https://code.claude.com/docs/en/devcontainer)）。
- **問い:** 誰が何をしたかを記録し、許可しない宛先への通信を遮断し、しかも慣れたツールを使える環境を、小さな仕組みで作れるか。

## 2. 判断の基準
この提案の出発点は、依頼者から出た 6 つの要望（記録、遮断、慣れたツール、認証、イミュータブルなコンテナ、アプリ層のサンドボックス）である。慣れたツールは開発体験に、アプリ層のサンドボックスは遮断と隔離に含めた。これに、作り込みを小さくする基準を加えた。

| 基準 | 意味 | 重み |
|---|---|---|
| 小ささ | 常時動くサーバーや専用の基盤を持たない。少人数で運用できる | 高 |
| 記録 | AWS の操作、モデル呼び出し、エージェントの通信を、利用者まで辿れる | 高 |
| 遮断 | プロジェクトが許可しない宛先への、エージェントの通信を止める | 高 |
| 隔離 | エージェントが環境を壊しても、ほかの利用者と AWS アカウントに及ばない | 高 |
| 認証 | 社内の ID で入り、自分の環境にだけ入れる | 高 |
| 開発体験 | VS Code と Claude Code を使える。ブラウザの UI で足りる | 中 |
| イミュータブル | 承認したイメージだけが動き、作業ごとに初期状態から始まる | 中 |

開発体験を「中」にしたのは、コーディングの大半をエージェントが担う前提だからである。人がするのは、指示を出すこと、差分を確かめること、ターミナルの出力を見ることが中心になる。

## 3. 選択肢の比較
選択肢は、エージェントを動かす場所で分けた。何もしない案も置く。表の AgentCore Runtime は、エージェントを HTTP で呼び出して動かす AWS のマネージドな実行基盤である。Coder は OSS の開発環境基盤で、監査ログなどは有償の Premium 版の機能である。

| 選択肢 | 内容 | 良い点 | 悪い点 |
|---|---|---|---|
| A. Lambda MicroVMs + Box | 1 人 1 台の MicroVM で、VS Code と Box を動かす | サーバー管理がない。VM 単位で隔離される | 寿命は最長 8 時間。Box での動作は未検証 |
| B. EC2 1 人 1 台 + Box | 1 人 1 台の EC2 に Box を入れる | Box の文書が想定する形に最も近い | OS の更新と停止の管理が要る |
| C. ECS 上で Box | コンテナに Box を入れる | 既存のコンテナ基盤を使える | 外側のコンテナの制限を緩める必要がある |
| D. AgentCore Runtime + Box | 呼び出して任せるエージェントを動かす | Box に正式に対応している | 人が中に入って作業する用途には向かない |
| E. Coder on EKS の大きな構成 | 認証付きポータルと、IAM・ネットワーク・コンテナ・アプリの 4 層の防御 | 統制が最も厚い | EKS、Network Firewall、有償ライセンスの運用が要る |
| F. 何もしない | 各自の PC で使う | 追加の費用がない | 記録と遮断が人ごとにばらつく |

## 4. 推奨は A、Lambda MicroVMs と Box の組み合わせ
推奨は A である。基準の重い順に理由を示す。

- **小ささ:** MicroVM は API で起動し、使わない間は一時停止して、コンピュートの料金が止まる（[Lambda の FAQ](https://aws.amazon.com/lambda/faqs/)）。B と違い、OS の更新やインスタンスの停止を管理しない。
- **隔離:** 利用者ごとに Firecracker の VM が分かれる（[What's New](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-lambda-microvms/)）。C の通常のコンテナでは、Box を動かすために外側の seccomp と AppArmor を緩める必要がある（[Box の Linux 要件](https://github.com/strands-agents/box/blob/main/docs/user/linux-requirements.md)）。
- **遮断と記録:** Box のゲートウェイが、エージェントの通信を 1 件ずつ許可リストで判定し、判定を CloudWatch Logs に送る（[Box のテレメトリ](https://github.com/strands-agents/box/blob/main/docs/user/telemetry.md)）。
- **イミュータブル:** MicroVM のイメージは Dockerfile から作る版付きの成果物である（[What's New](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-lambda-microvms/)）。新しく起動した MicroVM は、イメージを作ったときのスナップショットから始まる（AWS の Lambda MicroVMs ガイドによる）。再開した場合は前回の状態が残るが、最長 8 時間で破棄される。
- **開発体験:** MicroVM の URL は WebSocket を通すため、ブラウザ版の VS Code が使える見込みである（推定。[起動の仕様](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html)から）。

D の AgentCore Runtime も、セッションごとに microVM で分かれる。社内の過去の検証（gekko_15。AgentCore Runtime と Box でエージェントを動かした試作）では、AgentCore Runtime の中で Box が seccomp を緩めずに動いた。ただし AgentCore Runtime は、HTTP で呼び出して任せる形の基盤である。人が VS Code で中に入る今回の用途には、A のほうが合う。

悪い面もある。Box は Lambda MicroVMs で動いた実績が文書にない。Box の文書には Lambda MicroVM の節があるが、試した構成としては挙がっていない（[Box のクラウド配置](https://github.com/strands-agents/box/blob/main/docs/user/cloud-deployments.md)）。PoC の最初に確かめ、動かなければ B に切り替える。

## 5. 構成の全体像
開発者は、自分の PC で動かす接続用プロキシを通じて、自分専用の MicroVM に入る（6 節）。Claude Code は Box の中で動き、外への通信は Box のゲートウェイが判定してから、VPC を通って出る。

![推奨構成の全体図。入口、MicroVM の中の構成、通信の出口、ログを示す](figures/architecture.svg)

図のアイコンは、AWS Architecture Icons（2026 年 7 月版）を使った（[AWS Architecture Icons](https://aws.amazon.com/architecture/icons/)）。

| 構成要素 | 役割 | 使うもの |
|---|---|---|
| 接続用プロキシ | 開発者の PC で動き、MicroVM の起動とトークンの付与をする | AWS CLI と小さなスクリプト |
| MicroVM | 1 人 1 台の作業環境 | Lambda MicroVMs |
| UI | ブラウザで使う VS Code | `code serve-web`（条件付き。7 節） |
| エージェント | Claude Code を、ポリシーの下で動かす | Strands Box |
| 出口 | VPC を通し、名前解決でも絞る | VPC_EGRESS コネクタ（AWS 管理の公開 IP）、DNS Firewall |
| Git | ソースコードの置き場所 | GitHub |
| 推論 | Claude Code が対応する推論の契約から選ぶ（9 節） | Bedrock、claude.ai、Anthropic API など |
| 記録 | 判定、AWS の操作、モデル呼び出し | CloudWatch Logs、CloudTrail、Bedrock の呼び出しログ |

## 6. 入口は、IAM で発行する短命のトークンで守る
MicroVM の URL へ届くには、IAM で発行する認証トークンが要る。トークンは、通すポートを指定して発行し、有効期限は最長 60 分である（[CreateMicrovmAuthToken](https://docs.aws.amazon.com/lambda/latest/microvm-api/API_CreateMicrovmAuthToken.html)）。このため、URL を知られただけでは入られない。

ただし、このトークンは、MicroVM へのすべての HTTP 要求のヘッダー（`X-aws-proxy-auth`）に付ける必要がある。ブラウザは、開いたページが出す要求に、自分でヘッダーを足せない。このため、ブラウザから MicroVM の URL を直接開いても入れない。

そこで、開発者の PC で接続用プロキシ（ローカルプロキシ）を動かす。接続用プロキシは、AWS CLI を使う数十行のスクリプトで作れる見込みである（推定）。役目は、`aws ssm start-session` のポート転送と同じである。

1. IAM Identity Center の SSO で入った資格情報で、本人の MicroVM を起動するか再開する。
2. トークンを発行し、期限の前に更新する。
3. ブラウザから `http://localhost:8000` への要求を受け、トークンのヘッダーを付けて MicroVM に転送する。

開発者は、接続用プロキシを起動して、ブラウザで `http://localhost:8000` を開くだけでよい。

認可は IAM で決める。MicroVM の起動、トークンの発行、自分用の実行ロールを渡すことを、利用者ごとに許可する。起動とトークンの発行は CloudTrail に残る見込みで、「誰がいつ、どの MicroVM への入場トークンを得たか」が分かる（推定。Lambda の API の呼び出しが CloudTrail に残ることから）。利用者ごとに渡せる実行ロールを絞る IAM の条件は、PoC で確かめる。

## 7. UI は公式のブラウザ版 VS Code を第一候補にし、ライセンスの確認を条件にする
第一候補は、Microsoft 公式の VS Code CLI に入っている `code serve-web` である。本家と同じ VS Code で、Marketplace の拡張機能を使える。

採用の条件は、ライセンスの確認である。VS Code Server のライセンスには、次の 2 つが並んでいる（[ライセンス](https://code.visualstudio.com/license/server)）。

- **認めていること:** 社内ネットワークの機器に、自社アプリの設計・開発・試験のために配置すること。
- **禁じていること:** ソフトウェアをホストすること、ほかの人が使えるように提供すること。

公式の FAQ も、サービスとしてのホストは認めず、1 つのサーバーは 1 人が使う前提だとしている（[VS Code Server](https://code.visualstudio.com/docs/remote/vscode-server)）。1 人 1 台は FAQ の前提に合う。ただし、AWS 上の MicroVM が「社内ネットワークの機器」に当たるかは、条文だけでは判断できない。法務に確かめ、認められない場合は code-server（Coder 社の OSS、MIT ライセンス）に切り替える。code-server の拡張機能は、Open VSX から入れる。

`code serve-web` の認証の方式と、起動時に本体を Microsoft から取得するかは、公式の文書で確かめられなかった。PoC で確かめ、取得する場合はイメージに焼き込む。

Claude Code は、VS Code の統合ターミナルで `box run claude` として使う。これが確実に Box の中で動く方法である。

Claude Code の VS Code 拡張（チャット欄と差分の表示）を、Box の中で動かせる見込みもある。拡張には、Claude Code の本体を起動するコマンドを差し替える設定 `claudeProcessWrapper` がある（[VS Code の設定](https://code.claude.com/docs/en/vs-code-settings)）。ここに `box run` を呼ぶスクリプトを指定すれば、本体を Box の中で起動できるかもしれない。`box run` は、`--` の後ろの引数をエージェントに渡す（[Box の CLI](https://github.com/strands-agents/box/blob/main/docs/cli/cli.md)）。ただし、次の 3 点は文書で確かめられなかった。

- `box run` が、拡張と本体の間の標準入出力をそのまま中継するか。
- 拡張が、ファイルの読み書きを本体に任せるか、拡張自身（Box の外）で行うか。
- 拡張が、ブラウザ版の VS Code で動くか。

PoC で確かめ、成り立たなければターミナルで使う。拡張を、`claudeProcessWrapper` を設定しないまま使わせてはならない。本体が Box の外で動き、ポリシーも認証情報の隠し方も効かなくなるからである。

## 8. エージェントの通信は、Box のゲートウェイで 1 件ずつ判定する
Box は、エージェントを Linux の名前空間と seccomp で囲む。外への通信は、Box のゲートウェイを通る。ゲートウェイは、`box.toml`（Box の設定ファイル）の `[egress.*]` に書いた宛先と、ポリシー（Dogwood という言語で書く `policy.dw`）に照らして、通信を 1 件ずつ許可・拒否する（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。ポリシーは既定で拒否で、`forbid` が `permit` に勝つ（[policy](https://github.com/strands-agents/box/blob/main/docs/user/policy.md)）。

| 設定 | 内容 |
|---|---|
| 宛先 | 推論先（9 節）、GitHub、パッケージの置き場所など、プロジェクトが許可するものだけを書く |
| 認証情報 | 推論の認証情報は、ゲートウェイが Box の外で付ける。エージェントには偽の値だけが見える |
| メタデータ | IMDS（169.254.169.254）への通信を `forbid` で禁じる |
| 移行 | 試行中は `log_only` で判定だけを記録し、誤検知を減らしてから `enforce` に切り替える |
| そろえ方 | プロファイルと pack（Box の設定とポリシーをまとめた部品）を Git で管理し、MicroVM のイメージに焼き込む |

IMDS を禁じるのは、MicroVM の実行ロールの資格情報が、IMDS で MicroVM の中に見える見込みだからである（推定。AWS の Lambda MicroVMs ガイドの IAM の節による。開発者ガイドの該当ページは未確認）。Box の外のゲートウェイはこの資格情報で Bedrock に署名し、Box の中のエージェントからは IMDS を塞ぐ。gekko_15 でも、同じ形（`aws-metadata-block.dw`）で塞いだ。

Box の外にも、出口の制限を 1 つ置く。MicroVM は、既定ではインターネットへ自由に出られる。VPC_EGRESS コネクタで自分の VPC に通す。NAT ゲートウェイは置かず、コネクタに AWS 管理の公開 IPv4 アドレスを付けて外に出す（`ElasticIpConfiguration: ServiceManaged`。AWS の Lambda MicroVMs ガイドによる）。そのうえで、Route 53 Resolver DNS Firewall で、許可したドメインしか名前解決できないようにする（[DNS Firewall](https://docs.aws.amazon.com/vpc/latest/userguide/resolver-dns-firewall.html)）。コネクタのセキュリティグループでは、受信のルールを置かず、出口のポートを 443 などに絞る。Box の判定を通らない経路（VS Code の拡張、人が打つコマンド）でも、名前解決を経る通信はこれで止まる。IP アドレスを直接指定した通信は止まらない（11 節）。DNS Firewall が MicroVM の名前解決に効くかは未確認で、PoC で確かめる。

## 9. 推論の契約は、Claude Code が対応するものから選べるようにする
推論の契約は、プロジェクトや開発者が、Claude Code が対応するものから選べるようにする。基準は、VS Code の Claude Code 拡張でも選べる契約である（[認証](https://code.claude.com/docs/en/authentication)、[VS Code](https://code.claude.com/docs/en/vs-code)）。どれを選んでも、エージェントは同じ Box の中で動き、同じポリシーで判定される。

| 契約 | 認証の仕方 | Box の許可リストに加える宛先 |
|---|---|---|
| claude.ai のプラン（Pro、Max、Team、Enterprise） | `claude setup-token` で発行する 1 年有効のトークン（`CLAUDE_CODE_OAUTH_TOKEN`） | `api.anthropic.com`、`platform.claude.com` |
| Anthropic API（Claude Console） | API キー（`ANTHROPIC_API_KEY`） | `api.anthropic.com` |
| Amazon Bedrock | MicroVM の実行ロール（`CLAUDE_CODE_USE_BEDROCK=1`） | `bedrock-runtime.<リージョン>.amazonaws.com` |

宛先は、Claude Code の通信の要件の文書による（[ネットワーク](https://code.claude.com/docs/en/network-config)）。ログインの画面（`claude.ai` など）は、開発者の PC のブラウザで開くため、MicroVM の許可リストには加えない。Claude Code が送る利用統計は、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` で止め、宛先を増やさない。

### 認証情報は、エージェントに見せない
認証情報の本物は、Box の外のゲートウェイだけが持つ。エージェントには偽の値を渡し、ゲートウェイが外へ出る要求にだけ本物を付ける（[egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)）。gekko_15 では、claude.ai のトークンをこの形で渡し、Box の中の値が本物と違うことを確かめた。Box には、claude.ai のプランで推論する pack（`@box/claude-subscription`）がある。

このため、Box の中で `/login` をしない。`/login` は Box の中に本物の資格情報を書き、エージェントが読めてしまうからである。トークンや API キーは、開発者が自分の PC で発行し、自分専用の Parameter Store の暗号化パラメータに置く。MicroVM は起動したときに、利用者ごとの実行ロールでこれを読み、Box のゲートウェイに渡す。他人のパラメータは、IAM で読めない。

### 使える契約は、管理設定で絞れる
Claude Code の管理設定で、プロジェクトが認める推論先だけにできる。管理設定は、MicroVM のイメージに焼き込む。

- `allowedProviders`: 使える推論先を絞る（v2.1.285 以降）。

claude.ai のプランは、個人向けの Pro と Max も、組織向けの Team と Enterprise も使えるようにする。PoC での検証を、手元にある個人のプランで始められるようにするためである。トークンは、本人のものを本人の MicroVM でだけ使う。他人のプランのトークンを預かることは、Anthropic の規約が認めていない（gekko_15 の判断 1 による）。

本番で組織の契約に限りたい場合は、管理設定の `forceLoginOrgUUID` で、claude.ai のプランを指定した組織のものに限れる（[認証](https://code.claude.com/docs/en/authentication)）。Claude Code の文書は、チームには Team か Enterprise を勧めている。

### 記録の厚さは、契約によって違う
Bedrock を選ぶと、AWS の中に呼び出しログが残り、IAM で統制できる。ほかの契約では、モデル呼び出しの記録は各社の管理画面にあり、AWS の中には残らない。どの契約でも、Box の判定記録には、推論先への要求と、その許可・拒否が残る。記録を AWS の中で完結させたいプロジェクトは、Bedrock を選ぶ。

## 10. 記録は 4 つのログを、利用者に結び付けて集める
「誰が何をしたか」を辿るため、実行ロールを利用者ごとに分け、MicroVM のログストリーム名に利用者名を入れる。少人数のチームなら、ロールの数は管理できる（推定）。各ログと利用者の結び付けは、次のとおり。

| ログ | 分かること | 利用者との結び付け |
|---|---|---|
| CloudTrail | MicroVM の起動、トークンの発行、AWS API の呼び出し | IAM Identity Center の利用者（推定） |
| Box の判定記録 | 通信、Box のシェルと Python を通した操作の許可・拒否と、当たったルール | 利用者名を入れたログストリーム |
| Bedrock の呼び出しログ（Bedrock を選んだ場合） | 呼び出したモデル、トークン数。設定すれば入出力の本文 | `identity.arn` の実行ロール |
| DNS Firewall のログ | 問い合わせたドメインと、止めたもの | 送信元から MicroVM へ（推定） |

Bedrock の呼び出しログは、呼び出し元のロールを `identity.arn` に残す（[呼び出しログ](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)）。Box の判定記録は、`[telemetry]` に `kind = "cloudwatch_logs"` を書いて、CloudWatch Logs に直接送る。gekko_15 でも、この形で送った。

MicroVM の中に残る Box の記録は、改ざん防止の監査ログではないと、Box の文書自身が書いている（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。このため、外へすぐ送る。

## 11. 限界と対策
- **Box はプレビュー版:** 仕様が変わりうる。版を固定し、更新はイメージの作り直しで行う。
- **Lambda MicroVMs での Box は未検証:** Box が名前空間を作るには、追加の OS 権限（`additional-os-capabilities`）が要る見込みである（推定）。OS の権限を足しても、利用者どうしは VM で隔てられたままである。それでも、PoC で必要最小の権限を確かめる。
- **Box の中では、ポートを開けない:** 開発サーバーを Box の中で動かせない（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。画面を確かめる作業は、Box の外で人が行う。
- **エージェント自身のファイル操作は、ポリシーの判定外:** Box のシェルと Python を通さない操作は、ポリシーで判定されない。Box がエージェントに見せるディレクトリの範囲だけで守られる（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。付与するのはプロジェクトのディレクトリだけにし、`.env` や鍵を置かない。
- **社内の独自 CA を足せない:** 社内の CA で署名したホストには、Box の中から届かない（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。社内のホストを宛先に加える場合は、Box の外で取得したものをエージェントに渡す。gekko_15 でも、この形をとった。
- **IP アドレスを直接指定した通信は、Box の外では止まらない:** DNS Firewall は名前解決を止めるだけだからである。Box の中の通信は、ゲートウェイが判定する。Box の外まで厳しく止めるなら、13 節の Network Firewall を前倒しする。
- **判定記録の送信に失敗すると、その記録は失われる:** 再送されない（[Box のテレメトリ](https://github.com/strands-agents/box/blob/main/docs/user/telemetry.md)）。CloudWatch Logs への書き込みの失敗を、Box の出力で監視する。
- **寿命は最長 8 時間:** 一時停止の時間を含む。作業の結果は、こまめに GitHub に push する。
- **公開 IP の ENI はインターネットから届くアドレスを持つ:** セキュリティグループに受信のルールを置かないことで守る。
- **1 つの AZ では、その AZ の障害で外に出られない:** PoC は 1 つの AZ で始め、本番で 2 つに増やすかを決める。
- **VS Code のライセンス:** 7 節の確認が終わるまで、code-server に切り替えられるようにしておく。

## 12. 費用と期間の見積もり
金額は、PoC で利用量を測ってから出す。現時点で分かっている費用の項目は次のとおり。

| 項目 | 見積もり | 根拠 |
|---|---|---|
| MicroVM | 動いている時間に比例 | 一時停止中はコンピュートの料金が止まる |
| MicroVM のイメージ | 版ごとの保管料 | 使わない版は消す |
| 出口の公開 IP | IP 1 つにつき時間課金（月に数ドル） | 置いただけでかかる唯一の費用。PoC は 1 つの AZ で 1 つ |
| DNS Firewall | 登録したドメイン数と問い合わせ数に比例 | 置いただけの費用はほぼない（[Route 53 の料金](https://aws.amazon.com/route53/pricing/)） |
| 推論 | 選んだ契約による（トークン量、またはプランの月額） | Bedrock は呼び出しログで、ほかは各社の管理画面で測る |
| 認証情報の保管 | 置いただけの費用はない | Parameter Store の標準のパラメータは、保管も標準の速度での読み出しも追加料金なし（[Systems Manager の料金](https://aws.amazon.com/systems-manager/pricing/)） |
| 期間 | PoC 2〜4 週間 | 推定。構成要素が少ないため |

### 置いただけでかかる費用を、公開 IP 1 つに抑えた
NAT ゲートウェイは、置いている時間ごとに課金される（米国東部で $0.045/時。[VPC の料金](https://aws.amazon.com/vpc/pricing/)）。このため、コネクタに公開 IP を直接付ける形にした。

IPv6 だけにすれば、公開 IP の費用もなくせる。ただし、2026 年 12 月に DNS を引いて確かめたところ、次の宛先は IPv4 にしか対応していなかった。

- **GitHub:** github.com と ssh.github.com。git の HTTPS と SSH のどちらも使えない。
- **Bedrock の推論:** 公開のエンドポイントに IPv6 の名前がない。

IPv6 から IPv4 への変換（NAT64）は NAT ゲートウェイの機能で、同じ固定費がかかる。Git を CodeCommit に、モデルを Anthropic API に替えれば IPv6 だけで済む。しかし、GitHub と Bedrock の統制を手放すことになるため、採らなかった。

## 13. 規模が大きくなったら、入口と出口を厚くする
利用者が数十人を超える場合や、プロジェクトごとに統制の水準を変える場合は、選択肢 E に広げる。入口を Coder（OSS の開発環境基盤）にし、出口を AWS Network Firewall のプロジェクト別の許可リストにする構成である。人が指示を出して任せる自律実行は、AgentCore Runtime と Box で足す。

## 14. 承認された場合の次の手順
1. Box が Lambda MicroVM の中で動くことと、必要な最小の OS 権限を確かめる。動かなければ、B（EC2）に切り替える。
2. 1 人分の MicroVM のイメージを作り、接続用プロキシからブラウザで VS Code を開けることを確かめる。VS Code 拡張を Box の中で動かせるかも確かめる。IMDS の見え方と、Box の中から GitHub に push できることも確かめる。
3. Box のポリシーを `log_only` で動かし、許可リストを固める。
4. 許可しない宛先への通信が止まること、4 つのログから利用者を辿れることを試験する。
5. VS Code Server のライセンスを法務に確かめ、UI を決める。
