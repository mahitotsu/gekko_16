# 実験の記録: Lambda MicroVM の作業環境は設計どおりに動くか

**この文書の読み手:** gekko_16 の設計を確かめる人と、PoC の環境を作る人。設計書の「推定」を、どの実験で事実にしたかを辿るために読む。方式そのものは [設計書](design.md) にある。

## 要旨
- **Box と EFS は、追加の OS 権限 `ALL` を付けた MicroVM でだけ動いた（実験 1・2）。** 権限を付けない MicroVM では、root でも Box が起動せず、EFS もマウントできなかった。
- **ブラウザだけで、2 人が別々の作業環境から、Box の中の Claude Code を使えた（実験 4・6）。** ターミナルでも拡張のチャット欄でも推論でき、ログインの画面は出なかった。CloudFront の関数が、署名付きのクッキーで利用者を決め、本人の MicroVM にだけ中継した。起動を待つ時間は 1 分ほどだった。
- **鍵は Box の中に見えず、本人の分しか渡らなかった（実験 5・7・10・12・13）。** PAT のときは、Box の中に本物と違う値だけが見え、専用の KMS の鍵で管理者の復号も拒否された。GitHub App の 3LO に替えた後も、Box の中の Claude Code から push できた。作業環境の権限では、AgentCore Identity を直接は呼べなかった。推論は Bedrock の Haiku 4.5 に固定し、ほかのモデルは IAM が拒否した。 実行ロールを全員で共有しても、仲介は AWS が付けるセッション名の MicroVM の ID で本人を見分け、偽の呼び出し元を拒否した。
- **起動とトークンの発行は CloudTrail のデータイベントに、Box の判定記録は利用者ごとの CloudWatch Logs に残せた（実験 4・5）。** 起動の記録は、既定の管理イベントには残らない。Claude Code 自身のファイル操作は、判定の対象にならない。DNS Firewall のログでは、利用者を見分けられない（送信元が、コネクタの ENI の IP になる）。
- **AI は、囲いの外では推論できない（実験 14）。** 人（dev）から実行ロールの資格情報に届かなくし、Box は別の利用者で動かした。人が Claude Code の本体や自分の Box を起動しても、資格情報がなく止まった。dev が root になれる Docker は外した。AI は、囲いの中でもサーバーを立てられない（実験 8）。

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
- **推論:** 利用者自身の claude.ai のプランのトークン（`claude setup-token`）。利用者が接続用プロキシ（実験 6 で廃止。コミット `6ef5683` の `proxy/`）の `set-credential` で、Parameter Store に SecureString で格納した。
- **入口:** 利用者の PC の接続用プロキシが、`http://localhost:8000` で受けて、MicroVM の 8000 番に中継した。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| 4-1 | 接続用プロキシ経由で VS Code を開く | 合格。画面が開き、WebSocket がつながり、ターミナルが動いた。実行中の Marketplace と Copilot への名前解決は `ENOTFOUND` で止まり、それでも VS Code は動いた |
| 4-2 | ターミナルで `box-claude -p "こんにちは…"` | 合格。応答が返った。新しい MicroVM の初回で約 10 秒 |
| 4-3 | 拡張のチャット欄 | 合格。ログインの画面は出ず、応答が返った。チャットを使った時刻に Box の実行が 4 つ増え、本体が Box の中で動いたことを確かめた |
| 4-4 | Box の中から GitHub に push する | 未実施。次回に行う |
| 4-5 | CloudTrail で、起動とトークンの発行の主体を見る | 不合格。`RunMicrovm`、`CreateMicrovmAuthToken`、`TerminateMicrovm` は、LookupEvents に 1 件も残らなかった |

4-2 の合格の条件のうち、MicroVM の中で「Box の中のトークンが偽の値である」ことは、実験 5 の 5-4 で確かめた。4-4 は実験 5 の 5-1 で、4-5 の起動の記録は 5-3 で、それぞれ確かめた。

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
2. 利用者が、接続用プロキシ（コミット `6ef5683` の `proxy/`）の手順で、トークンを格納し、`up` でつなぐ。
3. ブラウザで `http://localhost:8000` を開き、ターミナルとチャット欄を試す。

## 実験 5（2026-12-11）
### 条件
実験 4 のスタックに、次の 3 つを足した（[infra/](../infra/)、[image/](../image/)）。イメージは版 3.0 になった。
- **判定記録の送り先:** ロググループ `/gekko16/box` と、利用者ごとのストリーム。実行ロールは、本人のストリームにだけ書ける。Box のプロファイルの `[telemetry.cloudwatch_logs]` に、`secret.ref = "aws://"`（MicroVM の実行ロール）を書いた。
- **GitHub の経路:** プロファイルの `[egress.github]` で、`github.com` への git の要求に、ゲートウェイが PAT を basic 認証で付ける。PAT は、利用者が接続用プロキシの `set-credential github-pat` で Parameter Store に格納した。検証用の private リポジトリだけに Contents の読み書きを許す fine-grained PAT を使った。
- **CloudTrail の trail:** 資源の型 `AWS::Lambda::MicrovmImage` のデータイベントだけを、S3 と CloudWatch Logs（`/gekko16/cloudtrail`）に送る。型は [Lambda MicroVMs の監視の文書](https://docs.aws.amazon.com/lambda/latest/dg/microvms-monitoring.html) による。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| 5-1 | チャット欄から、検証用のリポジトリへ clone、commit、push | 合格。push が通り、判定記録に `github.com` への許可が残った |
| 5-2 | Box の判定記録を CloudWatch Logs に送る | 合格。通信の許可・拒否、Box の起動と停止、Claude Code の操作の記録が、利用者のストリームに届いた |
| 5-3 | 起動とトークンの発行を CloudTrail で辿る | 合格。`RunMicrovm` と `CreateMicrovmAuthToken` が、データイベントとして、SSO の利用者のセッション名つきで残った |
| 5-4 | Box の中のトークンが偽の値か | 合格。claude.ai のトークンと PAT のどちらも、Box の中と外でハッシュが違った |
| 5-5 | Box の中から、プロジェクトの外へ書けないか | 合格。シェルでの書き込みはポリシーで拒否され、判定記録に残った。Write ツールでの書き込みは、読み取り専用のファイルシステムで失敗し、判定記録には残らなかった |

5-4 では、値を表示せずに比べるため、同じ値から同じハッシュを出すコマンドを、Box の中と外で実行した。Box の中では `sha256sum` の実行が既定の拒否で止まったため、実行を許された `git hash-object` を使った。

### ほかに分かったこと
- **Claude Code 自身のファイル操作は、Box のポリシーの判定を通らない。** Write ツールと Read ツールは、判定記録に何も残さなかった。守りは、Box がエージェントに見せるファイルシステムが担っていた。
- **エージェントから見えるのは、プロジェクトと Box の保存領域だけだった。** Read ツールでは、次のファイルがどれも「存在しない」と返った。シェルの `ls /` と `ls /home/dev` は、`fs:read` の既定の拒否として判定記録に残った。`/etc` への Write ツールの書き込みは、読み取り専用のファイルシステムで失敗した。Glob ツールはこの環境の Claude Code になく、ディレクトリの一覧は取れなかった。
  - `/etc/gekko16/session.json`（作業環境の設定）
  - `/etc/passwd`
  - `/home/dev/.config/gekko16/box/profile.toml`（Box のプロファイルの写し）
  - `/opt/gekko16/box/profile.toml`（その原本）
  - `/home/dev/.vscode-server/data/Machine/settings.json`（VS Code の Machine の設定）
- **判定記録に、プロンプトの本文は残らない。** Claude Code の操作の記録の `prompt` は `<REDACTED>` で、文字数だけが残った。ツールの記録には、ツールの名前、許可の判断、成否、入出力の大きさが残り、コマンドの本文は残らなかった。
- **Claude Code の本体は、外部のテレメトリの宛先（`http-intake.logs.us5.datadoghq.com`）へ送ろうとした。** Box が許可リストにない宛先として拒否し、記録に残した。
- **データイベントの記録は、CloudTrail に届くまで約 5 分かかった。** 入口のトークンの値と、起動の引数の `runHookPayload` は、`HIDDEN_DUE_TO_SECURITY_REASONS` に伏せられた。どの利用者の環境かは、記録の実行ロールの ARN で分かる。
- **ローカルの判定記録（`records.jsonl`）も残る。** CloudWatch への送り先を足しても、Box は実行ごとの記録をファイルに書き続ける。

### 再現の手順
1. `cd infra && npx cdk deploy -c users=<利用者名>` で、基盤を更新する。
2. 利用者が、接続用プロキシの手順で PAT を格納し、`terminate` の後に `up` で新しいイメージの MicroVM を起動する。
3. チャット欄で、clone、commit、push と、プロジェクトの外への書き込みを頼む。CloudWatch Logs の `/gekko16/box` と `/gekko16/cloudtrail` で記録を見る。

## 実験 6（2026-12-11〜12）
### 条件
実験 5 の基盤に、入口のスタック `Gekko16Edge`（[infra/lib/edge-stack.ts](../infra/lib/edge-stack.ts)、[edge/](../edge/README.md)）を足し、接続用プロキシをやめた。
- **入口:** CloudFront（従量課金、WAF なし、既定のドメイン）。viewer request の CloudFront Functions が、署名付きのクッキーで利用者を決める。そのうえで、KeyValueStore（KVS）から本人の MicroVM の行き先と入口のトークンを引き、要求に付けて中継する。
- **画面:** `/_gekko16/*` は Lambda の関数 URL（OAC 付き）に送る。ログイン（Cognito の Lite、認可コードと PKCE）、起動待ちの画面、秘密を格納する画面を受け持つ。
- **起動と更新:** SQS FIFO（グループは利用者名）とワーカーの Lambda が行う。トークンは 45 分ごとに、EventBridge Scheduler の 1 回だけの予約で発行し直す。MicroVM が一時停止か終了していれば、KVS の行を消して予約をやめる。
- **認可:** ワーカーは操作用のロールを、利用者名を SourceIdentity にして引き受ける。
- **イメージ:** 版 5.0。実験 5 の版に、次を足した。
  - Claude Code の拡張と本体を 2.1.346 にした。版と SHA-256 は、[bump-claude-code.mjs](../image/build/bump-claude-code.mjs) で Marketplace から取る。
  - VS Code のサーバーに、ビルドのときに 3 つの手直しを入れた。起動行に、workspace trust を切る引数を足した。`product.json` と埋め込みの設定では、Marketplace の URL を空にした（[prefetch-vscode.sh](../image/build/prefetch-vscode.sh)）。
  - ラッパーが、Claude Code の初回の案内とフォルダの trust の確認を済ませた状態を、設定ファイルに書く。
  - ターミナルで選んだ文字をコピーする設定と、拡張の自動更新を切る設定を、Machine の設定に入れた。
- **利用者:** alice と bob。1 人が 2 つのブラウザのプロファイルで、両方を演じた。推論には、実験者 1 人の claude.ai のトークンを、2 人の分に使った。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| E-1 | alice が、ブラウザだけで使い始める | 合格。ログイン、起動待ちの画面、英語の VS Code の順に進み、設定の画面で claude.ai のトークンを格納した。チャット欄で応答が返った |
| E-2 | bob が、別のプロファイルで同時に使う | 合格。2 台が同時に動き、bob から alice のファイルは見えなかった |
| E-3 | クッキーなし、偽のクッキー、名前の書き換え、期限切れ | 合格。どれも `/_gekko16/login` への 302 で、MicroVM に届かなかった |
| E-4 | bob のクッキーで、ヘッダーや URL を変えて alice に届くか | 合格。利用者が送った `x-aws-*` と `x-forwarded-host` は関数が捨て、届かなかった |
| E-5 | MicroVM のエンドポイントへ直接 | 合格。トークンなし、他人のトークン、期限切れのトークンは、どれも 403 |
| E-6 | bob の MicroVM の中から、alice の資源に触れる | 合格。トークンの発行、alice の SSM、alice の判定記録は、bob の実行ロールでは拒否された。dev は root になれず、マウントもできない。IAM の評価でも、bob の実行ロールは alice のアクセスポイント経由のマウントを拒否された |
| E-7 | 60 分を超えて使い続ける | 合格。90 分の間に予約でトークンを 2 回更新し、最初のトークンの期限の後も、ターミナル、チャット欄、再読み込みが通った |
| E-8 | MicroVM を終了させてから開く | 合格。起動待ちの画面を通って新しい MicroVM（5.0）が起動し、EFS のファイルが残っていた |
| E-9 | 記録で利用者を見分ける | 合格。CloudTrail の SourceIdentity と、Box の判定記録のストリームで、2 人を分けて辿れた。CloudFront のアクセスログには、クッキーを残さない設定のため、利用者名が入らない |
| E-10 | 起動の途中でタブを閉じる。2 つのタブで開く | 合格。MicroVM は 1 台だけ起動し、タブを閉じても KVS への書き込みと予約まで進んだ。開き直すと、待ちなしで開いた |
| E-11 | タブを閉じて放置する | 合格。1 時間後に一時停止し、次の予約で KVS の行を消した。開き直すと同じ MicroVM が再開し、メモリと `/tmp` が残っていた |

イメージ 5.0 の改善も、alice で確かめた。フォルダの trust の確認と Claude Code の trust の確認は出ず、拡張の Update のボタンも出なかった。ターミナルで選んだ文字は、別の場所に貼り付けられた。

起動待ちの画面に入ってから VS Code が開くまでの時間は、次のとおりだった。

| 場面 | 時間 |
|---|---|
| 新しい MicroVM（4 件） | 17 秒、17 秒、47 秒、61 秒 |
| 一時停止からの再開（2 件） | 31 秒、45 秒 |

ワーカーが KVS に書くまでは 4〜8 秒で、残りは KVS の反映を待つ時間だった。CloudFront のアクセスログでは、書き込みから約 55 秒の間、関数が行き先なしの 302 を返し続けた例があった。

### 途中で直したこと
- **関数の `for...of`:** CloudFront Functions の実行環境は `for...of` を受け付けず、関数の実行時エラーになった。約 5 分の間、すべての利用者の要求が 503 になった。添字の for 文に直した。
- **利用者が送るヘッダー:** 関数が付けるヘッダーと同じ名前のヘッダーを利用者が送ると、502 になった。`updateRequestOrigin` の customHeaders は、要求にある名前と重ねられない。関数の中で、利用者が送った同名のヘッダーを捨てるようにした。
- **起動待ちの文言:** 最初の 2 回の実測（17 秒）から「20 秒ほど」と書いたが、のちに 61 秒かかった。「1 分ほど」に直した。
- **Update のボタン:** サーバーの `product.json` を直しただけでは消えなかった。サーバーとブラウザの両方が、Marketplace の URL を自分の中に埋め込んでいるためである。埋め込みの 6 ファイルも空にした。

### ほかに分かったこと
- **入口のトークンは、期限の後もしばらく通った。** 期限 1 分のトークンは、期限の 32 秒後まで 200 で、62 秒後に 403 になった。
- **新しく発行しても、前のトークンは期限まで使えた。** 一時停止中の MicroVM にも発行できた。
- **期限が切れても、つながっている WebSocket は動き続けた。** 新しい要求だけが `Token authentication failed` で拒否された。
- **MicroVM の状態の変化は、EventBridge に通知されない。** スキーマの登録簿 `aws.events` に、MicroVM のイベントはなかった。このため、ワーカーが予約のたびに状態を問い合わせる。
- **2 回目の一時停止の途中で、MicroVM が終了した例があった。** 状態の理由は `Internal service error.` だった。EFS のファイルは残る。
- **再開しても、VS Code のターミナルは残らなかった。** OS は起動し直しておらず、`serve-web` の外側のプロセスも残っていた。ただし、`serve-web` は画面のつながりがなくなると内側のサーバーを終わらせ、次に画面がつながったときに起動し直した。ターミナルのシェルと、その中で `&` で動かしたプロセスも消えた。
- **2 つのタブで開くと、2 つ目は起動の指示として別に処理された。** 画面が 10 秒単位で作る重複排除 ID が、1 つ目と違ったためである。SQS FIFO が利用者ごとに順に処理するので、2 つ目は動いている MicroVM を見つけ、トークンを発行し直すだけで終わった。
- **MicroVM の中の AWS CLI は、リージョンを指定しないと動かない。** 実行ロールの資格情報は IMDS から取れるが、リージョンは渡されない。
- **CloudFront の定額の Free プランでは、KVS を使えない。** このため、従量課金で WAF なしにした。KVS の読み出しと関数の実行は、月 200 万回まで無料である。書き込みは、1,000 回あたり 1 ドルかかる。
- **OAC 付きの関数 URL への POST には、本文の SHA-256 が要る。** 設定の画面の JS が、`x-amz-content-sha256` を付けて送る。Lambda には `x-forwarded-host` が届かない。
- **Lambda の Node 24 の実行環境から、KVS に書けた。** KVS の API は SigV4A の署名が要り、実行環境の `@aws-sdk/signature-v4a` で足りた。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace Gekko16Edge -c users=<利用者名,…>` で基盤と入口を作る。
2. [入口の README](../edge/README.md) の管理者の手順で、署名の鍵を作り、利用者がパスワードを決める。
3. 利用者が、ブラウザで出力の `Url` を開き、設定の画面でトークンを格納して、チャット欄を試す。

## 実験 7（2026-12-12）
### 条件
実験 6 の基盤で、秘密の書き込みと暗号化を変えた。イメージは実験 6 と同じ版 5.0 で、作り直していない。
- **鍵:** カスタマー管理の KMS の鍵 1 つ（[workspace-stack.ts](../infra/lib/workspace-stack.ts)）。鍵のポリシーは、アカウントには管理の操作だけを許す。暗号化と復号は、SSM を通すこと、暗号化のコンテキストのパラメータの ARN が本人のパスであることを条件に許す。本人は、資格情報のタグ `username` で決める。
- **書き込み:** Cognito の ID プール（拡張フロー）で、ID トークンを一時的な資格情報に換える（[edge-stack.ts](../infra/lib/edge-stack.ts)）。Cognito の利用者名を、タグ `username` に写す。画面の Lambda からは、`ssm:PutParameter` を外した。
- **復号:** 利用者ごとの実行ロールに、タグ `username` を付けた。
- **利用者:** alice と bob。どちらも、設定の画面で claude.ai のトークンを貼り直した。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| K-1 | 設定の画面で、トークンを貼り直す | 合格（alice、bob）。パラメータの鍵が新しい鍵になった。書いた主体は ID プールのロールで、資格情報を得た記録に、本人の利用者名のタグが残った |
| K-2 | Box の中の Claude Code で推論する | 合格（alice、bob）。応答が返り、CloudTrail に本人の実行ロールによる復号の記録が、本人のパラメータの ARN つきで残った。bob は、新しく起動した MicroVM で試した |
| K-3 | 管理者（AdministratorAccess）が、復号して読む | 合格。KMS が、復号を許す資源ベースのポリシーがないとして拒否した |
| K-4 | 他人の分を復号する・書く | 合格。IAM のポリシーの評価で、bob の実行ロールによる alice の分の復号と、bob の資格情報による alice のパスへの書き込みは、どちらも拒否だった。本人の分は許可だった |
| K-5 | ログインから 1 時間後に、設定の画面を開く | 合格。ログインの画面へ送られ、パスワードを求められたあと、設定の画面に戻った |
| R-1 | 作業環境を終了させてから、入口を開く | 合格（alice）。「接続できません」、起動待ち、新しい VS Code の順に出た。ワーカーは、終了した MicroVM を見つけて新しく起動し、5 秒後に行き先を書き換えた |
| R-4 | ログインしていないブラウザで、`/_gekko16/unavailable` を開く | 合格。「接続できません」の画面が返った。起動待ちの画面を開くと、ログインの画面へ送られた |

R-2（動いている作業環境で VS Code を開き直す）と R-3（一時停止した作業環境を開く）は、確かめていない。今回の変更は 5xx のときにだけ効くので、通常の流れは変わらないと判断した。一時停止からの再開は、変更の前に bob で確かめた。

### 途中で直したこと
- **終了した作業環境への中継:** 下の「ほかに分かったこと」の 502 の件を踏まえて、CloudFront のカスタムエラー応答を足した。中継先が 502・503・504 を返すと、`/_gekko16/unavailable` を返し、1 秒後に起動待ちの画面へ送る（[edge-stack.ts](../infra/lib/edge-stack.ts)）。R-1 と R-4 は、この変更の後に試した。
- **暗号化の条件:** IAM のポリシーの評価で、bob の資格情報による alice のパスの暗号化が、許可になった。鍵のポリシーの暗号化の文に、本人のパスの条件を足した。
- **鍵のポリシーの主体:** 最初は、実行ロールの ARN を並べていた。利用者が増えるたびに鍵のポリシーを書き換えずに済むよう、アカウントと、ロール名の条件（`gekko16-exec-*`）に変えた。そのあと、bob の実行ロールによる alice の分の復号が、許可と評価された。実行ロールの IAM の復号の文にも、本人のパスの条件を足した。

### ほかに分かったこと
- **鍵のポリシーの条件で、`${aws:PrincipalTag/username}` が効いた。** 実際の復号で確かめた。このため、利用者ごとに鍵を分けずに済む。
- **ID プールのロールのセッション名には、利用者名が入らない。** セッション名は `CognitoIdentityCredentials` だった。利用者名は、`AssumeRoleWithWebIdentity` の記録のタグで辿る。
- **Cognito のログインの状態も、1 時間ほどで切れた（推定）。** K-5 で、パスワードの入力なしでは通らなかったためである。
- **MicroVM が、一時停止に入るところで終了した。** 起動から 7 時間 53 分で、状態の理由は `Internal service error.` だった。入口は KVS に古い行き先を残したまま中継し、ブラウザには 502 が出た。起動待ちの画面を直接開くと、新しい MicroVM が起動した。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace Gekko16Edge -c users=<利用者名,…>` で、鍵と ID プールを作る。
2. 利用者が、設定の画面でトークンを貼り直す。
3. CloudTrail で、`PutParameter` の主体、`AssumeRoleWithWebIdentity` のタグ、`Decrypt` の主体とパラメータの ARN を確かめる。

## 実験 8（2026-12-12）
### 条件
実験 7 の基盤で、作業環境の中での開発の仕方を確かめた。イメージは版 5.0 で、作り直していない。
- **利用者:** alice と bob。どちらも dev（uid 1000、sudo なし）で、VS Code の端末から試した。
- **開発サーバーの代わり:** `python3 -m http.server 3000`。
- **AI:** VS Code の拡張の Claude Code に、curl を頼んだ。本体は Box の中で動く。
- **端末のプロセス:** bob が、タブを閉じる前に `setsid` で `sleep` を起動した。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| D-1 | `setsid` で起動したプロセスが、タブを閉じたあとも残るか | 合格（bob）。タブを閉じて 1 時間後、serve-web は内側のサーバーを終わらせ、作業環境は一時停止した。開き直したあとも、`setsid` で起動したプロセスは、親が init、セッション ID が自分の PID のまま残っていた |
| D-2 | 端末で動かしたサーバーに、VM の中から届くか | 合格（alice）。別の端末からの curl に応答した |
| D-3 | そのサーバーを、手元のブラウザで見られるか | 見られなかった。VS Code に Ports のビューも、ポートを転送するコマンドもなかった。VS Code の Simple Browser で開いた `127.0.0.1` は手元の PC を指すので、接続が拒否された |
| D-4 | Box の中の AI から、127.0.0.1 に届くか | 届かなかった。3000 番も、VS Code のサーバーの 8000 番も、`curl: access denied: 127.0.0.1` で失敗した。Claude Code 自身の制限を外しても同じだった |
| D-5 | コンテナに要る機能が、dev のまま使えるか | 使えた。overlay と cgroup2 があり、ユーザー名前空間と PID 名前空間を作って `/proc` をマウントできた。コンテナのランタイムは入っていない |

### ほかに分かったこと
- **D-4 の拒否は、Box の判定記録に残らなかった。** curl の実行（`shell:exec`）は許可として残ったが、127.0.0.1 への接続の記録はなかった。Box の文書は、サンドボックスでの拒否はポリシーの判定ではないので、実行の履歴に出ないとしている（[how-box-works](https://github.com/strands-agents/box/blob/main/docs/cli/how-box-works.md)）。
- **Box はポートに関係なく 127.0.0.1 への接続を止める（推定）。** 確かめたのは 3000 番と 8000 番である。Box の文書には、127.0.0.1 への接続を許す設定がない。中でポートを開けないことは、文書に明記されている（[limitations](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)）。
- **AI は、VS Code のサーバーに届かない。** VS Code のサーバーは、接続のトークンなしで 127.0.0.1:8000 で動いている。D-4 で、Box の中から届かないことを確かめた。
- **MicroVM の入口は、要求ごとに行き先のポートを選べる。** ヘッダー `X-aws-proxy-port` で選び、入口のトークンが許すポートに限られる。gekko_16 の入口は、8000 番に固定している。
- **AWS の Lambda MicroVMs の案内は、`ALL` の権限で containerd による入れ子のコンテナを動かせるとしている。** AWS MCP の Lambda MicroVMs のスキルに、この記述がある。開発者ガイドの本文には、この記述を見つけていない。

確かめていないことは、次の 3 つである。

- `&` と `nohup` だけで起動したプロセスが残るか。起動した `sleep 2000` は約 33 分で終わるので、作業環境が動いた約 1 時間のうちに終わっていた。
- コンテナのランタイムを入れて、実際にコンテナを動かせるか。
- 3000 番と 8000 番のほかのポートでも、Box が 127.0.0.1 への接続を止めるか。

### 再現の手順
1. VS Code の端末で、`python3 -m http.server 3000` を動かし、別の端末から `curl -s http://127.0.0.1:3000/` を実行する。
2. 拡張の Claude Code に、同じ curl と、`http://127.0.0.1:8000/` への curl を頼む。
3. 端末で `setsid sleep <秒数> &` を起動し、タブを閉じる。1 時間後に開き直し、`ps -o pid,ppid,sid,args -p <PID>` で残っているかを見る。
4. 端末で `unshare -Urpfm --mount-proc sh -c 'echo ok'` を実行し、`/proc/filesystems` で overlay と cgroup2 を見る。

## 実験 9（2026-12-12）
### 条件
作業環境のイメージに、Docker Engine と Docker Compose を足した（版 6.0）。
- **ランタイム:** AL2023 の `docker` パッケージ（Docker 25）と、Compose の公式のバイナリ（v5.8.1、SHA-256 で照合）。デーモンは、ランチャーが root で起動する（[launcher.py](../image/launcher.py)）。dev は `docker` グループに入れた。
- **イメージ:** ECR のプルスルーキャッシュ（上流は ECR Public）。認証は ECR の credential helper（`docker-credential-ecr-login`）で、実行ロールの資格情報を使う。実行ロールには、`ecr-public/` の下のリポジトリの取得の権限だけを足した（[workspace-stack.ts](../infra/lib/workspace-stack.ts)）。
- **利用者:** alice。新しい版で起動し直した作業環境で、VS Code の端末と、拡張の Claude Code から試した。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| C-1 | デーモンが動くか | 合格。ストレージは overlay2、cgroup v2 で、既定のブリッジのネットワークで動いた |
| C-2 | ECR からイメージを取得し、ポートを公開して端末から届くか | 合格。nginx を取得して起動し、端末からの要求に 200 が返った |
| C-3 | Compose で 2 つのサービスを動かし、サービス名で届くか | 合格。postgres と busybox が起動し、`db` の 5432 番に届いた |
| C-4 | コンテナの中から、許可していない名前を引けるか | 引けなかった（NXDOMAIN）。DNS Firewall がコンテナにも効いた |
| C-5 | コンテナの中から、IMDS に届くか | 届かなかった（3 秒で時間切れ） |
| C-6 | Box の中の AI から、Docker を使えるか | 使えなかった。`/usr/bin/docker` の起動と、ソケットの読み取りが、どちらも Box のポリシーで拒否され、判定記録に残った |

### ほかに分かったこと
- **作業環境の中からは、vCPU が 8、メモリが 16 GB に見えた。** メモリの設定は 4 GB（基準は 2 vCPU）である。負荷時に増える上限の 4 倍が見えている（推定）。コンテナを動かしたあとも、使っているメモリは 0.7 GB ほどだった。Docker 用のディスクは 63 GB だった。
- **VS Code の画面が出てから使えるまで、30 秒ほどかかった。** 画面がサーバーにつながってから、端末のコマンドが動くまで 34 秒だった。この間に、拡張の実行環境の起動に 6 秒、続く VS Code の Agent Host の起動に 10 秒かかった。残りの時間には、利用者が端末を開く操作も含まれる。Agent Host は、起動の直後から `TypeError: i is not a function` を 5 分で約 800 行出した。CPU とメモリには余裕があったので、遅さの原因は資源の不足ではないと判断した。
- **起動待ちの画面は 48 秒出ていた。** 作業環境は 5 秒で用意できたので、大半は CloudFront の KVS の反映の待ちである（推定。実験 6 と同じ傾向）。
- **プルスルーキャッシュが作った ECR のリポジトリは、スタックを消しても残る。** 片付けのときは、別に消す必要がある。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace -c users=<利用者名,…>` で、イメージを作り直す。動いている作業環境は古い版のままなので、終了してから開き直す。
2. 端末で、[edge/README.md](../edge/README.md) の「コンテナを使う」の手順で nginx を動かし、`curl http://127.0.0.1:8080/` を実行する。
3. 拡張の Claude Code に、`docker ps` を頼む。Box の判定記録（/gekko16/box）で、拒否の記録を確かめる。

## 実験 10（2026-12-12〜13）
### 条件
- **推論:** Claude Code を Bedrock で動かした。Box の pack `@box/bedrock`（`sign-in = "aws"`）で、Box の外のゲートウェイが実行ロールで署名する。モデルは推論プロファイル `jp.anthropic.claude-haiku-4-5-20251001-v1:0` に固定した。実行ロールの IAM は、このプロファイルと、その経由の基盤モデルだけを許した（[workspace-stack.ts](../infra/lib/workspace-stack.ts)）。
- **GitHub:** GitHub App を 1 つ作った。権限は Contents の読み書きで、ユーザートークンの期限切れを有効にした。AgentCore Identity に、ワークロード ID と GitHub の資格情報プロバイダーを作った。App のシークレットは、Secrets Manager の利用者が管理するシークレットに置いた（[edge-stack.ts](../infra/lib/edge-stack.ts)）。
- **受け渡し:** トークンの仲介の Lambda（IAM 認証の関数 URL）を置いた（[broker.mjs](../edge/app/broker.mjs)）。作業環境には、トークンを受け取るスクリプトと、ターミナル用の git の credential helper を入れた（イメージ 12.0、[image/bin/](../image/bin/)）。DNS Firewall に `*.lambda-url.ap-northeast-1.on.aws` を足した。
- **利用者:** alice。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| B-1 | Haiku 4.5 を Bedrock で呼べるか | 合格。Converse で応答が返り、VS Code の拡張のチャットでも応答した |
| B-2 | Haiku 4.5 のほかのモデルを、実行ロールで呼べるか | 呼べなかった。ポリシーシミュレーターで、Sonnet 4.6 と Opus 4.6 の推論プロファイルは暗黙の拒否だった |
| B-3 | Claude の 5 系を使えるか | 使えなかった。Haiku 5.5 などは、東京、米国、欧州、シドニー、大阪のどこでも利用契約を結べず（`agreementAvailability` が `NOT_AVAILABLE`）、呼び出しは「not available for this account」で拒否された |
| G-1 | 設定の画面から GitHub と連携できるか | 合格。「GitHub と連携する」から GitHub で許可し、12 秒で画面に戻って連携済みになった |
| G-2 | Box の中の Claude Code から push できるか | 合格。App を入れたリポジトリに、コミットを push できた |
| G-3 | ターミナルの git でトークンが使われるか | トークンは渡った。App を入れていないリポジトリは、private でも public でも 403（`Write access to repository not granted`）で断られた。App を入れた後の clone は、まだ試していない |
| G-4 | 作業環境の実行ロールが、AgentCore Identity と App のシークレットに届くか | 届かなかった。alice と bob の実行ロールで、トークンを得る API（`GetWorkloadAccessTokenForUserId` など 4 つ）と `GetSecretValue` は暗黙の拒否、仲介の関数の呼び出しだけが許可だった |

### ほかに分かったこと
- **作業環境の curl（AL2023）は、`--aws-sigv4` で署名できた。** 資格情報は、curl の設定として標準入力で渡した。コマンドラインに出さずに済む。
- **連携はリンク（GET）で始める必要がある。** 画面の CSP の `form-action 'self'` は、フォームの送信の後に GitHub へ移る動きを止める。
- **ターミナルの git は、1 回の操作で credential helper を 2 回呼んだ。** 仲介の記録には、同じ時刻の受け渡しが 2 件ずつ残った。
- **VS Code の拡張は、最初の応答までモデルの名前を「Sonnet」と表示した。** 応答の後は Haiku の表示に変わった。実際に使うモデルは Haiku 4.5 だけである（B-2）。
- **まだ試していないこと:** 次の 4 つ。
  - alice が始めた連携を、bob が完了させられないこと
  - 管理者がトークンを取り出せるか
  - 8 時間後のトークンの更新
  - Box の中に偽の値しか見えないこと（3LO のトークンで）

### 再現の手順
1. GitHub で GitHub App を作る。権限は Contents の Read and write にし、試すリポジトリにインストールする。手順は [edge/README.md](../edge/README.md) にある。
2. `cd infra && npx cdk deploy Gekko16Workspace Gekko16Edge -c users=<利用者名,…> -c githubClientId=<Client ID>` でデプロイする。
3. 出力の `GithubCallbackUrl` を App の Callback URL に登録し、Secrets Manager の `gekko16/github-app` に App のシークレットを入れる。
4. 設定の画面で連携し、作業環境の Claude Code に push を頼む。仲介の記録（`/gekko16/edge/broker`）で、受け渡しを確かめる。


## 実験 12（2026-12-13）
実行ロールを全員で共有する形に移れるかを、移る前に確かめた。共有ロールでは、IAM のロール名で利用者を見分けられない。そこで、2 つの代わりを試した。
- 利用者は、AWS が付けるセッション名から決める。
- EFS は、仲介が返す本人のアクセスポイント用の資格情報でマウントする。

この実験では、ロールはまだ利用者ごとのままである。

### 条件
- **マウント用のロール:** `gekko16-efs-mount` を作った。
  - 引き受けられるのは仲介の Lambda だけで、付けられるタグはキー `ap` だけにした。
  - 権限は、`elasticfilesystem:AccessPointArn` がタグ `ap` と同じアクセスポイントのときの、マウントと書き込みだけである（[edge-stack.ts](../infra/lib/edge-stack.ts)）。
- **仲介:** パス `/efs` を足した（[broker.mjs](../edge/app/broker.mjs)）。
  - 呼び出し元の実行ロールで利用者を決め、その人のアクセスポイントの ID をタグ `ap` に入れる。SourceIdentity も利用者名にして、マウント用のロールを 15 分だけ引き受ける。
  - 返すのは、`credential_process` の形の資格情報である。
- **実行ロール:** EFS の権限を外した。マウントが通れば、仲介の資格情報を使った証拠になる。
- **作業環境:** イメージ 14.0。
  - root のプロファイル `gekko16-efs` の `credential_process` に、仲介を呼ぶスクリプトを置いた（[image/bin/](../image/bin/)）。
  - マウントのオプションに `awsprofile=gekko16-efs` を足した（[launcher.py](../image/launcher.py)）。
- **利用者:** alice。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| S-1 | セッション名から、MicroVM と利用者を一意に引けるか | 合格。セッション名は `Lambda-microvmsExecutor-` と、MicroVM の ID の先頭 40 文字だった（上限の 64 文字で、末尾の 4 文字が切れる）。worker の記録の ID と前方一致で 1 つに決まる |
| S-2 | タグの条件で、本人のアクセスポイントだけに絞れるか | 合格（ポリシーシミュレーター）。タグと同じアクセスポイントは allowed、別のアクセスポイントとタグなしは implicitDeny だった |
| S-3-1 | 仲介の資格情報でマウントできるか | 合格。マウントに 22 秒かかり、今までの作業ファイルが見えた。仲介は `/efs` で 2 回、本人のアクセスポイント用の資格情報を返した |
| S-3-2 | 記録に、誰のマウントかが残るか | 合格。CloudTrail の `AssumeRole` に、SourceIdentity=alice と、タグ `ap` が残った |
| S-3-3 | 資格情報の期限（15 分）を越えても書き込めるか | 接続が続く限りは書けた。1 分ごとの追記が 78 分続いた。CloudTrail の `AssumeRole` は、マウントのときの 2 件だけで、資格情報は一度も更新されなかった。資格情報が切れた後に接続を張り直せるかは、確かめていない |
| S-3-4 | 一時停止の後、再開でマウントし直せるか | 合格（イメージ 15.0）。一時停止は約 1 時間に及び、資格情報はその間に切れた。再開のときランチャーはマウントが切れていると判定し、仲介の新しい資格情報で 3.7 秒でマウントし直した。利用者のファイルはそのまま見え、再開の後の追記（12:38:52 UTC）も通った |

### 途中で直したこと
- **イメージ 13.0 では、マウントに失敗した。** efs-utils（AL2023 の 4.0.1）は、名前付きのプロファイルの `credential_process` を、システムの Python の botocore でしか実行しない。awscli-2 の botocore は、システムの Python から使えない。`python3-botocore` を足した 14.0 で通った。失敗している間、/workspace にはイメージの中の空のフォルダが見えた。EFS のデータは無事だった。

### ほかに分かったこと
- **セッション名は、MicroVM の中からは変えられない。** 実行ロールを引き受けるのは `lambda.amazonaws.com` で、SourceIdentity とセッションタグは付かない。
- **efs-utils の watchdog は、どの MicroVM でも起動していなかった（12-10 から）。** watchdog は、PID 1 のプロセス名で init の仕組みを見分ける。MicroVM の PID 1 はランチャー（python3）なので、見分けられない。
  - EFS の IAM 認証は、TLS のクライアント証明書に SigV4 の署名を埋めて行う。watchdog は、資格情報が切れる 5 分前に、この証明書を作り直す。
  - watchdog がないと、資格情報が切れた後に接続が張り直されたとき、認証に失敗する見込みである（推定。efs-utils 4.0.1 のソースによる）。
  - 資格情報を 15 分にしたことで、この問題に当たる窓が広がった。
  - イメージ 15.0 で、ランチャーが watchdog を自分で起動するようにした。CloudTrail には、gekko16-efs-mount の `AssumeRole`（SourceIdentity=alice）が、10 分ごとに 2 件ずつ残った。時刻は 10:33、10:43、10:53 UTC である。watchdog が資格情報を取り直していると読める。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace Gekko16Edge -c users=<利用者名,…> -c githubClientId=<Client ID>` でデプロイする。
2. 利用者の MicroVM を終了させ、開き直して新しいイメージで起動する。
3. 起動のログ（`/gekko16/microvm` の `launcher: mount`）、仲介の記録（`/gekko16/edge/broker` の `efs-credentials`）、CloudTrail の `AssumeRole`（`gekko16-efs-mount`）を確かめる。

## 実験 13（2026-12-13〜14）
実行ロールを全員で 1 つにし、利用者の追加をデプロイなしにした。あわせて、登録を招待メールに替え、データの鍵を Cognito の sub（アカウントごとの ID）にした。名前を使い回しても、前の人のデータに届かないようにするためである。

### 条件
- **実行ロール:** `gekko16-exec` を全員で共有する。EFS の権限と、利用者ごとの Parameter Store の権限は持たない（[workspace-stack.ts](../infra/lib/workspace-stack.ts)）。
- **記録:** DynamoDB の表を 2 つ置いた（[edge-stack.ts](../infra/lib/edge-stack.ts)）。
  - `gekko16-users`: 利用者名ごとに、グループの一員か、sub、初期化の状態、アクセスポイント、MicroVM の状態を持つ。
  - `gekko16-microvms`: MicroVM の ID の先頭 40 文字ごとに、利用者、sub、アクセスポイントを持つ。書くのはワーカーだけで、仲介は読むだけである。
- **利用者の特定:** 仲介は、呼び出し元の ARN が `assumed-role/gekko16-exec/Lambda-microvmsExecutor-<40 文字>` のときだけ受け、その 40 文字で記録を引く（[broker.mjs](../edge/app/broker.mjs)）。
- **登録:** 管理者が [admin-user.mjs](../edge/admin-user.mjs) で、利用者名とメールを登録する。Cognito が仮のパスワード（7 日で失効）を招待メールで送る。作業環境を持てるのは、Cognito のグループ `workspace` の人だけである。
- **初期化:** 初回のログインの後、トップページのボタンで初期化する。ワーカーが、本人のアクセスポイント（パス `/users/<sub>`）を作る。
- **sub で分けたもの:** EFS のパス、GitHub のボールトの鍵（`gekko16-<sub>`）、Box のログストリーム（`<利用者>/<sub>`）。
- **片付け:** 片付けの Lambda `gekko16-efs-janitor` を置いた。EFS の `/users` をマウントし、管理者の呼び出しでフォルダを消す。
- **イメージ:** 16.0（共有ロール）、17.0（sub をランチャーに渡す）。
- **利用者:** alice と bob を消して、招待し直した。閲覧だけの利用者に carol を使った。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| T-1 | 招待からの初回ログイン | 合格。招待メールが届き、仮のパスワードでログインすると、パスワードの変更を求められた。変更の後、初期化のカードが出た。前の Cognito のセッションが残るブラウザでは、ログインから抜け出せなかった（下の「途中で直したこと」） |
| T-2 | 名前を使い回したときの分離 | 合格。登録し直した alice のアクセスポイントは `/users/d7b4da08-…`（新しい sub）で、`/workspace` は空だった |
| T-3 | 仲介の利用者の特定 | 合格。仲介は、MicroVM の ID から alice と sub を決め、本人のアクセスポイント用の資格情報を返した。GitHub は、連携し直す前は新しい sub のボールトに対して「未連携」を返した。連携し直した後は「連携済み」を返し、作業環境のターミナルから clone と push が通った（2026-12-14） |
| T-4 | 仲介の拒否 | 合格。仲介の Lambda を直接呼び、偽の呼び出し元を 4 通り試した。記録にない MicroVM、前のロール `gekko16-exec-alice`、形の違うセッション名、別のアカウントである。EFS と GitHub のパスで、すべて 403 だった |
| T-5 | 他人の領域 | 合格（ポリシーシミュレーター）。マウント用のロールは、タグと同じアクセスポイントだけを許した。別のアクセスポイントとタグなしは implicitDeny だった |
| T-6 | 起動の直後の競合 | 合格。2 回の起動とも、仲介の読み直しは 0 回で、マウントは 1 回目で通った（27.3 秒、13.7 秒） |
| T-7 | 一時停止と再開 | 合格。SuspendMicrovm の後、タブの再読み込みで自動で再開した。ランチャーはマウントが生きていると判定し、再開の後の追記も通った |
| T-8 | 閲覧だけの利用者 | 合格。carol はグループの外（member=false）と記録され、初期化も起動もできなかった。ワーカーに carol の依頼は届かなかった |
| T-9 | Box のログ | 合格。ランチャーがストリーム `alice/<sub>` を作り、判定記録がそこに出た |
| T-10 | 利用者を消す | 合格。`delete` で、入口のセッションの行、表の項目、Cognito のユーザーが消え、消した人のクッキーは通らなかった |

### 途中で直したこと
- **移行は 2 回のデプロイに分けた。** 1 回目は、古いロールの出力（Workspace から Edge への参照）と、CDK が作った Cognito のユーザーを残した。ユーザーは RETAIN にした。出力を同じデプロイで外すと、Edge がまだ参照しているため、Workspace の更新が失敗する。2 回目で、古い資源を消した。
- **初期化が、タグ付けの権限で拒否された。** アクセスポイントにタグを付けて作ると、`elasticfilesystem:TagResource` も要る。アクセスポイントの ARN と条件 `elasticfilesystem:CreateAction` で許しても、拒否された。タグは使っていないので、タグなしで作るようにした。
- **失敗した初期化が、同じ利用者の依頼を 16 分止めた。** SQS FIFO は、失敗した依頼を見えない時間（16 分）の後に渡し直し、その間、同じ利用者の後ろの依頼を止める。次のように直した。
  - 初期化の失敗は渡し直さず、画面に出して押し直させる。
  - ほかの失敗は、15 秒後に渡し直す。
  - 初期化中のまま 5 分を過ぎたら、押し直せるようにする。
  - 押すたびのトークンを表に書き、古い依頼を捨てる。
- **前のアカウントの Cognito のセッションが残ると、ログインから抜け出せなかった。** 消した前の alice のセッションが、Cognito のドメインに残っていた。同じ名前の新しい alice がいたので、Cognito はログイン画面を出さずに認可コードを返し、トークンへの交換が 400 で失敗し続けた（推定。画面の Lambda の記録 `token-exchange-failed` による）。失敗の画面の「もう一度ログインする」を、Cognito のログアウトを通してからログインへ戻す経路（`/_gekko16/relogin`）にした。
- **Box のログストリームが、利用者名のままだった。** 登録し直した人の記録が、前の人と同じストリームに混ざる。ストリーム名を `<利用者>/<sub>` にした（イメージ 17.0）。

### ほかに分かったこと
- **RunMicrovm で、AWS の側に身元を載せる手段はない。** RunMicrovm にタグの項目はない。実行ロールのセッション名、SourceIdentity、セッションタグも指定できない（SDK 3.1189.0 の型と API リファレンス）。`runHookPayload` は MicroVM の中にしか届かない。外の相手が確かめられる手がかりは、セッション名の MicroVM の ID だけである。
- **EFS の `/users` は root の持ち物である。** 利用者のフォルダの持ち主は uid 1000 だが、フォルダを消すには `/users` への書き込みが要る。片付けの Lambda は、uid 0 のアクセスポイントで入り、`ClientRootAccess` を、そのアクセスポイント経由に限って許した。
- **消した利用者の GitHub の連携は、ボールトに残る。** 前の版の鍵（`gekko16-alice`）は、使われないまま残った。消す API は確かめていない。新しいアカウントは sub が違うので、届かない。

### 未確認
- **再ログインの直し（`/_gekko16/relogin`）が効くか。** carol を消した後に試したが、Cognito がそのままログイン画面を出したので、直した経路を通らなかった。同じ名前の人がいないためと読める（推定）。確かめるには、次の手順が要る。
  1. 利用者を招待してログインする。
  2. `delete` で消す。
  3. 同じ名前で招待し直す。
  4. 同じブラウザで「もう一度ログインする」を押す。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace Gekko16Edge -c githubClientId=<Client ID>` でデプロイする。
2. `node edge/admin-user.mjs add <名前> <メール>` で招待し、招待メールから初回のログイン、初期化、起動まで進める。
3. ワーカーの記録（`/gekko16/edge/worker` の `setup` と `run`）、仲介の記録（`/gekko16/edge/broker` の `broker-caller`（EFS）と `broker`（GitHub））、ランチャーの記録（`/gekko16/microvm` の `mount` と `box log stream`）を確かめる。
4. T-4 は、仲介の Lambda を `lambda invoke` で直接呼び、`requestContext.authorizer.iam.userArn` に偽の ARN を入れる。

## 実験 14（2026-12-14〜15）
推論に使える資格情報を門番だけが持つ形にし、AI を囲いの外で動かせなくした。それまでは、人のプロセスと門番が同じ OS の利用者 dev で動き、人も IMDS から実行ロールの資格情報を取れた。そのため、人がターミナルで Claude Code の本体を直接起動すると、AI は Box の外で Bedrock を呼んで動けた。

### 条件
- **OS の利用者:** 人は dev（uid 1000）、Box は agent（uid 1001、dev のグループにも入る）で動かす（[Dockerfile](../image/Dockerfile)）。
- **IMDS の規則:** ランチャー（root）が、起動のたびに nftables の規則を入れ、dev から 169.254.169.254 への送信を捨てる。続けて、dev から届かないことを curl で確かめ、届けば VS Code を起動しない（[launcher.py](../image/launcher.py)）。
- **agent で動かす口:** ランチャーが Unix ソケット `/run/gekko16/agent.sock`（root:dev、0660）で依頼を受ける。agent も dev のグループにいるので、つないだ相手の uid を SO_PEERCRED で確かめ、dev に限る。受ける依頼は 2 つだけである。
  - `box-claude`: Box で Claude Code を動かす。作業のフォルダが /workspace の中のときだけ受ける。
  - `github-token`: 仲介から GitHub のトークンを受け取る。

  dev の入口（`/opt/gekko16/bin/` の `box-claude`、`gekko16-github-token`）は、標準入出力の fd をソケットで渡し、終了コードを受け取る（[gekko16-agent](../image/bin/gekko16-agent)）。本体は `/opt/gekko16/libexec/` に置き、agent で動く。
- **Docker:** 外した。dev は `docker` グループに入らない。
- **Box の git:** プロファイルの `[tool.git.env]` で、safe.directory を渡す（[profile.toml](../image/box/profile.toml)）。
- **イメージ:** 18.0〜23.0。試験は 23.0 で行った（S-8 のほかは 22.0）。

### 結果
| # | 検査 | 結果 |
|---|---|---|
| S-1 | dev から IMDS | 合格。000（届かない）。agent からは 200 |
| S-2 | dev がターミナルで Claude Code の本体を直接実行する | 合格。`Could not load AWS credentials` で止まった。AWS CLI も `NoCredentials` |
| S-3 | dev が自分で書いたプロファイルで `box run` を使う | 合格。Box の門番が資格情報を取れず（IMDS への接続が 1 秒で時間切れ）、起動の前に止まった |
| S-4 | agent で動かす口 | 合格。ソケットは dev のグループにだけ開いている。sudo はない。許していないコマンド（`/usr/bin/id`）は 126 で拒否された |
| S-5 | Docker | 合格。`docker` も `docker` グループもない |
| S-6 | Box の Claude Code | 合格。ターミナルの `box-claude` と、拡張のチャット欄が応答した |
| S-7 | 人の git | 合格。ターミナルの fetch が通った |
| S-8 | AI の git | 合格。Box の中の Claude Code が、commit と push を 1 回で通した |
| S-9 | dev から agent のプロセスを覗く | 合格。`/proc/<pid>/environ` は Permission denied、ptrace は拒否された |

### 途中で直したこと
- **sudo と rootless の Docker が動かなかった。** Lambda MicroVMs は、MicroVM の最初のプロセスに NoNewPrivs を付ける（ランチャーの `/proc/self/status` で 1）。子のプロセスにも引き継がれるので、setuid とファイルの権限（capability）が効かない。sudo は動かず、rootless の Docker は newuidmap が uid を割り当てられずに起動を繰り返した（イメージ 18.0、19.0）。sudo を、ランチャーの Unix ソケットに替えた。Docker は外した。
- **iptables の owner の照合が使えなかった。** カーネルに xt_owner がなく、`-m owner` が失敗した。reject の部品（nft_reject）もない。nftables の `meta skuid` と drop を使った。
- **規則を「root と agent だけを通す」形にすると、VS Code に届かなかった（イメージ 18.0〜20.0）。** MicroVM の中には Lambda の中継（uid 991）があり、外からの要求を 127.0.0.1:8000 へ渡す。この中継は、169.254.169.254 の 80 番とつなぎっぱなしの接続を持つ。規則がこの接続を捨てたので、入口は 502 を返し続けた。数えるだけの規則にした 21.0 で、中継から 8000 番への接続が現れ、VS Code が開いた。規則を「dev の通信だけを捨てる」形に直した（22.0）。
- **Box の中の git が「持ち主が違う」で止まった（22.0）。** @box/git は、`GIT_CONFIG_NOSYSTEM=1` でシステムの git の設定を読まない。そのため、イメージの `/etc/gitconfig` に入れた safe.directory が効かなかった。作業のファイルの持ち主は dev（EFS のアクセスポイントが 1000 に固定する）で、Box を動かすのは agent である。プロファイルで、git の環境変数として safe.directory を渡した（23.0）。

### ほかに分かったこと
- **`docker` グループの利用者は root になれた。** dev が特権のコンテナで、ホストの `/` を chroot し、PID 1 の名前空間に入れた（実験の前の確認、イメージ 17.0）。
- **起動してから VS Code が開くまで、約 1 分かかる。** 中継から 8000 番への接続は、起動の 30〜60 秒後に現れた。IMDS の規則がない 21.0 でも同じだった。
- **dev の umask は 002 である。** dev のグループに agent がいるので、Box は、dev が作ったグループ書き込みのプロファイルを拒んだ。
- **Box の中のシェル（strands-shell）は、`$(cat <<'EOF' … EOF)` を解釈しない。** Claude Code は、commit のメッセージの書き方を変えて回り込んだ。
- **残る道:** IP を直接指定して、外のサーバーを経由して Anthropic の API に届く道は、DNS Firewall の範囲の外として残る（設計書の非目標）。

### 再現の手順
1. `cd infra && npx cdk deploy Gekko16Workspace -c githubClientId=<Client ID>` でデプロイする。
2. ランチャーの記録（`/gekko16/microvm`）で、イメージを作るときの `imds: dev=000 agent=200` を確かめる。
3. 作業環境のターミナル（dev）で、S-1〜S-7 と S-9 を実行する。S-3 は、プロファイルを umask 077 で写し、GitHub と MCP の節を消してから `box run` に渡す。
4. 拡張のチャット欄で、S-6 と S-8 を確かめる。
