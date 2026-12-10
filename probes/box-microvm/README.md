# Box と EFS のプローブ（Lambda MicroVM）

**この文書の読み手:** 実験 1・2 をやり直す人。Lambda MicroVM の中で、Strands Box と EFS が動くかを確かめるプローブである。結果は [実験の記録](../../docs/findings.md) にある。

## 中身
| ファイル | 役割 |
|---|---|
| `Dockerfile` | 基盤は `public.ecr.aws/lambda/microvms:al2023-minimal`。Box Core（arm64）、amazon-efs-utils、python3 を入れる |
| `box-release.env` | Box の版と SHA-256。ビルドのときに照らし合わせる |
| `policy.dw` | `api.github.com` だけを許し、IMDS とリンクローカルのアドレスを拒む |
| `probe.py` | 8080 番で検査、9000 番でライフサイクルのフックを受ける。任意のコマンドは実行しない |

## 検査の URL
どれも GET で、`X-aws-proxy-auth` にトークン、`X-aws-proxy-port: 8080` を付けて呼ぶ。

| URL | 確かめること |
|---|---|
| `/env` | カーネル、権限、seccomp、`/proc` のマウント、Box の版 |
| `/box/allow`、`/box/deny`、`/box/imds`、`/box/efs` | Box の中で決まったコマンドを動かす。`?as=root` で root として動かす |
| `/imds` | Box の外から IMDSv2 を引く。資格情報の値は返さない |
| `/dns?fs=<ファイルシステム ID>` | 決まった名前を解決する |
| `/efs/mount?fs=<ID>&ap=<アクセスポイント ID>` | IAM 認証と TLS でマウントする |
| `/efs/write?content=<文字列>`、`/efs/read` | EFS に書いて読む |
| `/hooks` | 届いたライフサイクルのフック |

## 片付け
MicroVM の終了 → イメージ → コネクタ → DNS Firewall → EFS → VPC 一式 → IAM → S3 → ロググループの順に消す。コネクタを消すと、その ENI と公開 IP も消える。最後に、公開 IP の一覧と、`Project=gekko16-probe` のタグで、残りがないかを確かめる。
