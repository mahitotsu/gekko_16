// 画面の Lambda（CloudFront の /_gekko16/* から、OAC 付きの関数 URL で呼ばれる）。
//   /_gekko16/login     … Cognito のマネージドログインへ送る（認可コードと PKCE）
//   /_gekko16/callback  … ID トークンを確かめ、セッションのクッキーを付ける
//   /_gekko16/start     … 起動待ちの画面。SQS に「起動」を入れるだけで、自分では起動しない
//   /_gekko16/status    … 起動待ちの画面が見る状態（読むだけ）
//   /_gekko16/settings  … claude.ai のトークンと GitHub の PAT を、本人の SSM のパスに格納する
//   /_gekko16/logout, /_gekko16/bye … ログアウト
// 利用者は、セッションのクッキーだけで決める。URL や本文の値では決めない。
import crypto from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  SESSION_COOKIE, SESSION_SECONDS, config, ssm, readState, signSession, verifySession, signLogin, verifyLogin, log,
} from './lib.mjs';

const LOGIN_COOKIE = 'gekko16a';
const sqs = new SQSClient({});
let verifier;

// 格納できる秘密の種類。値の頭で取り違えを防ぐ（proxy/gekko16-connect.mjs の set-credential と同じ）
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

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function page(title, body, script = '') {
  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'",
    },
    body: `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.7;color:#222;background:#fff}
@media (prefers-color-scheme:dark){body{color:#ddd;background:#1e1e1e}input,select{background:#2a2a2a;color:#ddd}}
h1{font-size:1.4rem}.muted{color:#888}label{display:block;margin-top:1rem}input,select{width:100%;padding:.4rem;font:inherit}
button{margin-top:1rem;padding:.5rem 1.2rem;font:inherit}#msg{margin-top:1rem}
</style></head><body><h1>${escapeHtml(title)}</h1>${body}${script ? `<script>${script}</script>` : ''}</body></html>`,
  };
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

async function login() {
  const c = await config();
  const state = base64url(crypto.randomBytes(18));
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
    return page('ログインをやり直してください', '<p>ログインの途中の情報が合いませんでした。</p><p><a href="/_gekko16/login">もう一度ログインする</a></p>');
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
    return page('ログインに失敗しました', '<p><a href="/_gekko16/login">もう一度ログインする</a></p>');
  }
  const tokens = await r.json();
  verifier ??= CognitoJwtVerifier.create({ userPoolId: c.userPoolId, tokenUse: 'id', clientId: c.clientId });
  const claims = await verifier.verify(tokens.id_token);
  const user = claims['cognito:username'];
  if (!c.users.includes(user)) {
    log({ event: 'login-not-allowed', user: String(user).slice(0, 40) });
    return page('この環境は使えません', '<p>このアカウントには、作業環境が用意されていません。管理者に連絡してください。</p>');
  }
  log({ event: 'login', user });
  return redirect('/', [
    setCookie(SESSION_COOKIE, await signSession(user), SESSION_SECONDS),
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

const START_SCRIPT = `
const msg = document.getElementById('msg');
const labels = { starting: '作業環境を起動しています', resuming: '作業環境を再開しています', ready: '接続の準備をしています', error: '起動に失敗しました。しばらくしてから、このページを開き直してください' };
let started = Date.now();
async function tick() {
  try {
    const s = await (await fetch('/_gekko16/status', { cache: 'no-store' })).json();
    msg.textContent = (labels[s.phase] ?? '準備しています') + '（' + Math.round((Date.now() - started) / 1000) + ' 秒）';
    if (s.phase === 'ready') {
      const r = await fetch('/', { redirect: 'manual', cache: 'no-store' });
      if (r.type !== 'opaqueredirect' && r.ok) { location.replace('/'); return; }
    }
  } catch (e) { msg.textContent = '状態を確かめられません。再試行しています'; }
  setTimeout(tick, 2000);
}
tick();`;

async function start(user) {
  await enqueueStart(user);
  return page('作業環境を準備しています',
    `<p id="msg">作業環境を起動しています</p><p class="muted">${escapeHtml(user)} としてログインしています。通常は 20 秒ほどで切り替わります。このタブを閉じても、起動は続きます。</p>`,
    START_SCRIPT);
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
  const j = await r.json().catch(() => ({}));
  msg.textContent = r.ok ? '格納しました。次に Claude Code を起動したときから使われます。' : ('格納できませんでした: ' + (j.error ?? r.status));
  if (r.ok) form.value.value = '';
});`;

function settingsPage(user) {
  return page('秘密の格納',
    `<p>${escapeHtml(user)} の作業環境で使う値を格納します。値は暗号化して保存し、この画面には二度と表示しません。</p>
<form id="f"><label>種類<select name="kind"><option value="claude-oauth">claude.ai のトークン（sk-ant-oat01- で始まる）</option>
<option value="github-pat">GitHub の PAT（github_pat_ で始まる）</option></select></label>
<label>値<input name="value" type="password" autocomplete="off" required></label><button type="submit">格納する</button></form>
<p id="msg" role="status"></p><p><a href="/">作業環境へ戻る</a></p>`, SETTINGS_SCRIPT);
}

async function saveSetting(user, event) {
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
  await ssm.send(new PutParameterCommand({
    Name: `/gekko16/users/${user}/${spec.parameter}`, Type: 'SecureString', Overwrite: true, Value: value,
  }));
  log({ event: 'credential-stored', user, kind: body.kind, length: value.length });
  return json(200, { ok: true });
}

async function logout() {
  const c = await config();
  const q = new URLSearchParams({ client_id: c.clientId, logout_uri: `https://${c.domain}/_gekko16/bye` });
  return redirect(`${c.cognitoDomain}/logout?${q}`, [setCookie(SESSION_COOKIE, '', 0)]);
}

export async function handler(event) {
  const path = event.rawPath ?? '';
  const method = event.requestContext?.http?.method ?? 'GET';
  try {
    if (path === '/_gekko16/login') return await login();
    if (path === '/_gekko16/callback') return await callback(event);
    if (path === '/_gekko16/bye') {
      return page('ログアウトしました', '<p><a href="/_gekko16/login">もう一度ログインする</a></p>');
    }
    const user = await verifySession(cookieOf(event, SESSION_COOKIE));
    if (!user) {
      return path === '/_gekko16/status' ? json(401, { error: 'ログインしていない' }) : redirect('/_gekko16/login');
    }
    if (path === '/_gekko16/start') return await start(user);
    if (path === '/_gekko16/status') return await status(user);
    if (path === '/_gekko16/settings') return method === 'POST' ? await saveSetting(user, event) : settingsPage(user);
    if (path === '/_gekko16/logout') return await logout();
    return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
  } catch (e) {
    log({ event: 'error', path, name: e.name, message: String(e.message).slice(0, 300) });
    return page('問題が起きました', '<p>しばらくしてから、もう一度試してください。</p>');
  }
}
