// 画面の Lambda（CloudFront の /_gekko16/* から、OAC 付きの関数 URL で呼ばれる）。
//   /                   … トップページ（ログインしていなくても開ける）。開発環境、鍵の登録、紹介ページへ
//   /about              … /about/ へ送る。/about/* は S3 の紹介ページで、この Lambda は通らない
//   /_gekko16/login     … Cognito のログインへ送る（認可コードと PKCE）。?next=settings|code|about で戻り先を決める
//   /_gekko16/callback  … ID トークンを確かめ、セッションのクッキーを付ける
//   /_gekko16/start     … 起動待ちの画面。SQS に「起動」を入れるだけで、自分では起動しない
//   /_gekko16/status    … 起動待ちの画面が見る状態（読むだけ）
//   /_gekko16/settings  … claude.ai のトークンと GitHub の PAT を、本人の SSM のパスに格納する。
//                          書くのは、本人の ID トークンを ID プールで換えた資格情報（画面の Lambda の権限では書けない）
//   /_gekko16/logout, /_gekko16/bye … ログアウト
//   /_gekko16/unavailable … MicroVM が 5xx を返したときに、CloudFront のカスタムエラー応答が返すページ。
//                          利用者に依らない静的なページで、ブラウザに /_gekko16/start を開き直させる
// 利用者は、セッションのクッキーだけで決める。URL や本文の値では決めない。
import crypto from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { SSMClient, PutParameterCommand } from '@aws-sdk/client-ssm';
import { CognitoIdentityClient, GetIdCommand, GetCredentialsForIdentityCommand } from '@aws-sdk/client-cognito-identity';
import {
  SESSION_COOKIE, SESSION_SECONDS, config, readState, signSession, verifySession, signLogin, verifyLogin, log,
} from './lib.mjs';
import { CSP, escapeHtml, gecko, layout, notice } from './ui.mjs';
import { landing } from './home.mjs';

const LOGIN_COOKIE = 'gekko16a';
// ID トークン。設定の画面で、本人の資格情報に換えるために使う。/_gekko16/ の下にだけ送られ、MicroVM には届かない
const ID_COOKIE = 'gekko16i';
const ID_SECONDS = 3600;
// ログインの後の戻り先。state の末尾に印を付けて運ぶ（印のないときはトップページ）
const BACK = { settings: { mark: '~s', to: '/_gekko16/settings' }, code: { mark: '~c', to: '/code/' }, about: { mark: '~a', to: '/about/' } };
const sqs = new SQSClient({});
const identity = new CognitoIdentityClient({});
let verifier;

// 格納できる秘密の種類。値の頭で取り違えを防ぐ
const CREDENTIALS = {
  'claude-oauth': { parameter: 'claude-oauth-token', prefix: 'sk-ant-oat01-' },
  'github-pat': { parameter: 'github-pat', prefix: 'github_pat_' },
};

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

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function idVerifier(c) {
  verifier ??= CognitoJwtVerifier.create({ userPoolId: c.userPoolId, tokenUse: 'id', clientId: c.clientId });
  return verifier;
}

async function login(event) {
  const c = await config();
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

async function callback(event) {
  const c = await config();
  const q = event.queryStringParameters ?? {};
  const pending = await verifyLogin(cookieOf(event, LOGIN_COOKIE));
  if (!pending || !q.code || q.state !== pending.state) {
    return page('ログインをやり直してください', notice('worried', 'ログインをやり直してください',
      `<p class="muted">ログインの途中の情報が合いませんでした。</p>${LOGIN_AGAIN}`));
  }
  const r = await fetch(`${c.cognitoDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: c.clientId, code: q.code,
      redirect_uri: `https://${c.domain}/_gekko16/callback`, code_verifier: pending.verifier,
    }),
  });
  if (!r.ok) {
    log({ event: 'token-exchange-failed', status: r.status });
    return page('ログインに失敗しました', notice('worried', 'ログインに失敗しました',
      `<p class="muted">しばらくしてから、もう一度試してください。</p>${LOGIN_AGAIN}`));
  }
  const tokens = await r.json();
  const claims = await idVerifier(c).verify(tokens.id_token);
  const user = claims['cognito:username'];
  if (!c.users.includes(user) && !(c.viewers ?? []).includes(user)) {
    log({ event: 'login-not-allowed', user: String(user).slice(0, 40) });
    return page('この環境は使えません', notice('worried', 'この環境は使えません',
      '<p class="muted">このアカウントには、作業環境が用意されていません。<br>管理者に連絡してください。</p>'));
  }
  log({ event: 'login', user });
  const to = Object.values(BACK).find((b) => q.state.endsWith(b.mark))?.to ?? '/';
  return redirect(to, [
    setCookie(SESSION_COOKIE, await signSession(user), SESSION_SECONDS),
    setCookie(ID_COOKIE, tokens.id_token, ID_SECONDS, '/_gekko16/'),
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
  'Claude と GitHub の鍵は、AI からは見えません。AI に見えるのは偽の値です。',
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
    const s = await (await fetch('/_gekko16/status', { cache: 'no-store' })).json();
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

async function hasWorkspace(user) {
  return (await config()).users.includes(user);
}

async function start(user) {
  if (!(await hasWorkspace(user))) return NO_WORKSPACE();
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
    footer: '<span>このタブを閉じても、起動は続きます。</span><nav><a href="/_gekko16/settings">鍵の登録</a><a href="/_gekko16/logout">ログアウト</a></nav>',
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

async function status(user) {
  const s = await readState(user);
  return json(200, { phase: s?.phase ?? 'starting' });
}

const SETTINGS_SCRIPT = `
const form = document.getElementById('f'); const msg = document.getElementById('msg');
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const body = JSON.stringify({ kind: form.kind.value, value: form.value.value.trim() });
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const r = await fetch('/_gekko16/settings', { method: 'POST', headers: { 'content-type': 'application/json', 'x-amz-content-sha256': hash }, body });
  if (r.status === 401) { location.href = '/_gekko16/login?next=settings'; return; }
  const j = await r.json().catch(() => ({}));
  msg.textContent = r.ok ? '登録しました。次に Claude Code を起動したときから使われます。' : ('登録できませんでした: ' + (j.error ?? r.status));
  msg.classList.toggle('bad', !r.ok);
  if (r.ok) form.value.value = '';
});`;

function settingsPage(user) {
  return page('鍵の登録', `<div class="card">
<div class="row"><div class="badge">${gecko('key', 66)}</div><h1 style="font-size:24px">鍵を登録します</h1></div>
<p class="muted">Claude と GitHub の鍵を、${escapeHtml(user)} さんの作業環境に登録します。鍵は暗号化して保管します。AI からは見えず、この画面にも二度と表示しません。</p>
<form id="f"><label>種類<select name="kind"><option value="claude-oauth">claude.ai のトークン（sk-ant-oat01- で始まる）</option>
<option value="github-pat">GitHub の PAT（github_pat_ で始まる）</option></select></label>
<label>値<input name="value" type="password" autocomplete="off" required></label><button type="submit">登録する</button></form>
<p id="msg" class="status" role="status"></p><a href="/">トップページへ</a></div>`, { script: SETTINGS_SCRIPT, nav: `<span>${escapeHtml(user)} さん</span><a href="/_gekko16/logout">ログアウト</a>` });
}

// ID トークンのクッキーを確かめる。セッションの利用者と違うか、期限が切れていれば null
async function idTokenOf(event, user) {
  const token = cookieOf(event, ID_COOKIE);
  if (!token) return null;
  try {
    const claims = await idVerifier(await config()).verify(token);
    return claims['cognito:username'] === user ? token : null;
  } catch {
    return null;
  }
}

// 本人の ID トークンを、ID プールで一時的な資格情報に換える。資格情報は、本人の利用者名をタグに持つ
async function userSsm(c, idToken) {
  const logins = { [c.identityProvider]: idToken };
  const { IdentityId } = await identity.send(new GetIdCommand({ IdentityPoolId: c.identityPoolId, Logins: logins }));
  const { Credentials: k } = await identity.send(new GetCredentialsForIdentityCommand({ IdentityId, Logins: logins }));
  return new SSMClient({
    credentials: { accessKeyId: k.AccessKeyId, secretAccessKey: k.SecretKey, sessionToken: k.SessionToken, expiration: k.Expiration },
  });
}

async function settings(user, event) {
  if (!(await hasWorkspace(user))) return NO_WORKSPACE();
  if (!(await idTokenOf(event, user))) return redirect('/_gekko16/login?next=settings');
  return settingsPage(user);
}

async function saveSetting(user, event) {
  if (!(await hasWorkspace(user))) return json(403, { error: '作業環境がない' });
  const idToken = await idTokenOf(event, user);
  if (!idToken) return json(401, { error: 'ログインし直す' });
  let body;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : (event.body ?? '');
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: '本文が JSON ではない' });
  }
  const spec = CREDENTIALS[body?.kind];
  const value = String(body?.value ?? '');
  if (!spec) return json(400, { error: '種類が違う' });
  if (!value.startsWith(spec.prefix) || value.length > 512 || /\s/.test(value)) {
    return json(400, { error: `値は ${spec.prefix} で始まる 1 行の文字列にする` });
  }
  const c = await config();
  const ssm = await userSsm(c, idToken);
  await ssm.send(new PutParameterCommand({
    Name: `/gekko16/users/${user}/${spec.parameter}`, Type: 'SecureString', KeyId: c.secretsKeyArn,
    Overwrite: true, Value: value,
  }));
  log({ event: 'credential-stored', user, kind: body.kind, length: value.length });
  return json(200, { ok: true });
}

// トップページ。ログインしていなくても開ける
async function home(user) {
  if (!user) return page('gekko_16', landing(null).main);
  const workspace = await hasWorkspace(user);
  const running = workspace && (await readState(user))?.phase === 'ready';
  const l = landing(user, { hasWorkspace: workspace, running });
  return page('gekko_16', l.main, { nav: l.nav, script: l.script });
}

async function logout() {
  const c = await config();
  const q = new URLSearchParams({ client_id: c.clientId, logout_uri: `https://${c.domain}/_gekko16/bye` });
  return redirect(`${c.cognitoDomain}/logout?${q}`, [setCookie(SESSION_COOKIE, '', 0), setCookie(ID_COOKIE, '', 0, '/_gekko16/')]);
}

export async function handler(event) {
  const path = event.rawPath ?? '';
  const method = event.requestContext?.http?.method ?? 'GET';
  try {
    if (path === '/_gekko16/login') return await login(event);
    if (path === '/_gekko16/callback') return await callback(event);
    if (path === '/_gekko16/unavailable') return unavailable();
    if (path === '/_gekko16/bye') {
      return page('ログアウトしました', notice('sleepy', 'おつかれさまでした',
        `<p class="muted">ログアウトしました。<br>作業ディレクトリは、そのまま残っています。</p>${LOGIN_AGAIN}`));
    }
    const user = await verifySession(cookieOf(event, SESSION_COOKIE));
    if (path === '/' || path === '') return await home(user);
    if (path === '/about') return redirect('/about/');
    if (!path.startsWith('/_gekko16/')) return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
    if (!user) {
      return path === '/_gekko16/status' ? json(401, { error: 'ログインしていない' }) : redirect('/_gekko16/login');
    }
    if (path === '/_gekko16/start') return await start(user);
    if (path === '/_gekko16/status') return await status(user);
    if (path === '/_gekko16/settings') return method === 'POST' ? await saveSetting(user, event) : await settings(user, event);
    if (path === '/_gekko16/logout') return await logout();
    return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
  } catch (e) {
    log({ event: 'error', path, name: e.name, message: String(e.message).slice(0, 300) });
    return page('問題が起きました', notice('worried', '問題が起きました', '<p class="muted">しばらくしてから、もう一度試してください。</p>'));
  }
}
