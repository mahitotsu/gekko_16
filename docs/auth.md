# gekko_16 の認証と認可は、実行ロールの IAM を起点にし、外部へは変換して渡す（方式の整理）

**この文書の読み手:** gekko_16 を作る人と、設計をレビューする人。IAM と OAuth の基本は分かるが、gekko_16 の作業環境がどの身元を持つかは知らない人を想定する。新しい外部サービスや MCP サーバーをつなぐときに、どの認証・認可の仕組みを使うかを、この文書で決める。全体の設計は [設計書](design.md) にある。

## 要旨
- **作業環境の身元の起点は、実行ロールの 1 つだけ:** MicroVM には、全員で共有する実行ロール `gekko16-exec` の一時的な資格情報が届く。GitHub のトークン（8 時間）も、使うときにだけ Box の外に届く。Cognito のトークンは、ログインの直後に捨てており、作業環境には届かない。
- **AWS の内側は IAM で呼ぶ:** AWS のサービスと自前の API は、実行ロールの SigV4（AWS の要求の署名）で呼ぶ。署名は Box の外で行い、Box の中の Claude Code は資格情報に触れない。
- **外部へは、IAM から変換して渡す:** GitHub など、利用者の同意が要る SaaS のトークンは、AgentCore Identity のボールトに置く。ボールトは、トークンの保管庫である。取り出すのは自前の Lambda で、その利用者の分だけを取る。JWT しか受け付けない相手には、STS が実行ロールから発行する短命の JWT を使う見込みである（未確認。[8 節](#8-未確認の点は作る前に試す)）。
- **利用者は、検証済みの呼び出し元だけで特定する:** 自前の Lambda は、IAM が検証した呼び出し元の ARN から MicroVM の ID を取る。そのうえで、ワーカーが書いた記録で利用者を決める。要求の本文やヘッダーの値は信じない。実行ロールを共有するので、AWS の記録に残る身元は MicroVM の ID までである。Box のログストリームも、IAM では本人の分に絞れない（[5 節](#実行ロールは全員で共有しmicrovm-の-id-で利用者を分ける)）。
- **GitHub MCP は、この規則で作る:** 中継の Lambda を新しく作り、git の仲介 Lambda と同じ方法で利用者を特定し、同じボールトのトークンを使う。AgentCore Gateway を前に置けるかは、試してから決める（[6 節](#6-github-mcp-は中継の-lambda-で利用者を特定し同じボールトのトークンを使う)）。

## 1. 作業環境の身元の起点は、実行ロールの 1 つだけ
gekko_16 の身元は、人がブラウザで使うものと、作業環境が使うものに分かれる。両者は、資格情報としてはつながっていない。作業環境は、ログインした人の身元（Cognito のトークン）を持たない。持つのは、全員で共有する実行ロールと、実行ロールで取り出した GitHub のトークンである。作業環境の中で、人と AI のどちらに何が見えるかは、[設計書 3 節](design.md#microvm-の中で人の領分と-ai-の囲いを分ける)にまとめてある。

![身元と資格情報の地図。人はブラウザで Cognito にログインし、画面の Lambda が自前のクッキーに換える。作業環境は実行ロールと、それで取り出した GitHub のトークンを Box の外に持ち、Box の中には資格情報がない](figures/auth-identities.svg)

| 場所 | 持つもの | 期限 | 根拠 |
|---|---|---|---|
| ブラウザ | 画面の Lambda が署名したセッションのクッキー | 8 時間 | [edge/app/web.mjs](../edge/app/web.mjs)、[edge/app/lib.mjs](../edge/app/lib.mjs) |
| CloudFront（KeyValueStore） | MicroVM への中継に付ける入口のトークン | 60 分。45 分ごとに更新する | [edge/app/worker.mjs](../edge/app/worker.mjs) |
| 画面の Lambda | Cognito の ID トークン（ログインの直後に検証し、利用者名、sub、所属グループを取り出して捨てる） | 1 時間 | [edge/app/web.mjs](../edge/app/web.mjs) の `callback` |
| MicroVM（Box の外） | 実行ロール `gekko16-exec` の一時的な資格情報。セッション名に MicroVM の ID の先頭 40 文字が入る。Box を動かす agent が IMDS から取る。規則が dev の通信だけを捨てるので、人（dev）からは届かない | Lambda MicroVMs が自動で更新する | [infra/lib/workspace-stack.ts](../infra/lib/workspace-stack.ts)、`RunMicrovm` の `executionRoleArn` |
| MicroVM（Box の外） | GitHub のトークン。Claude Code の起動のたびに仲介の Lambda から受け取り、ラッパー（agent で動く）の環境変数に置く。ターミナルの git には、credential helper が毎回ランチャーの口に頼み、agent が受け取って渡す。ディスクには書かない | 8 時間 | [image/libexec/box-claude](../image/libexec/box-claude)、[image/bin/git-credential-gekko16](../image/bin/git-credential-gekko16) |
| Box の中（Claude Code） | なし。Box のゲートウェイが、外への要求に資格情報を付ける | なし | [image/box/profile.toml](../image/box/profile.toml) |

次の 2 つは、作業環境に届かない。

- **Cognito のアクセストークンとリフレッシュトークン:** 画面の Lambda は、ログインのときに ID トークンだけを使い、どれも保存しない。
- **ID プールのロール `gekko16-secrets-writer`:** PAT を登録する画面のために作ったロールで、今は使っていない。消す予定である（[設計書 10 節](design.md#10-未決事項)）。

入口のトークン（`CreateMicrovmAuthToken`）は、CloudFront から MicroVM への中継だけに使う。このトークンで AWS の API は呼べない。

### ログインと作業環境は、利用者名と sub で結ばれる
作業環境は、Cognito でログインした人を直接は知らない。ログインから作業環境までは、Edge の 3 つの部品が利用者名を受け渡して結ぶ。データを分ける ID には、利用者名ではなく Cognito の sub（アカウントごとに変わらない ID）を使う。

| 段 | 部品 | 受け取るもの | 次へ渡すもの |
|---|---|---|---|
| 1. ログイン | 画面の Lambda（BFF） | Cognito の認可コード。トークンに換え、ID トークンを検証して、利用者名、sub、所属グループを取り出す | セッション ID だけを入れた cookie。KVS にセッションの行を、DynamoDB の表 `gekko16-users` に、sub と、グループ `workspace` の一員か（`member`）を書く。トークンはどれも捨てる |
| 2. 中継 | CloudFront Functions | cookie。セッション ID のハッシュで KVS の行を引き、利用者名を得る | その利用者の MicroVM の行き先と入口のトークン（KeyValueStore から引く）。cookie は消してから中継する |
| 3. 起動 | ワーカーの Lambda | 起動の指示（利用者名） | 共通の設定（`/gekko16/workspace/config`）の実行ロールと、表から引いた sub とアクセスポイントのペイロード。MicroVM の ID と利用者の対応を、表 `gekko16-microvms` に書く |

このため、作業環境の中で分かるのは、次の 2 つだけである。

- **利用者名と sub:** 起動時のペイロードから `/etc/gekko16/session.json` に書かれる。表示と設定に使う名札で、身元の証明ではない。
- **実行ロールのセッション:** AWS が保証する身元で、AWS の操作と自前の Lambda の判定に使う。セッション名の MicroVM の ID は、MicroVM の中の処理からは変えられない。

作業環境を持てるかは、Cognito のグループ `workspace` に入っているかで決まる。管理者が [edge/admin-user.mjs](../edge/admin-user.mjs) で登録し、利用者を足すのにデプロイは要らない。画面の Lambda は、ログインのたびに、グループの一員かと sub を表に書く。記録の sub がログインの sub と違えば、同じ名前で登録し直した別の人である。このときは、表の初期化の状態、アクセスポイントの ID、MicroVM の状態を消し、初期化からやり直させる。前のアクセスポイントは EFS に残り、消すのは `admin-user.mjs delete` である。EFS のパス、ボールトの鍵、Box のログストリームは sub で分けるので、名前を使い回しても前の人のデータには届かない。

この結び付きを守るのは、KeyValueStore（セッションの行と行き先）と、DynamoDB の 2 つの表である。表 `gekko16-microvms` に書くのはワーカーだけで、仲介の Lambda は読むだけである。実行ロールの操作の記録に残るのは、セッション名（MicroVM の ID）までである。利用者は、ワーカーの記録と照らし合わせて知る。ワーカーの `RunMicrovm` の記録（SourceIdentity が利用者名）とも照らし合わせられる見込みだが、MicroVM の ID が残るかは確かめていない。

### 画面の Lambda は BFF で、トークンをブラウザに渡さない
画面の Lambda は、ブラウザの代わりに Cognito とやりとりする BFF（Backend for Frontend）である。ブラウザに渡るのは認可コードと自前の cookie だけで、Cognito のトークンは画面の Lambda の外に出ない。

- **クライアントの種類:** Cognito のアプリクライアントは、クライアントの秘密を持つコンフィデンシャルクライアントにした。秘密は Secrets Manager に置き、画面の Lambda だけが読む。PKCE も続けて使う。
- **cookie の形:** cookie には、推測できない乱数（セッション ID）だけを入れる。有効かどうかは、KeyValueStore の行 `s:<SHA-256(セッション ID)>` で決まり、行には利用者名と期限を置く。KeyValueStore にはハッシュだけを置くので、中身を読めても cookie は作れない。
- **失効:** セッションは 1 人 1 つで、新しいログインで前の行を無効にする。ログアウトでも行を消すので、控えた cookie はその場で使えなくなる。CloudFront のエッジに変更が届くまで、数秒から 1 分ほどかかる。この間は、前の cookie もエッジで通る。失効が少し遅れるだけで、誤った利用者を通すことはないので、この遅れを受け入れる。
- **終わりを知らせる:** 新しいログインは、前の行を消さずに「別の場所でログインした」印に書き換える。cookie があるのに通らないとき、エッジの関数は `/_gekko16/ended` へ送る。画面の Lambda は、cookie のハッシュで元のストアを読み、理由（別の場所でログインした・期限切れ・それ以外）を表示して cookie を消す。URL の値では理由を決めない。印は、その利用者の次のログインで消すので、行は 1 人あたり 2 つまでである。
- **ログインに失敗したとき:** 失敗の画面の「もう一度ログインする」は、`/_gekko16/relogin` で Cognito のログアウトを通してからログインへ戻す。消した利用者の Cognito のセッションが残ると、ログインの画面が出ずに失敗し続けるためである。この直しは、まだ確かめていない（[8 節](#8-未確認の点は作る前に試す)）。
- **確かめる場所:** CloudFront Functions は、エッジにある KeyValueStore の写しを読む。画面の Lambda は、us-east-1 にある元のデータを読み、結果を 30 秒だけ覚える。

## 2. 身元の形は 4 つあり、IAM を起点にして変換できる
外部とつなぐときに使える身元の形は、次の 4 つである。gekko_16 では、IAM を起点にし、ほかの形は必要なときに IAM から作る。

| 形 | 発行元と期限 | 作業環境に届くか | 受け取る側の検証 |
|---|---|---|---|
| IAM の一時的な資格情報（SigV4） | STS。自動で更新される | 届いている（実行ロール） | AWS が署名を検証する。AWS の外では使えない |
| STS が発行する JWT | STS の `GetWebIdentityToken`。60〜3600 秒 | 実行ロールから作れる（アカウントで有効にする操作が要る） | 受け取る側が、アカウント固有の発行者の公開鍵で署名を検証する |
| Cognito のアクセストークン | Cognito。1 時間 | 届いていない。届けるには、更新の仕組みが要る | 受け取る側が、ユーザープールの公開鍵で署名を検証し、`client_id` と `scope` を確かめる |
| 外部サービスのトークン（3LO で得るもの） | 外部サービス。GitHub の場合は 8 時間で、リフレッシュトークンは渡さない | Box の外にだけ届く。自前の Lambda が、その利用者の分だけを渡す | 外部サービスが検証する |

Cognito の ID トークンは、この表に入れていない。ID トークンは、ログインを受けたクライアント（画面の Lambda）が、ログインした人を知るためのものである。宛先（`aud`）はクライアント自身で、下流の API に権限を示すために渡すものではない。下流に渡すのは、宛先がその API であるアクセストークンである。

3LO（three-legged OAuth）は、利用者の同意を得て、その利用者の代わりにトークンを得る OAuth の認可コードフローである。変換の道は、次の 3 つがある。

- **IAM から STS の JWT へ:** 実行ロールが `GetWebIdentityToken` を呼ぶ。JWT の `sub` は呼び出し元の IAM の ARN、`aud` は指定した宛先になる。IAM ポリシーで、宛先と期限を絞れる（[Getting started with outbound identity federation](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_outbound_getting_started.html)）。使うには、アカウントで `EnableOutboundWebIdentityFederation` を実行する必要があり、gekko_16 ではまだ有効にしていない。
- **Cognito の ID トークンから IAM へ:** ID プールで、ID トークンを一時的な資格情報に換える。ID プールの仕様で ID トークンを使い、換えるのはトークンを受け取ったクライアント（画面の Lambda）自身である。PAT の登録で使ったが、今は使っていない。
- **IAM から外部サービスのトークンへ:** 自前の Lambda が、呼び出し元の ARN に含まれるセッション名（MicroVM の ID）で利用者を特定する。照らし合わせる先は、ワーカーの記録である。そのうえで、AgentCore Identity のボールトからその利用者のトークンを取る。git の仲介 Lambda がこの形である（[設計書 5-5](design.md#github-のトークンはボタン-1-つの連携で得てagentcore-identity-に置く)）。

## 3. 呼び出し先は 6 つのパターンに分かれる
作業環境から呼ぶ先を、認証の形で 6 つに分ける。新しい呼び出し先は、どのパターンに当たるかを決めてから、下の表の方式を使う。

| パターン | 例 | 使う身元の形 | 利用者の特定 |
|---|---|---|---|
| 1. AWS のサービス | Bedrock、SSM、CloudWatch Logs | IAM（実行ロール） | IAM が検証する |
| 2. 自前の API | git の仲介 Lambda、MCP の中継 Lambda | IAM（実行ロール） | 自前の Lambda が、呼び出し元の ARN に含まれるセッション名と、ワーカーの記録で特定する。Gateway を経由する場合は 6 節 |
| 3. 利用者の同意が要る SaaS | GitHub、Slack、Jira | 外部サービスのトークン（ボールト） | 自前の Lambda がパターン 2 と同じ方法で特定し、その利用者のトークンを取る |
| 4. OIDC の連携を受け付けるサービス | 他のクラウド、HashiCorp Vault、自社の API | STS の JWT | 受け取る側が、JWT の `sub` クレーム（呼び出し元の ARN）で特定する。共有ロールで利用者を分けられるかは未確認 |
| 5. OAuth で守られたリモートの MCP | GitHub MCP、Atlassian の MCP | パターン 3 と同じ | パターン 3 と同じ。中継の Lambda が受け持つ |
| 6. 社内の IdP の利用者そのものを求めるサービス | 社内の SSO で守られた業務システム | 社内の IdP の JWT | 今の方式では扱えない（[5 節](#5-推奨はiam-を起点にし外部へは変換して渡す)の前提 2） |

どのパターンでも、資格情報は Box の外にとどめる。Box のゲートウェイが付けるか、自前の Lambda が付ける。Box の中の Claude Code には、本物の値を渡さない。

## 4. OAuth は汎用だが、作業環境に長い秘密が要る。IAM は手堅いが、AWS の外では通じない
作業環境の身元を、OAuth（Cognito のアクセストークン）にするか、IAM にするかを、5 つの観点で比べた。STS の JWT は、IAM を起点にしたまま OAuth の相手とつなぐ橋になるので、右端の列に置いた。

| 観点 | Cognito のアクセストークンを作業環境に届ける | IAM（実行ロール） | IAM から STS の JWT を作る |
|---|---|---|---|
| つなげる相手 | JWT を受け付ける相手すべて。MCP の認可の仕様も OAuth を前提にする | AWS と、IAM で守った自前の API だけ | JWT を受け付ける相手のうち、発行者を登録できるもの |
| 作業環境に置く秘密 | 1 時間で切れるので、リフレッシュトークン（Cognito の既定で 30 日有効な、長い秘密）を置くことになる | なし。Lambda MicroVMs が自動で更新する | なし。必要なときに実行ロールで作る |
| 本人の確かさ | 人のログインに結び付く | MicroVM に結び付く。利用者は、ワーカーの記録で決まる。人のログインとは結び付かない | IAM と同じ |
| 記録 | 受け取る側の記録だけ | CloudTrail に、セッション名（MicroVM の ID）付きで残る | STS の発行が CloudTrail に残る |
| Box との相性 | トークンの更新を Box の外で行う仕組みを、新しく作る必要がある | Box が `aws://` で署名する（確かめ済み） | 実行ロールで作れるので、Box の外のスクリプトで足りる（推定。未確認） |

この比較から、次の 2 点が分かる。

- **OAuth の汎用性には、作業環境に長い秘密を置く代償が伴う:** 作業環境では Claude Code が動く。そのため、プロンプトインジェクションで中身を読まれうる前提で設計している（[設計書 1 節](design.md#1-背景と範囲)）。リフレッシュトークンを置くと、漏れたときの影響が、既定で 30 日続きうる。GitHub のトークンも Box の外に置いているが、8 時間で切れ、更新に使えるリフレッシュトークンは作業環境に来ない。避けたいのは、長く使える更新用の秘密である。
- **IAM の弱点（AWS の外で通じない）は、変換で補える:** パターン 3 と 5 は、自前の Lambda がボールトのトークンに変換する。パターン 4 は、STS の JWT に変換する。変換できないのは、パターン 6 だけである。

## 5. 推奨は、IAM を起点にし、外部へは変換して渡す
上の比較から、次の 6 つを方針にする。

1. **作業環境の身元の起点は、実行ロールに 1 本化する。** Cognito のトークンは作業環境に入れない。外部サービスのトークンは、期限の短いアクセストークンだけを Box の外に渡す。
2. **AWS の内側は、IAM で呼ぶ。** AWS のサービス、自前の API、AgentCore Gateway が当たる。署名は Box の外で行う。
3. **JWT しか受け付けない相手には、STS の JWT を使う。** 宛先（`aud`）を相手ごとに 1 つに絞り、期限を 5 分にする。Cognito のトークンは使わない。この方針は未確認で、パターン 4 の相手が出てきたときに試す（[8 節](#8-未確認の点は作る前に試す)）。
4. **利用者の同意が要るトークンは、AgentCore Identity のボールトに置く。** 取り出すのは自前の Lambda だけで、利用者は、呼び出し元の ARN に含まれるセッション名と、ワーカーの記録からだけ特定する。
5. **下流に渡すトークンは、宛先がその相手であるものに限る。** OAuth の相手にはアクセストークンを渡し、ID トークンは渡さない。ID トークンは、ログインを受けた画面の Lambda の中だけで使う。
6. **自前の Lambda は、どれも同じ形にする。** 関数 URL を IAM 認証で守り、実行ロールに `lambda:InvokeFunctionUrl` と `lambda:InvokeFunction` を許す（両方が要る。[infra/lib/edge-stack.ts](../infra/lib/edge-stack.ts)）。利用者の特定は、[edge/app/broker.mjs](../edge/app/broker.mjs) の `CALLER` の正規表現と `microvmOf` と同じにする。

この方針は、次の前提に立つ。前提が崩れたら、方針を見直す。

- **前提 1: MicroVM と利用者の記録は 1 対 1 で、書ける部品が限られている。** 表 `gekko16-microvms` を書くのはワーカーだけである。その元になる表 `gekko16-users` を書くのは、画面の Lambda、ワーカー、管理者のスクリプトだけである。書ける部品が増えるか、セッション名を MicroVM の中から変えられるようになると、利用者を取り違えうる。
- **前提 2: 社内の IdP の利用者の身元が要る相手（パターン 6）は、まだない。** 出てきたら、IAM の信頼された身元の伝播（trusted identity propagation。セッションに人の身元を載せる IAM の機能）か、Cognito（または社内の IdP）のアクセストークンを作業環境に届ける方式を検討する。
- **前提 3: Box のゲートウェイが、作業環境の中で資格情報を付ける唯一の場所である。** Box の仕様が変わり、Box の外で署名できなくなれば、方針 2 が成り立たない。

### 実行ロールは全員で共有し、MicroVM の ID で利用者を分ける
以前は、利用者ごとに実行ロール `gekko16-exec-<利用者>` を作っていた。利用者を足すたびに CDK のデプロイが要るので、実行ロールを 1 つにして全員で共有する形に移した。IAM のロールを動的に作る案は、権限の管理が CDK の外に出るので採らなかった。

共有ロールでは、利用者を次の 2 つで分ける。

- **利用者の特定:** MicroVM が実行ロールを引き受けるとき、AWS（`lambda.amazonaws.com`）がセッション名 `Lambda-microvmsExecutor-<MicroVM の ID の先頭 40 文字>` を付ける。中の処理はこの名前を選べない。自前の Lambda は、その 40 文字で表 `gekko16-microvms` を引き、利用者、sub、アクセスポイントを決める。記録がなければ拒否する。
- **EFS の分離:** 実行ロールには EFS の権限を与えない。git の仲介 Lambda が、マウント用のロールをタグ `ap=<本人のアクセスポイント>` 付きで引き受け、15 分の資格情報を返す。マウント用のロールのポリシーは、タグと同じアクセスポイントだけを許す。

共有ロールには、次の 3 つの弱点がある。

- **ARN だけを受け取る相手は、利用者を分けられない:** Gateway のインターセプターは、セッション名を受け取らないので使えない（[7 節](#7-退けた案)）。
- **IAM では、Box のログストリームを本人の分に絞れない:** 実行ロールは、ロググループの中のどのストリームにも書ける。ストリーム名 `<利用者>/<sub>` はランチャーが決めるもので、IAM の保証ではない。
- **CloudTrail だけでは、利用者が分からない:** 照らし合わせ方は [1 節](#ログインと作業環境は利用者名と-sub-で結ばれる) のとおりである。

実験 12 と実験 13 で、次のことを確かめた（[実験 12](findings.md#実験-122026-12-13)、[実験 13](findings.md#実験-132026-12-1314)）。

- 仲介は、セッション名の 40 文字で記録を引き、記録にない MicroVM、前の利用者ごとのロール、形の違うセッション名、別のアカウントを、どれも拒否した。
- タグの条件（`${aws:PrincipalTag/ap}`）で、本人のアクセスポイントだけを許せた。本物のマウントは、一時停止からの再開の後も通った。
- 名前を使い回しても、新しいアカウントは新しい sub のフォルダから始まり、前の人のフォルダには届かなかった。
- 新しい sub のボールトで GitHub と連携し直すと、作業環境から push が通った。

## 6. GitHub MCP は、中継の Lambda で利用者を特定し、同じボールトのトークンを使う
GitHub MCP（パターン 5）は、5 節の方針 6 の形で作る。新しく MCP の中継の Lambda を作り、関数 URL を IAM 認証で守る。中継の Lambda は、次のことを受け持つ。

- 呼び出し元の ARN のセッション名とワーカーの記録から、利用者を特定する（git の仲介 Lambda と同じ方法）。
- ボールトからその利用者の GitHub のトークンを取り、リモートの GitHub MCP（`https://api.githubcopilot.com/mcp/`）への要求に付ける。
- 許したツールだけを通す。`tools/list` の結果から許可リストの外のツールを除き、`tools/call` も許可リストで判定する。
- 未連携なら、連携の画面の URL を返す。

Box のポリシーでも、MCP の宛先とツールを判定する（`mcp:call`）。中継の Lambda の許可リストが本命で、Box の判定は手前の 2 段目の守りである。Box の今の版（v0.4.1）で `mcp:call` を使えるかは、未確認である。

![GitHub MCP の呼び出しの流れ。Box が判定して署名し、中継の Lambda が利用者を特定し、その利用者のトークンを付けて GitHub MCP に送る](figures/seq-github-mcp.svg)

git の仲介 Lambda と中継の Lambda は、同じボールトの、同じ利用者 ID（`gekko16-<sub>`）のトークンを使う。そのため、利用者の連携は 1 回で済み、git と MCP で別々に同意する必要はない。MCP のトークンは中継の Lambda の中だけで使い、作業環境には渡さない。

中継の Lambda の呼び方は、次の順に試し、最初に成り立ったものを採る。AgentCore Gateway は、MCP の要求を集めて転送する AWS のサービスである。Gateway を前に置くと、MCP の入口を 1 つにまとめられ、Gateway の記録とポリシーも使える。そのため、Gateway を置く A を先に試す。

| 順 | 呼び方 | 利用者の渡し方 | 未確認の点 |
|---|---|---|---|
| A | Gateway の HTTP パススルーのターゲット（MCP として解釈せず、HTTP をそのまま転送する種類）にする。外向きの認証には、呼び出し元の IAM の資格情報（`CALLER_IAM_CREDENTIALS`）を使う | Gateway が呼び出し元の身元で署名し直すので、中継の Lambda は今の仲介 Lambda と同じ方法で ARN を読める（推定） | 関数 URL から見た呼び出し元が、セッション名（MicroVM の ID）付きの `gekko16-exec` の ARN になるか。Box が `aws://` で Gateway（`bedrock-agentcore`）への署名を付けられるか |
| B | Gateway を置かず、Box から中継の Lambda を直接呼ぶ | 実行ロールの署名を、そのまま関数 URL が検証する | Box が `aws://` で関数 URL（`lambda`）への署名を付けられるか |
| C | B で、Box が署名を付けられないときは、署名を付ける小さな中継を Box の外に置く | B と同じ | なし（Box の外のプロセスが実行ロールで署名する） |

A の `CALLER_IAM_CREDENTIALS` は、Gateway の入口を IAM（`AWS_IAM`）か、署名の検証だけ（`AUTHENTICATE_ONLY`）にしたときだけ使える。出典は [HTTP passthrough targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-passthrough.html) と [Specify the authorization type](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-building-adding-targets-authorization.html) である。呼び出し元の IAM の資格情報を引き継げるのは、HTTP パススルーと AgentCore Runtime のターゲットだけである。MCP サーバー型と Lambda のターゲットは、`CALLER_IAM_CREDENTIALS` を使えない（[Set up outbound authorization for your gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html) の表）。MCP サーバー型のターゲットで利用者を区別する手段は、インターセプターだけで、共有ロールでは使えない（[7 節](#7-退けた案)）。そのため、A から C のどれかで作る。

## 7. 退けた案
次の 5 案は、方針と合わないか、手間に見合わないので退けた。

- **Cognito のアクセストークンを作業環境に届け、Gateway の入口を JWT にする:** MCP の認可の仕様に沿い、汎用性は最も高い。一方、作業環境にリフレッシュトークンを置く必要がある（[4 節](#4-oauth-は汎用だが作業環境に長い秘密が要るiam-は手堅いがaws-の外では通じない)）。加えて、Gateway は `Authorization` ヘッダーをターゲットに転送できない。Lambda ターゲットの context にも、呼び出し元の情報は入らない。出典は [Header propagation with Gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-headers.html) と [AWS Lambda function targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html) である。利用者をターゲットに渡すには、結局インターセプターか、ターゲットでの JWT の再検証が要る。同じトークンを別名のヘッダー（`X-ID-Token` など）に入れてターゲットに転送する方法は、AWS のブログに例がある。一方、ID トークンを下流に渡すことになるので、採らない（[2 節](#2-身元の形は-4-つありiam-を起点にして変換できる)）。
- **Gateway 自体の 3LO（外向きの認可コードフロー）:** トークンは、Gateway が管理するワークロード ID の下に置かれる。自前の Lambda からは取り出せない。git の仲介 Lambda とトークンを共有できず、利用者は 2 回同意することになる。
- **リモートの GitHub MCP を、Gateway の MCP サーバー型のターゲットとして直接登録する:** Gateway は、ターゲットを作るときにツールの一覧を取り込む。GitHub MCP はトークンなしでは一覧を返さない（401）ので、管理者の PAT か、管理者の同意をターゲットに持たせる必要がある。
- **Gateway のインターセプターで利用者を特定し、Lambda ターゲットに渡す:** インターセプターは、Gateway が要求の前後に呼ぶ Lambda である。インターセプターは、IAM で検証した呼び出し元のロールの ARN を受け取れる（文書に記載）。一方、セッション名は含まないので、共有ロールでは利用者を分けられない。加えて、Lambda がインターセプターとターゲットの 2 つになり、ツールの定義（引数の形）を GitHub の一覧から写して持つ必要がある。
- **Box から GitHub MCP を直接呼び、Box のゲートウェイがトークンを付ける:** 作る量は最も少ない。トークンの置き場所も、git の経路と同じ（MicroVM の中の、Box の外）である。一方、ツールの許可リストを判定できるのが Box だけになる。MCP では、Box の外の Lambda でも許可リストを強制したいので採らない。

## 8. 未確認の点は、作る前に試す
次の点は、AWS と Box の文書から推定しただけで、試していない。GitHub MCP を作る実験の最初に、試験用のリソースで確かめる。

| 未確認の点 | 確かめ方 | 成り立たないときの影響 |
|---|---|---|
| HTTP パススルーのターゲットで `CALLER_IAM_CREDENTIALS` を使ったとき、関数 URL から見た呼び出し元が、セッション名（MicroVM の ID）付きの `gekko16-exec` の ARN になるか | 中継の Lambda が受け取った `requestContext.authorizer.iam` を記録して読む | 6 節の B に進む |
| Box の `[mcp.*]` が、`aws://` で Gateway（`bedrock-agentcore`）か関数 URL（`lambda`）への署名を付けられるか | Box の設定を書き、Claude Code の `/mcp` でつながるかを見る | 6 節の C に進む |
| Box の今の版で、`mcp:call` のポリシーを使えるか | ポリシーで 1 つのツールを拒否し、Box の判定記録に残るかを見る | ツールの判定は、中継の Lambda だけになる |
| 実行ロールが、STS の `GetWebIdentityToken` で JWT を得られるか | アカウントで有効にした後に、作業環境から呼ぶ。JWT の `sub` クレームに、セッション名が入るかも見る。有効にするのは、パターン 4 の相手が出てきたとき | パターン 4 の相手に、別の方式が要る |

共有ロールに移した後の再ログインの直しも、まだ確かめていない（[実験 13 の未確認](findings.md#未確認)）。消した前のアカウントの Cognito のセッションが残るとき、「もう一度ログインする」でログイン画面に戻れるかを見る。

アカウントの設定を変える操作（`EnableOutboundWebIdentityFederation`）と、試験用のリソースを作る操作は、行う前に利用者の許可を得る。

## 出典
出典は、2026 年 12 月に確かめた。AgentCore は機能の追加が速いので、方式を変える前に読み直す。

- [Set up outbound authorization for your gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html)（ターゲットの種類ごとの出口の認証の表）
- [Set up inbound authorization for your gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-inbound-auth.html)
- [Header propagation with Gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-headers.html)
- [AWS Lambda function targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html)
- [HTTP passthrough targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-passthrough.html)
- [Get workload access token](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/get-workload-access-token.html)
- [Getting started with outbound identity federation](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_outbound_getting_started.html)
