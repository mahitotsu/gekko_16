# 実験の記録: Lambda MicroVM の作業環境は設計どおりに動くか

**この文書の読み手:** gekko_16 の設計を確かめる人と、PoC の環境を作る人。設計書の「推定」を、どの実験で事実にしたかを辿るために読む。方式そのものは [設計書](design.md) にある。

## 要旨
- **Box と EFS は、追加の OS 権限 `ALL` を付けた MicroVM でだけ動いた（実験 1・2）。** 権限を付けない MicroVM では、root でも Box が起動せず、EFS もマウントできなかった。
- **ブラウザの VS Code から、Box の中の Claude Code を使えた（実験 4）。** ターミナルでも拡張のチャット欄でも、claude.ai のプランのトークンで推論でき、ログインの画面は出なかった。
- **実行中の作業環境は、Microsoft のドメインに届かなくても動いた。** VS Code のサーバーと拡張は、ビルドのときに焼き込める。
- **MicroVM の起動と入口のトークンの発行は、CloudTrail の管理イベントに残らなかった。** 誰が作業環境を起動したかを、CloudTrail だけでは辿れない。
- **DNS Firewall のログでも、利用者を見分けられない。** 送信元が、コネクタの ENI の IP になるためである。

## 実験 1・2（2026-12-10）
### 条件
- **場所:** 東京リージョン、1 つの AZ。
- **基盤:** Lambda MicroVMs の基盤イメージ `al2023-1`。カーネルは `6.1.189-236.400.amzn2023.aarch64.microvm`、glibc は 2.34、ARM64。
- **Box:** Box Core v0.4.1（`box-v0.4.1-linux-arm64.tar.gz`、SHA-256 は [box-release.env](../probes/box-microvm/box-release.env)）。
- **イメージ:** 2 種類を作った。
  - `plain`: 追加の OS 権限なし。
  - `all`: `additionalOsCapabilities: ["ALL"]`。
- **出口:** VPC_EGRESS コネクタ（`ElasticIpConfiguration: ServiceManaged`）。セキュリティグループの送信は、443、EFS への 2049、VPC への 53 に絞った。
- **EFS:** 汎用、エラスティックスループット、マウントターゲット 1 つ。アクセスポイントは uid と gid が 1000。ファイルシステムポリシーで、IAM 認可と TLS を必須にした。
- **DNS Firewall:** 許可は `github.com`、`api.github.com`、`*.amazonaws.com`。それ以外は NXDOMAIN で止めた。
- **プローブ:** [probes/box-microvm/](../probes/box-microvm/)。決まった検査だけを HTTP で受ける。
- **Box の利用者:** 一般の利用者（uid 1000）。root でも試した。

### 結果
| # | 検査 | plain | all |
|---|---|---|---|
| 1-a/b | Box の中から `https://api.github.com/zen` | 不合格。Box が起動しない | 合格。200 が返り、判定記録に permit が残った |
| 1-c | Box の中から `example.com` と IMDS | （起動しないため未実施） | 合格。`example.com` は既定の拒否で 403、IMDS は `link_local_hosts` の規則で拒否され、どちらも判定記録に deny が残った |
| 1-d | Box の外から IMDSv2 | 実行ロールの一時的な資格情報が、`execution_role` の名前で見えた | 同左 |
| 2-a | efs-utils で、IAM 認証と TLS でマウント | 不合格（`mount.nfs4: Operation not permitted`） | 合格。約 9 秒かかった |
| 2-b | 書いて、一時停止、約 60 秒後に再開して読む | — | 合格。マウントは生きていて、再開後も書けた。Box も動いた |
| 2-c | MicroVM を終了し、新しく起動してマウントして読む | — | 合格。再開後に書いた値が読めた。マウントは約 7.5 秒かかった |
| 2-d | Box の中のエージェントが EFS に書く | — | 合格。プロジェクトのディレクトリには書けた。許可していない EFS の直下には書けず、外から見てもファイルはなかった |
| 3-a | Box の外で名前解決 | — | 合格。`example.com` と `registry.npmjs.org` は解決されなかった。`github.com`、STS、EFS の名前は解決された。EFS の名前は私設 IP に解決された |

### plain で Box が起動しなかった理由
Box が、Box の中に `/proc` を作れなかった。エラーは次のとおり。

```text
strands-box-contain-trampoline: error[H0501]: namespace reaper could not build the view: backend 'namespace' failed to apply: mounting a fresh proc at '/tmp/.strands-box-view.…/proc': Operation not permitted (os error 1)
strands-box: error[B0119]: containment setup failed during containment apply
```

plain の MicroVM では、`/proc` の一部（`/proc/sys`、`/proc/bus` など）が読み取り専用か、tmpfs で隠されていた。有効な権限は `00000000a80425fb` で、Docker の既定に近い。Box の Linux の要件は、「`/proc` を隠すか読み取り専用にするコンテナでは、Box が `/proc` を作れない」と書いている（[Box の Linux 要件](https://github.com/strands-agents/box/blob/v0.4.1/docs/user/linux-requirements.md)）。all の MicroVM では、権限が `000001ffffffffff` で、`/proc` は隠されていなかった。どちらの MicroVM も seccomp は掛かっていなかった。

### ほかに分かったこと
- **ライフサイクルのフック:** ready → run → suspend → resume の順に届いた。run の本文には `microvmId` が入っていた。
- **DNS の送信元:** DNS Firewall のクエリログの送信元は、どの MicroVM からでも、コネクタの ENI の IP だった。コネクタを共有すると、DNS のログから利用者を見分けられない。
- **名前解決の経路:** MicroVM の `/etc/resolv.conf` は、`127.0.0.2` と `169.254.53.53` を指していた。それでも、DNS Firewall は効いた。
- **EFS の補助プロセス:** efs-utils の watchdog は、`unrecognized init system "python3"` と出て起動しなかった。コンテナに systemd がないためである。watchdog は、TLS の接続を見張り、証明書を更新する。8 時間に近い利用で、マウントが続くかは確かめていない。
- **Box の設定の制約:**
  - エージェントの HOME は、Box の状態のディレクトリ（`box_dir`）を含んではいけない。
  - `/usr` と `/usr/bin` は、許可の対象にできない。
  - 許可を書かなくても、Box はエージェントのコマンドと、実行に最低限要るものを見せる。
- **コネクタの操作ロール:** 信頼ポリシーに `aws:SourceAccount` の条件を付けると、コネクタを作れなかった（`unable to assume the provided NetworkConnectorOperatorRole`）。文書の信頼ポリシーには、条件がない。
- **費用:** リソースはその日のうちに片付けた。公開 IP、VPC、EFS、イメージ、コネクタが残っていないことを、API で確かめた。

### 再現の手順
API は AWS MCP の `run_script`（boto3）で呼んだ。主な呼び出しは次のとおり。

1. `lambda-microvms:CreateMicrovmImage`。`hooks.port` は 9000 で、ready、run、resume、suspend、terminate を有効にした。`all` には `additionalOsCapabilities: ["ALL"]` を付けた。
2. `lambda-core:CreateNetworkConnector`。`VpcEgressConfiguration` に `ElasticIpConfiguration: {Type: ServiceManaged}` を付けた。
3. `lambda-microvms:RunMicrovm`。`egressNetworkConnectors` にコネクタを指定し、`executionRoleArn` に実行ロールを渡した。
4. `lambda-microvms:CreateMicrovmAuthToken`。`allowedPorts` は 8080 だけにした。手元の curl で、`X-aws-proxy-auth` を付けて呼んだ。
5. `SuspendMicrovm`、`ResumeMicrovm`、`TerminateMicrovm`。

検査の URL は、[プローブの README](../probes/box-microvm/README.md) にある。

## 実験 4（2026-12-10〜11）
### 条件
- **基盤:** CDK のスタック `Gekko16Workspace`（[infra/](../infra/)）。実験 1・2 と同じ構成の VPC、コネクタ、EFS、DNS Firewall に、イメージと利用者ごとの実行ロールを足した。
- **イメージ:** [image/](../image/)。基盤イメージ `al2023-1` の版 4、ARM64、`ALL`、最低メモリ 4 GB。
  - Box CLI v0.4.1（Box Core を含む）
  - VS Code CLI 1.150.0（`code serve-web`）
  - Claude Code の拡張と本体 2.1.341（同じ VSIX から取る）
  - 版と SHA-256 は [versions.env](../image/versions.env) にある。
- **DNS Firewall:** 許可は `api.anthropic.com`、`github.com`、`api.github.com`、`*.amazonaws.com`。Microsoft のドメインは許可しない。
- **推論:** 利用者自身の claude.ai のプランのトークン（`claude setup-token`）。利用者が [接続用プロキシ](../proxy/README.md) の `set-credential` で、Parameter Store に SecureString で格納した。
- **入口:** 利用者の PC の接続用プロキシが、`http://localhost:8000` で受けて、MicroVM の 8000 番に中継した。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| 4-1 | 接続用プロキシ経由で VS Code を開く | 合格。画面が開き、WebSocket がつながり、ターミナルが動いた。実行中の Marketplace と Copilot への名前解決は `ENOTFOUND` で止まり、それでも VS Code は動いた |
| 4-2 | ターミナルで `box-claude -p "こんにちは…"` | 合格。応答が返った。新しい MicroVM の初回で約 10 秒 |
| 4-3 | 拡張のチャット欄 | 合格。ログインの画面は出ず、応答が返った。チャットを使った時刻に Box の実行が 4 つ増え、本体が Box の中で動いたことを確かめた |
| 4-4 | Box の中から GitHub に push する | 未実施。次回に行う |
| 4-5 | CloudTrail で、起動とトークンの発行の主体を見る | 不合格。`RunMicrovm`、`CreateMicrovmAuthToken`、`TerminateMicrovm` は、LookupEvents に 1 件も残らなかった |

4-2 の合格の条件のうち、MicroVM の中で「Box の中のトークンが偽の値である」ことは確かめていない。手元の x86 の WSL では、同じプロファイルで、エージェントに `sk-ant-oat01-` で始まる偽の値だけが見えた。

### 途中で直したこと
- **ランチャーの PATH:** Lambda がランチャーに渡す PATH には `/usr/sbin` がなく、`runuser` が見つからなかった。serve-web が起動せず、ready のフックが応答しないため、イメージのビルドが失敗した。CloudFormation の失敗は「did not stabilize」とだけ出て、原因はビルドのログにしかなかった。
- **接続用プロキシの Host:** VS Code のサーバーは、ページを返すときの Host から、ブラウザが WebSocket をつなぐ先を決める。プロキシが Host をエンドポイントの名前に書き換えたため、ブラウザはプロキシを通らずにエンドポイントへつなごうとして失敗した（1006）。元の Host を `X-Forwarded-Host` で渡して直した。
- **Box のプロファイルの持ち主:** Box は、自分以外のユーザーが持つプロファイルを読まない。root が持つ原本を、ラッパーが実行のたびに利用者のフォルダへ写すようにした。

### ほかに分かったこと
- **利用者は自分の Box のポリシーを書き換えられる。** プロファイルは利用者自身が持つ必要があるためである。ラッパーは毎回原本で上書きするが、利用者が `box run` を直接使えば、緩めたポリシーで動かせる。AI エージェントは、Box の規則でプロファイルを書き換えられない。利用者が意図して緩めても、DNS Firewall の許可リストは残る。
- **拡張は、1 回のチャットで本体を複数起動する。** Box の実行が 4 つ同時に増えた。Box は実行ごとにゲートウェイを作るので、MicroVM のメモリの見積もりに入れる。
- **初回の `box run` が遅いことがあった。** 最初の MicroVM の初回は、利用者が待ちを感じる長さだった。2 回目と、作り直した MicroVM の初回（約 10 秒）は速かった。原因は分かっていない。
- **run のフックの本文:** `microvmId` と `runHookPayload`（文字列）の 2 つのキーが届いた。
- **EFS のマウント:** run のフックの中で約 11 秒かかった。watchdog は実験 2 と同じく起動しなかった。
- **SecureString の値は CloudTrail に出ない。** `PutParameter` の記録では、値が `HIDDEN_DUE_TO_SECURITY_REASONS` になっていた。格納した利用者のロールとセッション名は残っていた。
- **CloudFormation の型:** CDK に同梱の検証の型は古く、コネクタの `ElasticIpConfiguration` を知らないという警告を出す。CloudFormation に登録済みの型にはあり、デプロイは通った。

### 再現の手順
1. `cd infra && npm install && npx cdk deploy -c users=<利用者名>` で基盤を作る。
2. 利用者が、[接続用プロキシの README](../proxy/README.md) の手順で、トークンを格納し、`up` でつなぐ。
3. ブラウザで `http://localhost:8000` を開き、ターミナルとチャット欄を試す。

