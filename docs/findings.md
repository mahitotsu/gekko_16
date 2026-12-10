# 実験の記録: Box と EFS は Lambda MicroVM の中で動くか

**この文書の読み手:** gekko_16 の設計を確かめる人と、PoC の環境を作る人。設計書の「推定」を、どの実験で事実にしたかを辿るために読む。方式そのものは [設計書](design.md) にある。

## 要旨
- **Box は、追加の OS 権限 `ALL` を付けた MicroVM でだけ動いた。** 権限を付けない MicroVM では、root でも Box が起動しなかった。
- **EFS は、`ALL` の MicroVM でマウントでき、一時停止と再開、作り直しをまたいで内容が残った。** 権限を付けない MicroVM では、マウントできなかった。
- **Box の判定、IMDS の遮断、DNS Firewall は、設計どおりに効いた。**
- **DNS Firewall のログでは、利用者を見分けられない。** 送信元が、コネクタの ENI の IP になるためである。
- **このため、方式は Lambda MicroVMs のまま続けられる。** ただし、`ALL` の権限が前提になる。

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
