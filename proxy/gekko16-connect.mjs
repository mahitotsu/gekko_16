#!/usr/bin/env node
// 接続用プロキシ。利用者の PC で動かす。資格情報は、利用者の SSO のプロファイル（AWS_PROFILE）から取る。
//
//   node gekko16-connect.mjs up --user <名前>                本人の MicroVM を起動か再開し、http://localhost:8000 で中継する
//   node gekko16-connect.mjs down --user <名前>              本人の MicroVM を一時停止する
//   node gekko16-connect.mjs terminate --user <名前>         本人の MicroVM を終了する（EFS の作業は残る）
//   node gekko16-connect.mjs status --user <名前>            状態を表示する
//   node gekko16-connect.mjs set-credential claude-oauth|github-pat --user <名前>
//                                                          `claude setup-token` のトークンを、画面に出さずに受けて格納する
//
// --user を省くと、環境変数 GEKKO16_USER を使う。
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LambdaMicrovmsClient, RunMicrovmCommand, GetMicrovmCommand, ResumeMicrovmCommand,
  SuspendMicrovmCommand, TerminateMicrovmCommand, CreateMicrovmAuthTokenCommand,
} from '@aws-sdk/client-lambda-microvms';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

const REGION = 'ap-northeast-1';
const PORT = 8000;
const TOKEN_MINUTES = 60;
const TOKEN_REFRESH_MS = 50 * 60 * 1000;
const STATE_DIR = path.join(os.homedir(), '.gekko16');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const USER_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const microvms = new LambdaMicrovmsClient({ region: REGION });
const ssm = new SSMClient({ region: REGION });

function log(...args) {
  console.error('gekko16:', ...args);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--user') out.user = argv[++i];
    else out._.push(argv[i]);
  }
  out.user ??= process.env.GEKKO16_USER;
  if (!out.user || !USER_RE.test(out.user)) {
    throw new Error('利用者名を --user か GEKKO16_USER で渡す（英小文字・数字・ハイフン）');
  }
  return out;
}

function readState(user) {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return s[user] ?? null;
  } catch {
    return null;
  }
}

function writeState(user, value) {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { /* 初回 */ }
  if (value) all[user] = value; else delete all[user];
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATE_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
}

async function loadConfig(user) {
  const r = await ssm.send(new GetParameterCommand({ Name: `/gekko16/users/${user}/config` }));
  return JSON.parse(r.Parameter.Value);
}

const hostOf = (endpoint) => endpoint.replace(/^https?:\/\//, '').replace(/\/.*$/, '');

async function getMicrovm(id) {
  try {
    return await microvms.send(new GetMicrovmCommand({ microvmIdentifier: id }));
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') return null;
    throw e;
  }
}

async function waitFor(id, wanted, seconds = 300) {
  const deadline = Date.now() + seconds * 1000;
  let vm;
  while (Date.now() < deadline) {
    vm = await getMicrovm(id);
    if (vm && wanted.includes(vm.state)) return vm;
    if (!vm || vm.state === 'TERMINATED') throw new Error(`MicroVM ${id} は終了している（${vm?.stateReason ?? '不明'}）`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`MicroVM ${id} が ${wanted.join('/')} にならない（いまは ${vm?.state}）`);
}

async function ensureMicrovm(user) {
  const saved = readState(user);
  if (saved) {
    const vm = await getMicrovm(saved.microvmId);
    if (vm && vm.state === 'RUNNING') return vm;
    if (vm && (vm.state === 'SUSPENDED' || vm.state === 'SUSPENDING')) {
      if (vm.state === 'SUSPENDING') await waitFor(vm.microvmId, ['SUSPENDED']);
      log(`再開する: ${vm.microvmId}`);
      await microvms.send(new ResumeMicrovmCommand({ microvmIdentifier: vm.microvmId }));
      return waitFor(vm.microvmId, ['RUNNING']);
    }
    if (vm && vm.state === 'PENDING') return waitFor(vm.microvmId, ['RUNNING']);
    log(`前の MicroVM ${saved.microvmId} は使えない（${vm?.state ?? 'なし'}）。新しく起動する`);
  }
  const config = await loadConfig(user);
  const payload = {
    user, region: config.region, fileSystemId: config.fileSystemId, accessPointId: config.accessPointId,
  };
  log(`起動する: イメージの版 ${config.imageVersion}`);
  const vm = await microvms.send(new RunMicrovmCommand({
    imageIdentifier: config.imageArn,
    imageVersion: config.imageVersion,
    executionRoleArn: config.executionRoleArn,
    egressNetworkConnectors: [config.connectorArn],
    idlePolicy: { maxIdleDurationSeconds: 3600, suspendedDurationSeconds: 28800, autoResumeEnabled: true },
    logging: { cloudWatch: { logGroup: config.logGroup } },
    maximumDurationInSeconds: 28800,
    runHookPayload: JSON.stringify(payload),
  }));
  writeState(user, { microvmId: vm.microvmId, endpoint: vm.endpoint, startedAt: new Date().toISOString() });
  return vm.state === 'RUNNING' ? vm : waitFor(vm.microvmId, ['RUNNING']);
}

async function newAuthHeaders(id) {
  const r = await microvms.send(new CreateMicrovmAuthTokenCommand({
    microvmIdentifier: id, expirationInMinutes: TOKEN_MINUTES, allowedPorts: [{ port: PORT }],
  }));
  const entries = Object.entries(r.authToken ?? {});
  if (entries.length === 0) throw new Error('認証トークンが空');
  // 返る形は { ヘッダー名: 値 }。ヘッダー名でなければ X-aws-proxy-auth に入れる
  const headers = {};
  for (const [k, v] of entries) headers[/^x-aws-/i.test(k) ? k.toLowerCase() : 'x-aws-proxy-auth'] = v;
  headers['x-aws-proxy-port'] = String(PORT);
  return headers;
}

// Host はエンドポイントに書き換える（Lambda の入口が振り分けに使う）。VS Code は接続先（remoteAuthority）を
// X-Forwarded-Host から決めるので、ブラウザが見ている元の Host（localhost:8000）をそこに入れる
function forwardHeaders(req, epHost, auth) {
  const original = req.headers.host ?? `localhost:${PORT}`;
  const h = { ...req.headers, ...auth, host: epHost, 'x-forwarded-host': original, 'x-original-host': original };
  if (h.origin) h.origin = `https://${epHost}`;
  return h;
}

async function up(user) {
  let vm = await ensureMicrovm(user);
  const epHost = hostOf(vm.endpoint);
  writeState(user, { ...(readState(user) ?? {}), microvmId: vm.microvmId, endpoint: vm.endpoint });
  let auth = await newAuthHeaders(vm.microvmId);
  setInterval(async () => {
    try {
      auth = await newAuthHeaders(vm.microvmId);
      log('トークンを発行し直した');
    } catch (e) {
      log('トークンの発行に失敗:', e.message);
    }
  }, TOKEN_REFRESH_MS).unref();

  const server = http.createServer((req, res) => {
    const upstream = https.request({
      host: epHost, port: 443, servername: epHost, method: req.method, path: req.url,
      headers: forwardHeaders(req, epHost, auth),
    }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    upstream.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`gekko16: 転送に失敗した: ${e.message}\n`);
    });
    req.pipe(upstream);
  });

  // WebSocket（ターミナルと拡張の通信）は、アップグレードの要求に認証のヘッダーを足して、TLS のまま中継する
  server.on('upgrade', (req, socket, head) => {
    const upstream = tls.connect({ host: epHost, port: 443, servername: epHost, ALPNProtocols: ['http/1.1'] }, () => {
      let text = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(forwardHeaders(req, epHost, auth))) {
        for (const one of Array.isArray(v) ? v : [v]) text += `${k}: ${one}\r\n`;
      }
      upstream.write(text + '\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => { socket.destroy(); upstream.destroy(); };
    upstream.on('error', close);
    socket.on('error', close);
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });

  server.listen(PORT, '127.0.0.1', () => {
    log(`MicroVM ${vm.microvmId} につないだ。ブラウザで http://localhost:${PORT} を開く（Ctrl-C で中継を止める。MicroVM は動いたまま）`);
  });
}

async function down(user) {
  const s = readState(user);
  if (!s) return log('覚えている MicroVM がない');
  await microvms.send(new SuspendMicrovmCommand({ microvmIdentifier: s.microvmId }));
  log(`一時停止を頼んだ: ${s.microvmId}`);
}

async function terminate(user) {
  const s = readState(user);
  if (!s) return log('覚えている MicroVM がない');
  await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: s.microvmId }));
  writeState(user, null);
  log(`終了を頼んだ: ${s.microvmId}（EFS の作業は残る）`);
}

async function status(user) {
  const s = readState(user);
  if (!s) return log('覚えている MicroVM がない');
  const vm = await getMicrovm(s.microvmId);
  console.log(JSON.stringify({ microvmId: s.microvmId, state: vm?.state ?? 'NOT_FOUND', stateReason: vm?.stateReason, imageVersion: vm?.imageVersion }, null, 2));
}

// 入力を画面に出さずに 1 行読む。貼り付けも受ける
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('端末から実行する（入力を画面に出さないため）'));
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false); process.stderr.write('\n');
          return reject(new Error('中止した'));
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

// 利用者が自分で格納する秘密の種類。値は画面に出さず、形だけを確かめる
const CREDENTIALS = {
  'claude-oauth': {
    param: 'claude-oauth-token', prefix: 'sk-ant-oat01-',
    prompt: '`claude setup-token` が表示したトークンを貼り付けて Enter（画面には出ない）: ',
    description: 'claude.ai subscription token for gekko16 (written by the user)',
  },
  'github-pat': {
    param: 'github-pat', prefix: 'github_pat_',
    prompt: '検証用のリポジトリだけに書ける fine-grained PAT を貼り付けて Enter（画面には出ない）: ',
    description: 'GitHub fine-grained PAT for gekko16 (written by the user)',
  },
};

async function setCredential(user, kind) {
  const c = CREDENTIALS[kind];
  if (!c) throw new Error(`種類は ${Object.keys(CREDENTIALS).join(' か ')}`);
  const value = (await readHidden(c.prompt)).trim();
  if (!value.startsWith(c.prefix)) throw new Error(`${kind} の形ではない（${c.prefix} で始まる）`);
  const name = `/gekko16/users/${user}/${c.param}`;
  await ssm.send(new PutParameterCommand({
    Name: name, Value: value, Type: 'SecureString', Overwrite: true, Description: c.description,
  }));
  log(`${name} に SecureString で格納した（長さ ${value.length}）`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'up': return up(args.user);
    case 'down': return down(args.user);
    case 'terminate': return terminate(args.user);
    case 'status': return status(args.user);
    case 'set-credential': return setCredential(args.user, args._[0]);
    default:
      throw new Error('使い方: gekko16-connect.mjs up|down|terminate|status|set-credential claude-oauth|github-pat --user <名前>');
  }
}

main().catch((e) => {
  log(e.message ?? e);
  process.exit(1);
});
