// トップページ（/）の本文。見た目の部品は ui.mjs にある。紹介ページ（/about/）は edge/site/ にあり、S3 から配る。
import { escapeHtml, gecko } from './ui.mjs';

// あいさつは、利用者の PC の時刻で決める
const GREET_SCRIPT = `
const el = document.getElementById('greet');
if (el) {
  const h = new Date().getHours();
  el.textContent = (h >= 5 && h < 11 ? 'おはようございます' : h >= 18 || h < 5 ? 'こんばんは' : 'こんにちは') + '、' + el.dataset.user + ' さん';
}`;

function tile(href, title, text, cls = '') {
  const inner = `<b>${title}</b><span>${text}</span>`;
  return href ? `<a class="tile ${cls}" href="${href}">${inner}</a>` : `<div class="tile off ${cls}">${inner}</div>`;
}

// トップページだと一目で分かるように、大きなバナーにタイトルロゴを置く
function banner(extra = '') {
  return `<section class="banner"><div class="banner-art">${gecko('alive', 150)}</div>
<div class="banner-text"><p class="eyebrow">AI と一緒に開発する作業環境</p>
<h1 class="wordmark">gekko<span>_16</span></h1>
<p class="tagline">AI と、安心して開発を。</p>
<p class="muted">いつもの VS Code と Claude Code のまま、危ない操作は環境が止めます。</p>${extra}</div></section>`;
}

// 初期化の途中は、状態を 3 秒ごとに見て、済んだらページを読み直す。経過の秒数を出し、3 分を超えたら知らせる
const SETUP_SCRIPT = `
const since = Date.parse(document.getElementById('setup-progress').dataset.since) || Date.now();
function show() {
  const s = Math.max(0, Math.round((Date.now() - since) / 1000));
  document.getElementById('setup-elapsed').textContent = s + ' 秒';
  if (s > 180) document.getElementById('setup-slow').hidden = false;
}
async function poll() {
  try {
    const r = await fetch('/_gekko16/status', { cache: 'no-store' });
    if (r.ok && (await r.json()).setup !== 'running') { location.reload(); return; }
  } catch (e) {}
  setTimeout(poll, 3000);
}
show();
setInterval(show, 1000);
setTimeout(poll, 3000);`;

// 初期化のタイル。none と error はボタン、running は進みの表示
function setupTile(setup, setupAt = '') {
  if (setup === 'running') {
    return `<div class="tile primary" id="setup-progress" data-since="${escapeHtml(setupAt)}"><b>作業環境を初期化しています</b>
<span>あなた専用の保存場所を用意しています。通常は 1 分ほどです。このまま待つと、自動で切り替わります。</span>
<span role="status">経過 <span id="setup-elapsed">0 秒</span></span>
<span id="setup-slow" hidden>時間がかかっています。このまま待っても進まないときは、管理者に連絡してください。</span></div>`;
  }
  const again = setup === 'error' ? '<span>前回の初期化はうまくいきませんでした。もう一度試してください。</span>'
    : setup === 'stale' ? '<span>前回の初期化が途中で止まりました。もう一度試してください。</span>' : '';
  return `<form class="tile primary" method="post" action="/_gekko16/setup"><b>作業環境を初期化する</b>
<span>はじめに 1 回だけ行います。あなた専用の保存場所を用意し、開発環境に入れるようにします。</span>${again}
<button type="submit">初期化する</button></form>`;
}

// user: ログインしていなければ null。hasWorkspace: 作業環境が割り当てられているか。
// setup: 初期化の状態（none / running / stale / ready / error）。stale は、初期化中のまま 5 分を過ぎたもの。running: いま動いているか。
// fresh: ログインの直後か。直後は、セッションがまだ CloudFront のエッジに届いていないことがあるので、
// /code/ へは直接送らず、通るまで試してから移る画面（起動待ち、/_gekko16/start）を通す。紹介ページ（/about/）は公開なので待たない
export function landing(user, { hasWorkspace = false, setup = 'none', setupAt = '', running = false, fresh = false } = {}) {
  if (!user) {
    return { main: `<div class="home">${banner('<a class="button" href="/_gekko16/login">ログインする</a><a href="/about/">gekko_16 の紹介を読む</a>')}</div>` };
  }
  const ready = hasWorkspace && setup === 'ready';
  const code = hasWorkspace && !ready
    ? setupTile(setup, setupAt)
    : hasWorkspace
    ? tile(fresh ? '/_gekko16/start' : '/code/', '開発環境に入る',
      running ? (fresh ? '動いています。数秒から 1 分ほどで開けます。' : '動いています。すぐ開けます。') : '止まっています。1 分ほどで起動します。', 'primary')
    : tile('', '開発環境に入る', 'この利用者には、作業環境がありません。');
  const keys = hasWorkspace
    ? tile('/_gekko16/settings', 'GitHub と連携する', 'ボタン 1 つで、GitHub に push できるようにします。')
    : tile('', 'GitHub と連携する', 'この利用者には、作業環境がありません。');
  return {
    main: `<div class="home">${banner()}
<div class="welcome"><h2 id="greet" data-user="${escapeHtml(user)}">こんにちは、${escapeHtml(user)} さん</h2>
<p class="muted">今日も、ゆっくり始めましょう。</p></div>
<div class="tiles">${code}${keys}${tile('/about/', 'gekko_16 の紹介', 'AI に任せても安心な理由と、ある開発者の 1 日。')}</div></div>`,
    nav: `<span>${escapeHtml(user)} さん</span><a href="/_gekko16/logout">ログアウト</a>`,
    script: GREET_SCRIPT + (hasWorkspace && setup === 'running' ? SETUP_SCRIPT : ''),
  };
}
