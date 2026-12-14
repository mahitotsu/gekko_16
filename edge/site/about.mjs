// 紹介ページ（/about/）の本文。表の中身は docs/prfaq.md、技術の項目は docs/design.md から取る。確かめた事実の範囲を超えて書かない。
// PRFAQ や設計書を直したら、ここも直す。図は docs/figures の SVG を、build.mjs が assets/ に写して使う。
// build.mjs が静的な HTML に書き出し、CDK が S3 に配る。公開のページで、ログインは要らない。
import { gecko } from '../app/ui.mjs';

// 紹介ページで使う図。build.mjs がこの一覧のファイルを docs/figures から写す
export const FIGURES = ['architecture.svg', 'entry.svg', 'seq-assign.svg', 'seq-egress.svg', 'seq-github-link.svg'];

const fig = (file, alt, caption) => `<figure><div><a href="assets/${file}" target="_blank" rel="noopener"><img src="assets/${file}" alt="${alt}" loading="lazy"></a></div><figcaption>${caption}（図を押すと、原寸で開きます）</figcaption></figure>`;

const tech = (title, hint, body) => `<details class="tech"><summary>${title}<span>${hint}</span></summary><div class="body"><div class="inner">${body}</div></div></details>`;

// 「どうやって守るのか」の図。人の通り道（左）と、AI の通り道（隔離環境から門番を通って外へ）を分けて描く。
// 門番は Box のゲートウェイで、作業環境の中、隔離環境の境目にある。コマンドとファイルの操作は、隔離環境の中で止まる。
// class の a-* と --d は再生の順番（通る → 宛先で止まる → コマンドで止まる → 記録）。見えている間は繰り返す。
const GUARD = `<figure class="guard"><div><svg viewBox="0 0 800 470" role="img" aria-labelledby="guard-t guard-d">
<title id="guard-t">人と AI の通り道</title>
<desc id="guard-d">開発者はブラウザから入口でログインし、自分専用の作業環境に入る。AI の Claude Code は、作業環境の中の隔離環境で動く。隔離環境の境目に門番がいて、AI の通信を 1 件ずつ判定する。GitHub など許可した宛先への送信は通り、知らない宛先への送信は門番のところで止まる。許可していないコマンドやプロジェクトの外への書き込みは、隔離環境の中で止まる。止めた操作は記録に残る。VS Code の Claude Code のチャットは、隔離環境の中の Claude Code とやりとりする。開発者が VS Code やターミナルで行う操作は、門番を通らない。人の通信も AI の通信も、作業環境の出口を通り、名前解決できるのは許可したドメインだけになる。</desc>
<defs><marker id="guard-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" class="g-head"/></marker><marker id="guard-b" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="g-head"/></marker></defs>
<rect x="10" y="68" width="112" height="60" rx="12" class="g-card"/>
<text x="66" y="94" class="g-b">あなた</text><text x="66" y="113" class="g-s">ブラウザ</text>

<rect x="170" y="20" width="450" height="430" rx="18" class="g-room"/>
<text x="190" y="46" class="g-b" text-anchor="start">あなた専用の作業環境</text>
<text x="190" y="64" class="g-s" text-anchor="start">1 人 1 台の仮想マシン。ほかの人の環境とは別</text>
<rect x="190" y="78" width="200" height="40" rx="10" class="g-card"/><text x="290" y="103" class="g-m">VS Code（あなたが操作）</text>
<path d="M122 98H186" class="g-line" marker-end="url(#guard-a)"/><text x="148" y="90" class="g-s">ログイン</text>
<rect x="613" y="76" width="14" height="292" rx="5" class="g-wall"/>
<text x="634" y="386" class="g-s" text-anchor="start">出口（許可したドメインだけ）</text>
<rect x="190" y="138" width="260" height="292" rx="16" class="g-fence"/>
<text x="208" y="164" class="g-b" text-anchor="start">AI の隔離環境</text>
<path d="M310 122V210" class="g-line g-link" marker-start="url(#guard-b)" marker-end="url(#guard-b)"/><text x="318" y="186" class="g-s" text-anchor="start">チャット</text>
<rect x="208" y="214" width="114" height="56" rx="12" class="g-card g-strong"/>
<text x="265" y="238" class="g-b">Claude Code</text><text x="265" y="257" class="g-s">AI</text>
<path d="M322 230H416" class="g-line a a-grow" style="--d:0s" marker-end="url(#guard-a)"/><text x="371" y="222" class="g-s a a-fade" style="--d:0s">GitHub へ</text>
<path d="M322 258H416" class="g-line a a-grow" style="--d:1.7s" marker-end="url(#guard-a)"/><text x="371" y="278" class="g-s a a-fade" style="--d:1.7s">知らない宛先へ</text>
<path d="M265 270V352" class="g-line a a-growy" style="--d:3.3s" marker-end="url(#guard-a)"/>
<g class="a a-fade" style="--d:3.3s"><text x="276" y="306" class="g-s" text-anchor="start">許可していない</text><text x="276" y="322" class="g-s" text-anchor="start">コマンドや</text><text x="276" y="338" class="g-s" text-anchor="start">外への書き込み</text></g>
<g class="a a-pop" style="--d:3.95s"><circle cx="265" cy="372" r="15" class="g-no"/><path d="M258 365l14 14M272 365l-14 14" class="g-x"/></g>
<text x="288" y="377" class="g-m g-ng a a-fade" style="--d:4.1s" text-anchor="start">止まる</text>
<rect x="418" y="190" width="64" height="124" rx="12" class="g-gate a-pulse" style="--d:2.3s"/>
${gecko('normal', 36).replace('<svg ', '<svg x="432" y="196" ')}
<text x="450" y="264" class="g-b g-sm">門番</text><text x="450" y="283" class="g-s">1 件ずつ</text><text x="450" y="299" class="g-s">判定する</text>
<path d="M482 230H646" class="g-line g-ok a a-grow" style="--d:.55s" marker-end="url(#guard-a)"/>
<g class="a a-pop" style="--d:1.05s"><circle cx="560" cy="230" r="13" class="g-yes"/><path d="M553 230l5 5l9-10" class="g-v"/></g>
<text x="560" y="214" class="g-s g-okt a a-fade" style="--d:1.15s">通る</text>
<path d="M482 258H512" class="g-line a a-grow" style="--d:2.25s"/>
<g class="a a-pop" style="--d:2.4s"><circle cx="528" cy="258" r="15" class="g-no"/><path d="M521 251l14 14M535 251l-14 14" class="g-x"/></g>
<text x="550" y="263" class="g-m g-ng a a-fade" style="--d:2.55s" text-anchor="start">止まる</text>
<rect x="650" y="202" width="140" height="56" rx="12" class="g-card g-okb"/>
<text x="720" y="226" class="g-b">GitHub など</text><text x="720" y="245" class="g-s">許可した宛先</text>
<rect x="650" y="290" width="140" height="56" rx="12" class="g-card g-dash"/>
<text x="720" y="314" class="g-m g-mut">知らないサイト</text><text x="720" y="333" class="g-s">届かない</text>
<path d="M482 300H546V352M265 387V438H546V422" class="g-dot a a-fade" style="--d:4.7s"/>
<rect x="486" y="352" width="120" height="70" rx="12" class="g-card a-lit" style="--d:5s"/>
<path d="M390 98H720" class="g-line g-hum a a-grow" style="--d:5.7s"/><path d="M720 98V196" class="g-line g-hum a a-growy" style="--d:6.2s" marker-end="url(#guard-a)"/>
<text x="505" y="88" class="g-s a a-fade" style="--d:5.8s">あなたの操作は門番を通らない</text>
<text x="546" y="376" class="g-b">記録</text><text x="546" y="395" class="g-s">誰の環境で</text><text x="546" y="411" class="g-s">何を止めたか</text>
</svg></div><button type="button" class="replay" aria-pressed="false">一時停止</button></figure>`;

// ふんわりした演出: 折り畳みの開閉、節の浮かび上がり、目次の現在地。動きを減らす設定では、どれも動かさない
const SCRIPT = `
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
document.documentElement.classList.add(calm ? 'calm' : 'js');
document.querySelectorAll('details.tech').forEach((d) => {
  const body = d.querySelector('.body');
  d.querySelector('summary').addEventListener('click', (e) => {
    if (calm) return;
    e.preventDefault();
    if (d.dataset.moving) return;
    d.dataset.moving = '1';
    const opening = !d.open;
    if (opening) { d.open = true; d.classList.add('opening'); }
    else d.classList.add('closing-now');
    const h = body.scrollHeight;
    const frames = [{ height: '0px', opacity: 0 }, { height: h + 'px', opacity: 1 }];
    const ms = opening ? 520 : 380;
    body.animate(opening ? frames : frames.reverse(), { duration: ms, easing: 'cubic-bezier(.25,.8,.25,1)', fill: 'none' });
    setTimeout(() => { if (!opening) d.open = false; d.classList.remove('opening', 'closing-now'); delete d.dataset.moving; }, ms);
  });
});
if (!calm && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' });
  document.querySelectorAll('.doc section').forEach((s) => io.observe(s));
} else document.querySelectorAll('.doc section').forEach((s) => s.classList.add('in'));
const links = new Map([...document.querySelectorAll('.toc a')].map((a) => [a.getAttribute('href').slice(1), a]));
const spy = new IntersectionObserver((es) => es.forEach((e) => {
  if (!e.isIntersecting) return;
  links.forEach((a) => a.classList.remove('here'));
  links.get(e.target.id)?.classList.add('here');
}), { rootMargin: '-35% 0px -60% 0px' });
document.querySelectorAll('.doc section[id]').forEach((s) => spy.observe(s));
// 「どうやって守るのか」の図: 画面に大きく入っている間だけ、繰り返し再生する。
// 1 周は 9.2 秒（再生 5.6 秒、全部そろった姿で 3 秒止める、0.5 秒で消える）。一時停止のボタンで、全部そろった姿のまま止める。
// 動きを減らす設定では、最後の姿のまま
const guard = document.querySelector('.guard');
if (guard && !calm && 'IntersectionObserver' in window) {
  const btn = guard.querySelector('.replay');
  let timers = [], paused = false, visible = false;
  const clear = () => { timers.forEach(clearTimeout); timers = []; };
  const cycle = () => {
    clear();
    guard.classList.remove('play', 'fade', 'still');
    void guard.getBoundingClientRect();
    guard.classList.add('play');
    timers.push(setTimeout(() => guard.classList.add('fade'), 8600), setTimeout(cycle, 9200));
  };
  const stop = () => { clear(); guard.classList.remove('play', 'fade'); };
  new IntersectionObserver((es) => es.forEach((e) => {
    const v = e.intersectionRatio >= 0.6;
    if (v === visible) return;
    visible = v;
    if (!paused) (v ? cycle : stop)();
  }), { threshold: [0, 0.6] }).observe(guard);
  btn.addEventListener('click', () => {
    paused = !paused;
    btn.textContent = paused ? '再生する' : '一時停止';
    btn.setAttribute('aria-pressed', String(paused));
    if (paused) { clear(); guard.classList.remove('play', 'fade'); guard.classList.add('still'); }
    else { guard.classList.remove('still'); if (visible) cycle(); }
  });
} else if (guard) guard.classList.add('play');
`;

const TECH_OVERVIEW = tech('全体の構成', 'AWS の部品', `
<p>開発者 1 人に、Lambda MicroVM（Firecracker の軽量な仮想マシン）を 1 台割り当てます。中でブラウザ版の VS Code が動き、Claude Code は Strands Box（AI の操作をポリシーで判定するサンドボックス）の中で動きます。常時動くサーバーは置きません。</p>
${fig('architecture.svg', '構成の全体図。入口、MicroVM の中の構成、通信の出口、記録の置き場所を示す', '構成の全体図。アイコンは AWS Architecture Icons（2026 年 7 月版）')}
<table><thead><tr><th>役割</th><th>使うもの</th></tr></thead><tbody>
<tr><td>入口</td><td>CloudFront、CloudFront Functions、KeyValueStore</td></tr>
<tr><td>ログイン</td><td>Amazon Cognito（ユーザープール）</td></tr>
<tr><td>起動と更新</td><td>SQS FIFO、Lambda、EventBridge Scheduler</td></tr>
<tr><td>作業環境</td><td>Lambda MicroVMs、VS Code（<code>code serve-web</code>）</td></tr>
<tr><td>AI の隔離</td><td>Strands Box（プレビュー版）</td></tr>
<tr><td>推論</td><td>Amazon Bedrock（Claude。日本国内で推論）</td></tr>
<tr><td>出口</td><td>VPC_EGRESS コネクタ（公開 IP 1 つ）、Route 53 Resolver DNS Firewall</td></tr>
<tr><td>作業ディレクトリ</td><td>Amazon EFS（アカウントごとのアクセスポイント）</td></tr>
<tr><td>GitHub との連携</td><td>GitHub App、Amazon Bedrock AgentCore Identity、Lambda（仲介）</td></tr>
<tr><td>記録</td><td>CloudWatch Logs、CloudTrail</td></tr>
</tbody></table>`);

const TECH_ENTRY = tech('入口: 本人の作業環境にだけ届く', 'CloudFront と短命のトークン', `
<p>MicroVM の URL に届くには、IAM で発行する認証トークンを、すべての要求のヘッダー（<code>X-aws-proxy-auth</code>）に付ける必要があります。トークンの有効期限は最長 60 分です。ブラウザは自分でこのヘッダーを足せないので、URL を知られても直接は入れません。</p>
<p>そこで、CloudFront を入口に置きます。</p>
<ol>
<li><b>利用者を決める:</b> CloudFront Functions が、署名付きのクッキー（利用者名、期限、HMAC）だけで利用者を決めます。署名が合わなければ、要求は MicroVM に届きません。</li>
<li><b>行き先を引く:</b> KeyValueStore から本人の MicroVM のエンドポイントとトークンを引き、行き先を差し替えて中継します。利用者が送った同じ名前のヘッダーは捨てます。</li>
<li><b>初期化、起動、トークンの更新:</b> ワーカーの Lambda が、SQS FIFO の指示を利用者ごとに順に処理し、作業ディレクトリを用意し、MicroVM を起動か再開します。トークンは 45 分ごとに発行し直します。</li>
</ol>
${fig('entry.svg', '入口の仕組み。CloudFront が、画面の Lambda、CloudFront Functions、S3 に要求を分ける', '入口の仕組み。VS Code（/code/）だけが MicroVM へ中継される')}
${fig('seq-assign.svg', '作業環境の割り当ての流れ。行き先がなければ起動待ちの画面へ送り、ワーカーが MicroVM を起動して KVS に書く', '作業環境の割り当て（起動・再開）の流れ')}
<p>ワーカーは、利用者名を SourceIdentity にしてロールを引き受けます。このため、MicroVM の起動とトークンの発行は、CloudTrail で利用者ごとに辿れます。</p>`);

const TECH_EGRESS = tech('AI の通信は、1 件ずつ判定する', 'Strands Box とポリシー', `
<p>Box は、AI を Linux の名前空間と seccomp で囲みます。外への通信はすべて Box のゲートウェイを通り、許可した宛先とポリシー（Dogwood という言語で書く <code>policy.dw</code>）に照らして、1 件ずつ許可か拒否かが決まります。</p>
<ul>
<li><b>既定は拒否:</b> 書いた宛先だけが通ります。<code>forbid</code> は <code>permit</code> に勝ちます。</li>
<li><b>IMDS を禁じる:</b> AWS の資格情報を返す場所（169.254.169.254）への通信は、<code>forbid</code> で止めます。</li>
<li><b>認証情報は Box の外:</b> AI に見えるのは偽の値です。ゲートウェイが、外へ出る要求にだけ本物を付けます。</li>
<li><b>試行の進め方:</b> 最初は <code>log_only</code> で判定だけを記録し、誤って止める宛先を減らしてから <code>enforce</code> に切り替えます。</li>
</ul>
${fig('seq-egress.svg', 'AI の通信を判定する流れ。許可した要求には本物の認証情報を付けて送り、許可していない要求は止める。判定はどちらも記録する', 'AI の通信を 1 件ずつ判定する流れ')}
<h3>チャット欄の Claude Code も、Box の中で動かす</h3>
<p>VS Code の Claude Code 拡張には、本体を起動するコマンドを差し替える設定 <code>claudeProcessWrapper</code> があります。ここに、Box の中で本体を起動するラッパーを指定し、利用者が変えられない Machine の設定としてイメージに焼き込みます。</p>
<p>設定を外したり、ターミナルで本体を直接起動したりしても、AI は Box の外では考えられません。推論に使う AWS の資格情報は、開発者の OS の利用者からは取り出せません。取り出すのは、Box を動かす専用の利用者です。開発者には、別の利用者に切り替える手段（sudo など）もありません。</p>
<h3>Box の外にも、もう 1 枚の壁を置く</h3>
<p>MicroVM の通信は VPC を通し、Route 53 Resolver DNS Firewall で、許可したドメインしか名前解決できないようにします。セキュリティグループで、出口のポートも 443（HTTPS）と 2049（EFS）に絞ります。人がターミナルで動かすコマンドや VS Code の拡張の通信も、名前解決を経るものはここで止まります。</p>`);

const TECH_SECRET = tech('トークンは、AI にも他の人にも見えない', 'GitHub App と AgentCore Identity', `
<p>Claude の推論は Amazon Bedrock で行い、作業環境の実行ロールで署名します。このため、Claude の API キーはありません。GitHub は、設定の画面の「GitHub と連携する」を押して、GitHub で許可するだけです。開発者がトークンを発行したり、貼り付けたりすることはありません。</p>
${fig('seq-github-link.svg', 'GitHub との連携と、トークンの取り出しの流れ。画面の Lambda がクッキーの本人として連携を始めて完了させ、仲介の Lambda が呼び出し元の MicroVM の本人の分だけを返す', 'GitHub との連携と、トークンの取り出しの流れ')}
<ul>
<li><b>短命で範囲が狭い:</b> GitHub App のトークンは 8 時間で切れ、AWS が自動で更新します。触れるのは、App を入れたリポジトリだけです。開発者は、GitHub の設定でいつでも取り消せます。</li>
<li><b>本人の分しか渡らない:</b> トークンは AgentCore Identity に開発者ごとに置きます。作業環境は、仲介の Lambda から受け取ります。仲介は、呼び出し元の MicroVM から開発者を決めます。作業環境の権限では、AgentCore Identity を直接は呼べないことを確かめました。</li>
<li><b>AI には偽の値:</b> Box の中の AI に見えるのは偽の値で、Box の外のゲートウェイが github.com への要求にだけ本物を付けます。以前の方式（個人のトークン）で確かめました。今の GitHub App の連携では、まだ確かめていません。</li>
<li><b>管理者は例外:</b> AgentCore Identity の権限を持つ管理者は、トークンを取り出せる見込みです（未確認）。</li>
</ul>`);

const TECH_ISOLATION = tech('利用者どうしを分ける', '1 人 1 台と、本人の分だけを渡す仲介', `
<ul>
<li><b>仮想マシンで分ける:</b> 作業環境は 1 人 1 台の MicroVM です。AI が環境を壊しても、ほかの利用者には及びません。</li>
<li><b>MicroVM で本人を見分ける:</b> 仲介の Lambda が、AWS が保証する MicroVM の ID から本人を決めます。渡すのは、本人のトークンと作業ディレクトリだけです。</li>
<li><b>作業ディレクトリを分ける:</b> EFS にアカウントごとのアクセスポイントを作り、IAM 認可と TLS を必須にします。同じ名前で登録し直しても、前の人の分には届きません。</li>
<li><b>AWS の権限を配らない:</b> 開発者は Cognito の利用者としてログインし、IAM の利用者もロールも持ちません。</li>
</ul>
<p>2 人で同時に使い、次を確かめました。一方から他方のファイルは見えません。他人のログイン情報を流用したり、要求を書き換えたりしても、他人の環境には接続できません。他人のトークンの取り出し、記録の読み取り、作業ディレクトリのマウントは、どれも拒否されました。</p>`);

const TECH_LOGS = tech('誰が何をしたかを辿る', '4 つの記録', `
<p>MicroVM と利用者の対応を記録し、記録に利用者名を入れます。</p>
<table><thead><tr><th>記録</th><th>分かること</th><th>利用者の辿り方</th></tr></thead><tbody>
<tr><td>Strands Box の判定記録</td><td>AI の通信と操作の許可・拒否、当たったルール</td><td>アカウントごとのログストリーム</td></tr>
<tr><td>CloudTrail</td><td>AWS の操作、作業環境の起動</td><td>SourceIdentity、MicroVM の ID</td></tr>
<tr><td>Bedrock の呼び出しログ</td><td>モデルの呼び出し（設定はこれから）</td><td>MicroVM の ID</td></tr>
<tr><td>DNS Firewall のログ</td><td>名前解決と、止めたドメイン</td><td>辿れない（出口を共有するため）</td></tr>
</tbody></table>
<p class="src">Box の文書は、MicroVM の中に残る記録を改ざん防止の監査ログではないとしています。このため、判定記録は CloudWatch Logs へすぐ送ります。作業環境の起動は、CloudTrail のデータイベントを有効にしたときだけ残ります。</p>`);

const TECH_LIMITS = tech('限界と、まだ決まっていないこと', 'リスク', `
<ul>
<li><b>広い OS 権限:</b> Box は、MicroVM に追加の OS 権限 <code>ALL</code> を付けたときだけ動きます。利用者どうしは仮想マシンで分かれたままですが、環境の中の守りは Box に頼ります。</li>
<li><b>プレビュー版:</b> Box はプレビュー版で、設定の書き方が変わりえます。版を固定し、イメージを作り直して更新します。Box が動かなくなったら、1 人 1 台の EC2 に切り替えます。</li>
<li><b>記録に残らない操作:</b> Claude Code が自分の道具で行うファイル操作は、Box の判定の外にあり、記録に残りません。見えるのはプロジェクトの中だけで、外へは書けません。</li>
<li><b>IP アドレスの直接指定:</b> Box の外で IP アドレスを直接指定した通信は、DNS Firewall では止まりません。止めるには、固定費のかかる Network Firewall が要ります。</li>
<li><b>コードの中身は守らない:</b> AI が書いたコードの品質、脆弱性、ライセンスは、今のレビュー、テスト、静的解析に任せます。gekko_16 が止めるのは、作業の途中の危ない操作です。</li>
<li><b>AI による動作確認:</b> AI は隔離環境の中でサーバーを立てられません。AI に動作確認まで任せる環境の仕組みは未決です。</li>
<li><b>VS Code のライセンス:</b> 公式のブラウザ版を AWS の上で使えるかは、法務の確認を待っています。認められなければ、OSS の code-server に切り替えます。</li>
<li><b>会社の ID:</b> 会社の ID とのつなぎ方は未決です。試行では、Cognito に作った専用の ID でログインします。</li>
</ul>`);

export function about() {
  const main = `<div class="site"><nav class="toc" aria-label="このページの目次"><p>目次</p><ol><li><a href="#top">はじめに</a></li><li><a href="#problem">課題</a></li><li><a href="#day">チームの 1 日</a></li><li><a href="#promises">3 つの約束</a></li><li><a href="#how">どうやって守るのか</a></li><li><a href="#verified">確かめたこと</a></li><li><a href="#trial">試すときは</a></li></ol></nav><div class="doc">
<section id="top" class="cover">${gecko('alive', 120)}
<h1><span class="beat1">守りは用意済み。</span><br><span class="beat2">あとは許可するだけ</span></h1>
<p class="lead">AI の危ない操作は、人が見落としても環境が止めます。<br>開発者は、いつもの VS Code と Claude Code のまま。</p></section>

<section id="problem"><h2>AI の利用を、許可できずにいませんか</h2>
<p>AI エージェントは、開発者と同じ権限でコマンドを実行し、外部と通信します。読み込んだファイルに悪意のある指示が紛れていれば、AI は悪気なくそれに従います。AI の操作は速く、数も多いので、人のレビューは追い付きません。漏れた認証情報は、後から気づいても取り返せません。</p>
<p>事前に止める仕組みを作り、効いているかを確かめるには、専門の知見と時間が要ります。生成 AI を導入する前に審査する体制がある日本企業は、4 社に 1 社です（総務省『令和8年版 情報通信白書』）。一方で、許可しなくても、会社が認めていない AI ツールはもう使われています。</p>
<p>gekko_16 は、この守りを検証済みの形でそろえて渡します。リーダーに残るのは、許可を出すことだけです。チームの 1 日で見てみましょう。</p></section>

<section id="day"><h2>A さんのチームの 1 日</h2>
<ol class="day">
<li><time>前日</time><div><b>リーダーが許可を出す</b>リーダーの B さんは、チームが使うパッケージのレジストリと GitHub を許可リストに載せ、AI の利用を許可します。守りを一から作る必要はありません。</div>${gecko('key', 44)}</li>
<li><time>9:00</time><div><b>ブラウザでログインする</b>開発者の A さんは、1〜2 分で自分専用の VS Code を使い始めます。PC に入れるものはありません。</div>${gecko('normal', 44)}</li>
<li><time>9:05</time><div><b>Claude Code に作業を頼む</b>「失敗している単体テスト（サーバーを要しないもの）を直して、ブランチに push して」と頼み、A さんは別の資料を読み始めます。</div>${gecko('normal', 44)}</li>
<li><time>10:20</time><div><b>危ない操作を、環境が止める</b>依存パッケージの説明に紛れた指示に従って、AI が環境変数を外へ送ろうとします。宛先が許可リストにないので、送信は止まります。仮に送れても、AI に見えているトークンは偽の値です。続けて AI は、片付けのつもりでプロジェクトの外のファイルを消そうとし、これも止まります。A さんは気づいていませんでしたが、何も漏れず、何も壊れていません。</div>${gecko('relieved', 44)}</li>
<li><time>翌朝</time><div><b>記録で確かめる</b>B さんとセキュリティの担当者が記録を開くと、A さんの環境で止めた 2 つの操作が残っています。問題のパッケージを使わないよう、チームに知らせます。</div>${gecko('alive', 44)}</li>
</ol>
<p class="note">この 1 日は架空の例です。どこまで確かめたかは、下の「確かめたこと」にあります。</p></section>

<section id="promises"><h2>gekko_16 の 3 つの約束</h2>
<div class="promises">
<div><b>人が見落としても、環境が止める</b><span>AI は専用の隔離環境で動きます。外への送信は許可リストの宛先にだけ通り、コマンドとファイルの操作も許可した範囲に限られます。止めた操作は、誰の環境で起きたかと一緒に記録します。</span></div>
<div><b>守りを一から作らなくてよい</b><span>隔離、許可リスト、記録は、検証済みの形でそろっています。リーダーが決めるのは、許可する宛先と、記録を見る人です。開発者に AWS の権限を配る必要もありません。</span></div>
<div><b>いつもの道具のまま</b><span>エディタの VS Code と、AI の Claude Code を、ブラウザでそのまま使えます。どちらも、開発者の利用がいちばん多い道具です（Stack Overflow の 2026 年の開発者調査）。</span></div>
</div></section>

<section id="how"><h2>どうやって守るのか</h2>
<p>人と AI で、通り道が違います。開発者は入口でログインして、自分専用の作業環境に入ります。AI はその中の隔離環境で動き、外へ出るときは必ず門番を通ります。</p>
${GUARD}
<ul class="checks">
<li><b>通信:</b> 門番が 1 件ずつ確かめ、許可した宛先にだけ通します。知らない宛先への送信は、門番のところで止まります。</li>
<li><b>コマンドとファイル:</b> 許可していないコマンドと、プロジェクトの外への書き込みは、隔離環境の中で止まります。</li>
<li><b>記録:</b> 止めた操作は、誰の環境で起きたかと一緒に記録します。</li>
</ul>
<p>技術の詳しい説明は、次の項目を開くと読めます。設計書から抜き出したものです。</p>
<div class="techs">${TECH_OVERVIEW}${TECH_ENTRY}${TECH_EGRESS}${TECH_SECRET}${TECH_ISOLATION}${TECH_LOGS}</div></section>

<section id="verified"><h2>確かめたこと</h2>
<p>ここまでの仕組みは、AWS の上に実際に作り、動かして確かめました。</p>
<ul class="checks">
<li>ブラウザだけで、2 人が別々の作業環境を使え、互いの資源にアクセスできない。</li>
<li>チャット欄とターミナルの Claude Code が、ログインの画面なしで応答する。</li>
<li>AI の許可していない通信、コマンド、プロジェクトの外への書き込みが止まり、記録に残る。</li>
<li>GitHub とはボタン 1 つで連携でき、Box の中の AI から push できた。他人の環境の権限では、トークンを取り出せない。</li>
<li>止めた操作と作業環境の起動は、誰の操作かが分かる形で記録に残る。</li>
<li>作業ディレクトリは、作業環境を作り直しても残る。</li>
</ul>
<p>一方で、できないことや、まだ決まっていないこともあります。</p>
<div class="techs">${TECH_LIMITS}</div></section>

<section id="trial"><h2>試すときは、1 つのチームから</h2>
<p>いきなり全社に広げる必要はありません。1 つのプロジェクトの数人で、2〜4 週間ほど試す想定です。</p>
<div class="trial">
<div><b>確かめること</b><span>リーダーが許可を出し、開発者が実際の作業を AI に任せ続けること。誤って止めた操作が、許可リストへの追加で解消できること。止めた操作を、記録から誰の操作か辿れること。</span></div>
<div><b>育てること</b><span>許可リストを、プロジェクトに合わせて整えます。最初は止めずに記録だけをとり、誤って止める宛先を減らしてから、止める設定に切り替えます。</span></div>
<div><b>測ること</b><span>使った量に応じた費用です。置いておくだけなら、月に数ドル（出口の IP アドレスと、GitHub App の秘密の置き場所）で済みます。</span></div>
</div>
<p>用意するのは、参加する開発者と、使うリポジトリです。Claude は会社の AWS アカウントの Bedrock で動くので、別の契約は要りません。</p></section>

<section class="closing">${gecko('relieved', 72)}
<p>ここまで読んでいただき、ありがとうございました。</p>
<a class="button" href="/">トップページへ</a></section>
</div></div>`;
  return { main, script: SCRIPT, nav: '<a href="/">トップページへ</a>' };
}
