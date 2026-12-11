// 画面の Lambda（web.mjs）とワーカー（worker.mjs）が共有する部品。
// 設定は SSM の /gekko16/edge/config（CDK が書く）、署名の鍵は /gekko16/edge/session-key（setup-key.mjs が書く）。
import crypto from 'node:crypto';
import '@aws-sdk/signature-v4a';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';

export const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SESSION_COOKIE = 'gekko16s';
export const SESSION_SECONDS = 8 * 3600;

export const ssm = new SSMClient({});
const kvs = new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });

let cachedConfig;
let cachedKey;

export async function config() {
  if (!cachedConfig) {
    const r = await ssm.send(new GetParameterCommand({ Name: process.env.CONFIG_PARAMETER }));
    cachedConfig = JSON.parse(r.Parameter.Value);
  }
  return cachedConfig;
}

async function sessionKey() {
  if (!cachedKey) {
    const r = await ssm.send(new GetParameterCommand({ Name: process.env.SESSION_KEY_PARAMETER, WithDecryption: true }));
    cachedKey = r.Parameter.Value;
  }
  return cachedKey;
}

function hmac(key, text) {
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

function sameText(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// セッションのクッキー: 「利用者名.期限（UNIX 秒）.署名」。Edge の関数（viewer-request.js）と同じ形
export async function signSession(user) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${user}.${exp}.${hmac(await sessionKey(), `${user}.${exp}`)}`;
}

export async function verifySession(value) {
  const parts = String(value ?? '').split('.');
  if (parts.length !== 3) return null;
  const [user, exp, sig] = parts;
  if (!NAME.test(user) || !/^[0-9]{1,12}$/.test(exp)) return null;
  if (Number(exp) * 1000 < Date.now()) return null;
  if (!sameText(hmac(await sessionKey(), `${user}.${exp}`), sig)) return null;
  return user;
}

// ログインの途中の値（state と PKCE の verifier）を、署名付きの短命のクッキーに入れる
export async function signLogin(state, verifier) {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const body = `${state}.${verifier}.${exp}`;
  return `${body}.${hmac(await sessionKey(), `login.${body}`)}`;
}

export async function verifyLogin(value) {
  const parts = String(value ?? '').split('.');
  if (parts.length !== 4) return null;
  const [state, verifier, exp, sig] = parts;
  if (Number(exp) * 1000 < Date.now()) return null;
  if (!sameText(hmac(await sessionKey(), `login.${state}.${verifier}.${exp}`), sig)) return null;
  return { state, verifier };
}

// 利用者ごとの状態（MicroVM の ID と段階）。SSM の標準のパラメータに置く。秘密は入れない
export function stateParameter(user) {
  return `/gekko16/users/${user}/microvm`;
}

export async function readState(user) {
  try {
    const r = await ssm.send(new GetParameterCommand({ Name: stateParameter(user) }));
    return JSON.parse(r.Parameter.Value);
  } catch (e) {
    if (e.name === 'ParameterNotFound') return null;
    throw e;
  }
}

export async function writeState(user, value) {
  await ssm.send(new PutParameterCommand({
    Name: stateParameter(user), Type: 'String', Overwrite: true,
    Value: JSON.stringify({ ...value, updatedAt: new Date().toISOString() }),
  }));
}

// KVS の書き込み。ETag はストア全体で 1 つなので、合わなければ読み直して書き直す
let etag;
export async function updateKvs({ puts = [], deletes = [] }) {
  const { kvsArn } = await config();
  for (let attempt = 1; ; attempt++) {
    if (!etag) etag = (await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }))).ETag;
    try {
      const r = await kvs.send(new UpdateKeysCommand({
        KvsARN: kvsArn, IfMatch: etag,
        Puts: puts.length ? puts : undefined,
        Deletes: deletes.length ? deletes.map((Key) => ({ Key })) : undefined,
      }));
      etag = r.ETag;
      return;
    } catch (e) {
      etag = undefined;
      // 消す行がないときも失敗になる。そのときは消すものがないとみなす
      if (e.name === 'ResourceNotFoundException' && puts.length === 0) return;
      if (attempt >= 5 || !/Conflict|PreconditionFailed|ValidationException/.test(e.name)) throw e;
    }
  }
}

export function routeKeys(user) {
  return { target: `u:${user}:target`, token: `u:${user}:token` };
}

export function log(fields) {
  // 秘密を渡さないこと。値の長さだけを記録する
  console.log(JSON.stringify(fields));
}
