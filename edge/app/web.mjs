// 画面の Lambda（CloudFront の /_gekko16/* から、OAC 付きの関数 URL で呼ばれる）。
//   /                   … トップページ（ログインしていなくても開ける）。開発環境、鍵の登録、紹介ページへ
//   /about              … /about/ へ送る。/about/* は S3 の紹介ページで、この Lambda は通らない
//   /_gekko16/login     … Cognito のログインへ送る（認可コードと PKCE）。?next=settings|code|about で戻り先を決める
//   /_gekko16/callback  … ID トークンを確かめ、セッションのクッキーを付ける
//   /_gekko16/relogin   … Cognito のセッションを消してから、ログインへ戻す（ログインに失敗したときの「もう一度ログインする」）
//   /_gekko16/setup     … 作業環境の初期化（POST だけ）。SQS に「初期化」を入れるだけで、アクセスポイントはワーカーが作る
//   /_gekko16/start     … 起動待ちの画面。SQS に「起動」を入れるだけで、自分では起動しない
//   /_gekko16/status    … 起動待ちの画面が見る状態（読むだけ）
//   /_gekko16/settings  … GitHub との連携の状態と、「GitHub と連携する」ボタン
//   /_gekko16/github/connect  … GitHub の認可（3LO）を始める。AgentCore Identity が返す認可 URL へ送る
//   /_gekko16/github/callback … GitHub から戻る。セッションの利用者で CompleteResourceTokenAuth を呼び、トークンをボールトに入れる
//   /_gekko16/logout, /_gekko16/bye … ログアウト
//   /_gekko16/ended     … クッキーはあるのに通らないとき、理由（別の場所でログインした・期限切れ）を知らせてクッキーを消す
//   /_gekko16/unavailable … MicroVM が 5xx を返したときに、CloudFront のカスタムエラー応答が返すページ。
//                          利用者に依らない静的なページで、ブラウザに /_gekko16/start を開き直させる
// 利用者は、セッションのクッキーだけで決める。URL や本文の値では決めない。
// 作業環境を持てるのは、Cognito のグループ workspace の人だけ。ログインのたびに、利用者の表（DynamoDB）へ書き写す。
import crypto from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import {
  NAME, SESSION_COOKIE, SESSION_SECONDS, config, getUser, recordLogin, claimSetup, setupStateOf, createSession, readSession, verifySession, deleteSession, sessionEnd, signLogin, verifyLogin, log,
} from './lib.mjs';
import { CSP, escapeHtml, gecko, layout, notice } from './ui.mjs';
import { landing } from './home.mjs';
import { RETURN_PATH, completeLink, githubConfig, startLink, tokenOf } from './github.mjs';

const LOGIN_COOKIE = 'gekko16a';
// 以前の版が付けていた ID トークンのクッキー。ログアウトで消すためだけに名前を残す
const ID_COOKIE = 'gekko16i';
// ログインの後の戻り先。state の末尾に印を付けて運ぶ（印のないときはトップページ）
// /code/ と /about/ は Edge の関数がセッションを KVS で確かめる。KVS の書き込みがエッジに届くまで数秒から 1 分ほどかかるので、
// ログインの直後は直接送らず、通るまで試してから移る画面（起動待ち、/_gekko16/ready）を通す
const BACK = {
  settings: { mark: '~s', to: '/_gekko16/settings' },
  code: { mark: '~c', to: '/_gekko16/start' },
  about: { mark: '~a', to: '/_gekko16/ready' },
};
const sqs = new SQSClient({});
const secrets = new SecretsManagerClient({});
let verifier;

function cookieOf(event, name) {
  for (const c of event.cookies ?? []) {
    const i = c.indexOf('=');
    if (i > 0 && c.slice(0, i).trim() === name) return c.slice(i + 1).trim();
  }
  return undefined;
}

function setCookie(name, value, maxAge, path = '/') {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function redirect(location, cookies = []) {
  return { statusCode: 302, headers: { location, 'cache-control': 'no-store' }, cookies };
}

function json(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) };
}

function page(title, main, opts) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP },
    body: layout(title, main, opts),
  };
}

const LOGIN_AGAIN = '<a class="button" href="/_gekko16/login">もう一度ログインする</a>';
// Cognito の側のセッションを消してからログインし直す。Cognito のログイン画面は自分のドメインにセッションを持つので、
// 消したユーザーのセッションが残ると、ログイン画面を出さずに、使えない認可コードを返し続ける
const RELOGIN = '<a class="button" href="/_gekko16/relogin">もう一度ログインする</a>';

async function relogin() {
  const c = await config();
  const q = new URLSearchParams({ client_id: c.clientId, logout_uri: `https://${c.domain}/_gekko16/login` });
  return redirect(`${c.cognitoDomain}/logout?${q}`);
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function idVerifier(c) {
  verifier ??= CognitoJwtVerifier.create({ userPoolId: c.userPoolId, tokenUse: 'id', clientId: c.clientId });
  return verifier;
}

async function login(event) {
  const c = await config();
  // すでに有効なセッションがあれば、Cognito に送り直さない（エッジへの反映を待つ間に、ログインを繰り返さないため）
  if (await verifySession(cookieOf(event, SESSION_COOKIE))) {
    return redirect(BACK[event.queryStringParameters?.next]?.to ?? '/');
  }
  const back = BACK[event.queryStringParameters?.next]?.mark ?? '';
  const state = base64url(crypto.randomBytes(18)) + back;
  const codeVerifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
  const q = new URLSearchParams({
    response_type: 'code', client_id: c.clientId, redirect_uri: `https://${c.domain}/_gekko16/callback`,
    scope: 'openid', state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  return redirect(`${c.cognitoDomain}/oauth2/authorize?${q}`,
    [setCookie(LOGIN_COOKIE, await signLogin(state, codeVerifier), 600, '/_gekko16/')]);
}

// Cognito のクライアントの秘密。ログに出さず、Lambda のメモリにだけ置く
let cachedClientSecret;
async function clientSecret(c) {
  if (!cachedClientSecret) {
    const r = await secrets.send(new GetSecretValueCommand({ SecretId: c.clientSecretArn }));
    cachedClientSecret = r.SecretString;
  }
  return cachedClientSecret;
}

async function callback(event) {
  const c = await config();
  const q = event.queryStringParameters ?? {};
  const pending = await verifyLogin(cookieOf(event, LOGIN_COOKIE));
  if (!pending || !q.code || q.state !== pending.state) {
    return page('ログインをやり直してください', notice('worried', 'ログインをやり直してください',
      `<p class="muted">ログインの途中の情報が合いませんでした。</p>${RELOGIN}`));
  }
  // コンフィデンシャルクライアントとして、クライアントの秘密を Basic 認証で送る（client_secret_basic）
  const basic = Buffer.from(`${c.clientId}:${await clientSecret(c)}`).toString('base64');
  const r = await fetch(`${c.cognitoDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: c.clientId, code: q.code,
      redirect_uri: `https://${c.domain}/_gekko16/callback`, code_verifier: pending.verifier,
    }),
  });
  if (!r.ok) {
    log({ event: 'token-exchange-failed', status: r.status });
    return page('ログインに失敗しました', notice('worried', 'ログインに失敗しました',
      `<p class="muted">しばらくしてから、もう一度試してください。</p>${RELOGIN}`));
  }
  const tokens = await r.json();
  const claims = await idVerifier(c).verify(tokens.id_token);
  const user = claims['cognito:username'];
  if (!NAME.test(user ?? '')) {
    log({ event: 'login-not-allowed', user: String(user).slice(0, 40) });
    return page('この環境は使えません', notice('worried', 'この環境は使えません',
      '<p class="muted">このアカウントの名前は、この環境では使えません。<br>管理者に連絡してください。</p>'));
  }
  const groups = Array.isArray(claims['cognito:groups']) ? claims['cognito:groups'] : [];
  const member = groups.includes(c.workspaceGroup);
  await recordLogin(user, member, claims.sub);
  log({ event: 'login', user, member });
  const to = Object.values(BACK).find((b) => q.state.endsWith(b.mark))?.to ?? '/';
  return redirect(to, [
    setCookie(SESSION_COOKIE, await createSession(user), SESSION_SECONDS),
    setCookie(ID_COOKIE, '', 0, '/_gekko16/'),
    setCookie(LOGIN_COOKIE, '', 0, '/_gekko16/'),
  ]);
}

async function enqueueStart(user) {
  const { queueUrl } = await config();
  // 同じ利用者の「起動」は、10 秒の枠で 1 つにまとめる（タブを 2 つ開いても二重に積まない）
  const slot = Math.floor(Date.now() / 10000);
  await sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl, MessageBody: JSON.stringify({ action: 'start', user }),
    MessageGroupId: user, MessageDeduplicationId: `start-${user}-${slot}`,
  }));
}

// 起動待ちの画面の動き: 状態を 2 秒ごとに見て、3 つの段（起動 → 接続の準備 → まもなく）を進める。
// あいさつは、利用者の PC の時刻で決める。待つ間のひと言は 10 秒ごとに入れ替える（事実だけを書く）
const START_SCRIPT = `
const $ = (id) => document.getElementById(id);
const user = document.body.querySelector('[data-user]').dataset.user;
const h = new Date().getHours();
const night = h >= 18 || h < 5;
$('greet').textContent = (h >= 5 && h < 11 ? 'おはようございます' : night ? 'こんばんは' : 'こんにちは') + '、' + user + ' さん';
if (night) $('sub').firstChild.textContent = '遅くまでおつかれさまです。作業環境を用意しています。';
const tips = [
  'AI が許可リストにない宛先へ送ろうとすると、gekko_16 が止めて記録に残します。',
  'GitHub のトークンは、AI からは見えません。AI に見えるのは偽の値です。',
  '作業ディレクトリは、作業環境を作り直してもそのまま残ります。',
  'AI は、プロジェクトの外には書き込めません。',
  'この作業環境は、' + user + ' さん専用です。ほかの人からは見えません。',
  'タブを閉じて 1 時間たつと、作業環境は一時停止します。開き直すと続きから再開します。',
];
let tip = Math.floor(Math.random() * tips.length);
$('tip').textContent = tips[tip];
setInterval(() => {
  $('tip').style.opacity = 0;
  setTimeout(() => { tip = (tip + 1) % tips.length; $('tip').textContent = tips[tip]; $('tip').style.opacity = 1; }, 600);
}, 10000);
const steps = [...document.querySelectorAll('.step')];
const started = Date.now();
let now = 0, since = Date.now();
function show(step) {
  if (step !== now) { now = step; since = Date.now(); }
  const t = (Date.now() - since) / 1000;
  steps.forEach((el, i) => {
    el.classList.toggle('now', i === now);
    el.querySelector('i').style.width = (i < now ? 100 : i > now ? 0 : Math.round(90 * (1 - Math.exp(-t / 15)))) + '%';
  });
  $('msg').textContent = Math.round((Date.now() - started) / 1000) + ' 秒';
}
async function tick() {
  try {
    const res = await fetch('/_gekko16/status', { cache: 'no-store' });
    // 待っている間にセッションが終わった（別の場所でログインした など）ときは、理由を知らせる画面へ
    if (res.status === 401) { location.replace('/_gekko16/ended?next=code'); return; }
    const s = await res.json();
    if (s.phase === 'error') {
      $('greet').textContent = '起動できませんでした';
      $('sub').textContent = 'しばらくしてから、このページを開き直してください。';
      return;
    }
    if (s.phase === 'resuming') steps[0].lastChild.textContent = '再開';
    if (s.phase === 'ready') {
      show(1);
      const r = await fetch('/code/', { redirect: 'manual', cache: 'no-store' });
      if (r.type !== 'opaqueredirect' && r.ok) { show(2); setTimeout(() => location.replace('/code/'), 400); return; }
    } else show(0);
  } catch (e) { $('msg').textContent = '状態を確かめられません。再試行しています'; }
  setTimeout(tick, 2000);
}
show(0);
tick();`;

function step(label) {
  return `<div class="step"><span class="mark">${gecko('normal', 27)}</span><span class="bar"><i></i></span><span>${label}</span></div>`;
}

// 閲覧だけの利用者（作業環境を持たない）に見せる知らせ
const NO_WORKSPACE = () => page('作業環境がありません', notice('worried', 'この利用者には、作業環境がありません',
  '<p class="muted">紹介ページは見られます。作業環境が要るときは、管理者に連絡してください。</p><a href="/">トップページへ</a>'));

// 作業環境を持てる人なら、その人の sub（ボールトの鍵に使う）を返す。持てない人は null
async function workspaceSub(user) {
  const item = await getUser(user);
  return item?.member === true && item.sub ? item.sub : null;
}

async function start(user) {
  const item = await getUser(user);
  if (!item?.member) return NO_WORKSPACE();
  // 初期化が済んでいなければ、トップページ（初期化のボタン）へ
  if (item.setup !== 'ready') return redirect('/');
  await enqueueStart(user);
  const main = `<div class="wait" data-user="${escapeHtml(user)}">
<div class="hero">${gecko('alive', 130)}</div>
<h1 id="greet">こんにちは、${escapeHtml(user)} さん</h1>
<p id="sub" class="muted">お茶をいれている間に、作業環境を用意しますね。<br>通常は 1 分ほどで切り替わります。</p>
<div class="steps">${step('起動')}${step('接続の準備')}${step('まもなく')}</div>
<p id="msg" class="muted" style="font-size:13px" role="status">0 秒</p>
<div class="tip"><b>ひとこと</b><span id="tip"></span></div></div>`;
  return page('作業環境を準備しています', main, {
    script: START_SCRIPT,
    footer: '<span>このタブを閉じても、起動は続きます。</span><nav><a href="/_gekko16/settings">GitHub との連携</a><a href="/_gekko16/logout">ログアウト</a></nav>',
  });
}

// 終了した MicroVM へ中継して 5xx になったとき、CloudFront がこのページを返す。
// ページを取りに行く要求にクッキーが付くとは限らないので、ここでは利用者を決めず、ブラウザに起動待ちの画面を開き直させる。
// VS Code の iframe（webview）の中では動かさない。
const UNAVAILABLE_SCRIPT = `if (window.top === window) setTimeout(() => location.replace('/_gekko16/start'), 1000);`;

function unavailable() {
  return page('作業環境に接続できません', notice('worried', '作業環境に接続できません',
    '<p class="muted">いま起動し直しています。<br>このまま少しお待ちください。</p><a href="/_gekko16/start">起動待ちの画面を開く</a>'),
  { script: UNAVAILABLE_SCRIPT });
}

// ログインの直後に紹介ページへ移る前の待ち。/about/ が通る（エッジにセッションが届いた）まで試してから移る。
// 見た目は起動待ちの画面にそろえ、何を待っているかと経過の秒数を出す
const READY_SCRIPT = `
const started = Date.now();
async function tick() {
  document.getElementById('msg').textContent = Math.round((Date.now() - started) / 1000) + ' 秒';
  try {
    const r = await fetch('/about/', { redirect: 'manual', cache: 'no-store' });
    if (r.type !== 'opaqueredirect' && r.ok) { location.replace('/about/'); return; }
  } catch (e) {}
  setTimeout(tick, 2000);
}
tick();`;

function ready() {
  const main = `<div class="wait">
<div class="hero">${gecko('alive', 130)}</div>
<h1>紹介ページを用意しています</h1>
<p class="muted">ログインの情報が、近くの配信拠点に届くのを待っています。<br>通常は数秒から 1 分ほどで切り替わります。</p>
<p id="msg" class="muted" style="font-size:13px" role="status">0 秒</p></div>`;
  return page('紹介ページを用意しています', main, {
    script: READY_SCRIPT,
    footer: '<nav><a href="/">トップページへ</a><a href="/_gekko16/logout">ログアウト</a></nav>',
  });
}

async function status(user) {
  const item = await getUser(user);
  return json(200, { phase: item?.vm?.phase ?? 'starting', setup: setupStateOf(item) });
}

// 初期化を始める。フォームの POST だけを受け、ほかのサイトからの送信は Origin で断る
async function setup(user, event) {
  const c = await config();
  const origin = event.headers?.origin ?? '';
  if (origin !== `https://${c.domain}`) {
    log({ event: 'setup-bad-origin', user, origin: origin.slice(0, 80) });
    return redirect('/');
  }
  const token = crypto.randomUUID();
  if (await claimSetup(user, token)) {
    await sqs.send(new SendMessageCommand({
      QueueUrl: c.queueUrl, MessageBody: JSON.stringify({ action: 'setup', user, token }),
      MessageGroupId: user, MessageDeduplicationId: `setup-${token}`,
    }));
    log({ event: 'setup-requested', user });
  }
  return redirect('/');
}

const SETTINGS_NAV = (user) => `<span>${escapeHtml(user)} さん</span><a href="/_gekko16/logout">ログアウト</a>`;

// 連携の画面。状態は 1 行だけ出す（justLinked: GitHub から戻った直後、error: 失敗の知らせ）
function settingsPage(user, { linked, configured, justLinked = false, error = '' }) {
  const state = error
    ? `<p class="status bad">${error}</p>`
    : !configured
      ? '<p class="status bad">GitHub との連携は、まだ用意されていません。管理者に連絡してください。</p>'
      : justLinked
        ? '<p class="status">連携しました。次に Claude Code を起動したときから使えます。</p>'
        : linked ? '<p class="status">連携しています。</p>' : '';
  const action = !configured ? ''
    : linked
      ? '<p class="muted" style="font-size:13px"><a href="/_gekko16/github/connect">もう一度連携する</a>・解除は GitHub の Settings → Applications から</p>'
      : '<p><a class="button" href="/_gekko16/github/connect">GitHub と連携する</a></p>';
  return page('GitHub との連携', `<div class="card">
<div class="row"><div class="badge">${gecko('key', 66)}</div><h1 style="font-size:24px">GitHub との連携</h1></div>
${linked || justLinked ? '' : '<p class="muted">許可すると、作業環境から GitHub に push できるようになります。トークンは AI からは見えません。</p>'}
${state}
${action}
<a href="/">トップページへ</a></div>`, { nav: SETTINGS_NAV(user) });
}

async function settings(user, { justLinked = false, error = '' } = {}) {
  const sub = await workspaceSub(user);
  if (!sub) return NO_WORKSPACE();
  const configured = Boolean(await githubConfig());
  let linked = false;
  if (configured) {
    try {
      linked = Boolean(await tokenOf(sub));
    } catch (e) {
      log({ event: 'github-status-failed', user, name: e.name, message: String(e.message).slice(0, 300) });
    }
  }
  return settingsPage(user, { linked, configured, justLinked: justLinked && linked, error });
}

async function githubConnect(user) {
  const sub = await workspaceSub(user);
  if (!sub) return NO_WORKSPACE();
  if (!(await githubConfig())) return redirect('/_gekko16/settings');
  const url = await startLink(sub);
  // AgentCore Identity が返す認可 URL だけに送る（ほかの宛先へは送らない）
  if (!/^https:\/\/[a-z0-9.-]+\.amazonaws\.com\//.test(url) && !url.startsWith('https://github.com/')) {
    log({ event: 'github-unexpected-url', user, host: String(url).slice(0, 80) });
    throw new Error('想定外の認可 URL');
  }
  log({ event: 'github-link-started', user });
  return redirect(url);
}

async function githubCallback(user, event) {
  const sub = await workspaceSub(user);
  if (!sub) return NO_WORKSPACE();
  const sessionUri = event.queryStringParameters?.session_id ?? '';
  if (!sessionUri || sessionUri.length > 2048) {
    return settings(user, { error: 'GitHub からの戻りに、必要な情報がありませんでした。もう一度試してください。' });
  }
  try {
    await completeLink(sub, sessionUri);
  } catch (e) {
    // 別の利用者が始めた連携を完了しようとしたときも、ここに来る
    log({ event: 'github-link-failed', user, name: e.name, message: String(e.message).slice(0, 300) });
    return settings(user, { error: '連携できませんでした。もう一度試してください。' });
  }
  log({ event: 'github-linked', user });
  return redirect('/_gekko16/settings?linked=1');
}

// セッションを作ってから、この時間の間は「ログインの直後」とみなし、/code/ と /about/ へは待ちの画面を通す。
// KVS の書き込みがエッジに届くまでの時間（実験 6 で 10〜60 秒）に、余裕を足した値
const FRESH_MS = 90 * 1000;

// トップページ。ログインしていなくても開ける
async function home(session) {
  if (!session) return page('gekko_16', landing(null).main);
  const { user } = session;
  const item = await getUser(user);
  const workspace = item?.member === true;
  const running = workspace && item?.vm?.phase === 'ready';
  const fresh = Date.now() - session.createdAt < FRESH_MS;
  const l = landing(user, { hasWorkspace: workspace, setup: setupStateOf(item), setupAt: item?.setupAt ?? '', running, fresh });
  return page('gekko_16', l.main, { nav: l.nav, script: l.script });
}

// セッションが終わったことを知らせる画面。理由は、クッキーと KVS の元のストアから決める（URL の値は信じない）
const ENDED = {
  replaced: { mood: 'worried', title: '別の場所でログインしました',
    text: '別のブラウザでログインしたため、<br>こちらはログアウトしました。<br>心当たりがなければ、<br>管理者に連絡してください。' },
  expired: { mood: 'sleepy', title: 'ログインの期限が来ました', text: 'ログインしてから 8 時間たったので、ログアウトしました。' },
  ended: { mood: 'sleepy', title: 'ログインが終わりました', text: 'もう一度ログインしてください。' },
};

async function ended(event, session) {
  const nextKey = BACK[event.queryStringParameters?.next] ? event.queryStringParameters.next : '';
  // Edge にまだ新しい行が届いていないだけなら、待ちの画面へ戻す
  if (session) return redirect(BACK[nextKey]?.to ?? '/');
  const cookie = cookieOf(event, SESSION_COOKIE);
  const end = cookie ? await sessionEnd(cookie) : { reason: 'ended' };
  const m = ENDED[end.reason];
  log({ event: 'session-ended', reason: end.reason, user: end.user });
  const again = `<a class="button" href="/_gekko16/login${nextKey ? `?next=${nextKey}` : ''}">もう一度ログインする</a>`;
  return {
    ...page(m.title, notice(m.mood, m.title, `<p class="muted">${m.text}</p>${again}`)),
    cookies: [setCookie(SESSION_COOKIE, '', 0)],
  };
}

async function logout(event, user) {
  const c = await config();
  await deleteSession(cookieOf(event, SESSION_COOKIE), user);
  log({ event: 'logout', user });
  const q = new URLSearchParams({ client_id: c.clientId, logout_uri: `https://${c.domain}/_gekko16/bye` });
  return redirect(`${c.cognitoDomain}/logout?${q}`, [setCookie(SESSION_COOKIE, '', 0), setCookie(ID_COOKIE, '', 0, '/_gekko16/')]);
}

export async function handler(event) {
  const path = event.rawPath ?? '';
  const method = event.requestContext?.http?.method ?? 'GET';
  try {
    if (path === '/_gekko16/login') return await login(event);
    if (path === '/_gekko16/callback') return await callback(event);
    if (path === '/_gekko16/relogin') return await relogin();
    if (path === '/_gekko16/unavailable') return unavailable();
    if (path === '/_gekko16/bye') {
      return page('ログアウトしました', notice('sleepy', 'おつかれさまでした',
        `<p class="muted">ログアウトしました。<br>作業ディレクトリは、そのまま残っています。</p>${LOGIN_AGAIN}`));
    }
    const session = await readSession(cookieOf(event, SESSION_COOKIE));
    const user = session?.user ?? null;
    const hasCookie = cookieOf(event, SESSION_COOKIE) !== undefined;
    if (path === '/_gekko16/ended') return await ended(event, await readSession(cookieOf(event, SESSION_COOKIE), { fresh: true }));
    // クッキーはあるのに通らないときは、黙ってログインへ戻さず、理由を知らせる
    if (!session && hasCookie && path !== '/_gekko16/status') return redirect('/_gekko16/ended');
    if (path === '/' || path === '') return await home(session);
    if (path === '/about') return redirect('/about/');
    if (!path.startsWith('/_gekko16/')) return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
    if (!user) {
      return path === '/_gekko16/status' ? json(401, { error: 'ログインしていない' }) : redirect('/_gekko16/login');
    }
    if (path === '/_gekko16/setup') return method === 'POST' ? await setup(user, event) : redirect('/');
    if (path === '/_gekko16/start') return await start(user);
    if (path === '/_gekko16/status') return await status(user);
    if (path === '/_gekko16/settings' && method === 'GET') {
      return await settings(user, { justLinked: event.queryStringParameters?.linked === '1' });
    }
    if (path === '/_gekko16/github/connect') return await githubConnect(user);
    if (path === RETURN_PATH) return await githubCallback(user, event);
    if (path === '/_gekko16/ready') return ready();
    if (path === '/_gekko16/logout') return await logout(event, user);
    return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
  } catch (e) {
    log({ event: 'error', path, name: e.name, message: String(e.message).slice(0, 300) });
    return page('問題が起きました', notice('worried', '問題が起きました', '<p class="muted">しばらくしてから、もう一度試してください。</p>'));
  }
}
