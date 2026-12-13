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

// user: ログインしていなければ null。hasWorkspace: 作業環境が割り当てられているか。running: いま動いているか。
// fresh: ログインの直後か。直後は、セッションがまだ CloudFront のエッジに届いていないことがあるので、
// /code/ と /about/ へは直接送らず、通るまで試してから移る画面（起動待ち、/_gekko16/ready）を通す
export function landing(user, { hasWorkspace = false, running = false, fresh = false } = {}) {
  if (!user) {
    return { main: `<div class="home">${banner('<a class="button" href="/_gekko16/login">ログインする</a>')}</div>` };
  }
  const code = hasWorkspace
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
<div class="tiles">${code}${keys}${tile(fresh ? '/_gekko16/ready' : '/about/', 'gekko_16 の紹介', 'AI に任せても安心な理由と、ある開発者の 1 日。')}</div></div>`,
    nav: `<span>${escapeHtml(user)} さん</span><a href="/_gekko16/logout">ログアウト</a>`,
    script: GREET_SCRIPT,
  };
}
