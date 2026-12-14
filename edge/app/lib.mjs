// 画面の Lambda（web.mjs）とワーカー（worker.mjs）が共有する部品。
// 設定は SSM の /gekko16/edge/config（CDK が書く）、署名の鍵は /gekko16/edge/session-key（setup-key.mjs が書く）。
// 利用者と MicroVM の記録は DynamoDB に置く（実験 13）。
import crypto from 'node:crypto';
import '@aws-sdk/signature-v4a';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, GetKeyCommand, UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';

export const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SESSION_COOKIE = 'gekko16s';
export const SESSION_SECONDS = 8 * 3600;

export const ssm = new SSMClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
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

// セッション: クッキーには推測できない乱数（セッション ID）だけを入れる。有効かどうかは KVS の行で決まる。
//   s:<SHA-256(ID) の 16 進> → 「利用者名.期限（UNIX 秒）」  … Edge の関数（viewer-request.js）も引く
//   u:<利用者>:session         → その利用者の今のセッションのハッシュ（1 人 1 つ）
//   u:<利用者>:prev            → 前のセッションのハッシュ。新しいログインで、前のセッションの行を印
//                                「!replaced.利用者名.時刻」に書き換える（中には入れないが、知らせの画面で理由を出せる）。
//                                印は、その利用者の次のログインで消す。行は 1 人あたり、今と前の 2 つまで
// KVS にはハッシュだけを置くので、KVS を読めてもクッキーは作れない。
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const SESSION_CACHE_MS = 30 * 1000;
const sessionCache = new Map();

function sessionHash(id) {
  return crypto.createHash('sha256').update(id).digest('hex');
}

async function getKvs(key) {
  const { kvsArn } = await config();
  try {
    return (await kvs.send(new GetKeyCommand({ KvsARN: kvsArn, Key: key }))).Value;
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') return null;
    throw e;
  }
}

// 新しいセッションを作り、その利用者の前のセッションを「別の場所でログインした」印に変える。戻り値はクッキーに入れる ID
export async function createSession(user) {
  const id = crypto.randomBytes(32).toString('base64url');
  const hash = sessionHash(id);
  const now = Math.floor(Date.now() / 1000);
  const index = `u:${user}:session`;
  const prevIndex = `u:${user}:prev`;
  const [old, prev] = await Promise.all([getKvs(index), getKvs(prevIndex)]);
  const puts = [{ Key: `s:${hash}`, Value: `${user}.${now + SESSION_SECONDS}` }, { Key: index, Value: hash }];
  // 前のセッションがまだ有効なら、印に書き換える（ログアウト済みで行がなければ、印は作らない）
  const oldValue = old ? await getKvs(`s:${old}`) : null;
  if (old && oldValue && !oldValue.startsWith('!')) {
    puts.push({ Key: `s:${old}`, Value: `!replaced.${user}.${now}` }, { Key: prevIndex, Value: old });
  }
  const deletes = prev && prev !== old ? [`s:${prev}`] : [];
  try {
    await updateKvs({ puts, deletes });
  } catch (e) {
    // 前の印の行がもうない（消す行がないと失敗になる）ときは、書くだけにする
    if (e.name !== 'ResourceNotFoundException' || deletes.length === 0) throw e;
    await updateKvs({ puts });
  }
  return id;
}

// クッキーはあるのに有効でないときの理由。画面の Lambda が、元のストアを読んで自分で決める（URL の値は信じない）
//   replaced … 同じ利用者が別の場所でログインした。expired … 期限（8 時間）が切れた。ended … それ以外
export async function sessionEnd(value) {
  const id = String(value ?? '');
  if (!SESSION_ID.test(id)) return { reason: 'ended' };
  const v = await getKvs(`s:${sessionHash(id)}`);
  const parts = String(v ?? '').split('.');
  if (parts[0] === '!replaced' && NAME.test(parts[1] ?? '')) return { reason: 'replaced', user: parts[1], at: Number(parts[2]) * 1000 };
  if (parts.length === 2 && NAME.test(parts[0]) && Number(parts[1]) * 1000 <= Date.now()) return { reason: 'expired', user: parts[0] };
  return { reason: 'ended' };
}

// クッキーの ID から、利用者名とセッションを作った時刻（ミリ秒）を得る。KVS の元のストアを読むので、書いた直後から正しい。
// 結果は 30 秒だけ覚える
// fresh … キャッシュを使わず、元のストアを読む（終わりを知らせる画面で、古い結果に戻されないように）
export async function readSession(value, { fresh = false } = {}) {
  const id = String(value ?? '');
  if (!SESSION_ID.test(id)) return null;
  const hash = sessionHash(id);
  const hit = sessionCache.get(hash);
  if (!fresh && hit && hit.until > Date.now()) return hit.session;
  const v = await getKvs(`s:${hash}`);
  const [user, exp] = String(v ?? '').split('.');
  const ok = NAME.test(user ?? '') && /^[0-9]{1,12}$/.test(exp ?? '') && Number(exp) * 1000 > Date.now();
  if (!ok) {
    sessionCache.delete(hash);
    return null;
  }
  const session = { user, createdAt: (Number(exp) - SESSION_SECONDS) * 1000 };
  sessionCache.set(hash, { session, until: Date.now() + SESSION_CACHE_MS });
  return session;
}

export async function verifySession(value) {
  return (await readSession(value))?.user ?? null;
}

// ログアウト: そのセッションの行と、利用者の索引を消す
export async function deleteSession(value, user) {
  const id = String(value ?? '');
  if (!SESSION_ID.test(id)) return;
  const hash = sessionHash(id);
  sessionCache.delete(hash);
  const index = `u:${user}:session`;
  const deletes = [`s:${hash}`];
  if ((await getKvs(index)) === hash) deletes.push(index);
  await updateKvs({ deletes });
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

// ---- 利用者の表（DynamoDB の gekko16-users）。秘密は入れない
//   member        … Cognito のグループ workspace の一員か。ログインのたびに、ID トークンの cognito:groups から書く
//   sub           … Cognito がアカウントごとに振る ID。EFS のパスとボールトの鍵に使う。名前を使い回しても、前の人のデータに届かない
//   setup         … 初期化の状態（none / running / ready / error）。ready のときだけ、MicroVM を起動できる
//   accessPointId … 初期化でワーカーが作った、本人の EFS のアクセスポイント
//   vm            … MicroVM の ID と段階（起動待ちの画面が読む）
export async function getUser(user) {
  const { usersTable } = await config();
  return (await ddb.send(new GetCommand({ TableName: usersTable, Key: { user }, ConsistentRead: true }))).Item ?? null;
}

export const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ログインのたびに書く。表の sub が今のアカウントと違えば（同じ名前で登録し直した）、初期化からやり直させる
export async function recordLogin(user, member, sub) {
  if (!SUB.test(sub ?? '')) throw new Error('sub の形が正しくない');
  const { usersTable } = await config();
  const values = { ':m': member, ':t': new Date().toISOString(), ':s': sub };
  try {
    await ddb.send(new UpdateCommand({
      TableName: usersTable, Key: { user },
      UpdateExpression: 'SET #m = :m, lastLoginAt = :t, #s = :s, setup = if_not_exists(setup, :none)',
      ConditionExpression: 'attribute_not_exists(#s) OR #s = :s',
      ExpressionAttributeNames: { '#m': 'member', '#s': 'sub' },
      ExpressionAttributeValues: { ...values, ':none': 'none' },
    }));
  } catch (e) {
    if (e.name !== 'ConditionalCheckFailedException') throw e;
    await ddb.send(new UpdateCommand({
      TableName: usersTable, Key: { user },
      UpdateExpression: 'SET #m = :m, lastLoginAt = :t, #s = :s, setup = :none REMOVE accessPointId, vm',
      ExpressionAttributeNames: { '#m': 'member', '#s': 'sub' },
      ExpressionAttributeValues: { ...values, ':none': 'none' },
    }));
    log({ event: 'login-new-account', user });
  }
}

// 初期化の状態を書く。fields は setup と、あれば accessPointId と why
export async function writeSetup(user, fields) {
  const { usersTable } = await config();
  const names = {};
  const values = { ':t': new Date().toISOString() };
  const sets = ['setupAt = :t'];
  for (const [k, v] of Object.entries(fields)) {
    names[`#${k}`] = k;
    values[`:${k}`] = v;
    sets.push(`#${k} = :${k}`);
  }
  await ddb.send(new UpdateCommand({
    TableName: usersTable, Key: { user },
    UpdateExpression: `SET ${sets.join(', ')}`, ExpressionAttributeNames: names, ExpressionAttributeValues: values,
  }));
}

// 初期化中のまま、この時間を過ぎたら、止まったものとみなす（ワーカーが時間切れで落ちたときなど）。
// 画面は押し直しのボタンを出し、claimSetup はやり直しを受ける
export const SETUP_STALE_MS = 5 * 60 * 1000;

// 画面に出す初期化の状態。running が期限を過ぎていれば stale
export function setupStateOf(item) {
  const setup = item?.setup ?? 'none';
  if (setup === 'running' && Date.now() - Date.parse(item.setupAt ?? 0) > SETUP_STALE_MS) return 'stale';
  return setup;
}

// 初期化を始めてよいときだけ、setup を running にし、この初期化のトークンを書く（二重に始めない）。
// ワーカーは、表のトークンと同じ依頼だけを処理する。止まった古い依頼が後から渡し直されても、アクセスポイントを二重に作らない
export async function claimSetup(user, token) {
  const { usersTable } = await config();
  const now = Date.now();
  try {
    await ddb.send(new UpdateCommand({
      TableName: usersTable, Key: { user },
      UpdateExpression: 'SET setup = :r, setupAt = :t, setupToken = :k',
      ConditionExpression: '#m = :yes AND (setup = :none OR setup = :err OR (setup = :r AND setupAt < :stale))',
      ExpressionAttributeNames: { '#m': 'member' },
      ExpressionAttributeValues: {
        ':r': 'running', ':t': new Date(now).toISOString(), ':k': token, ':yes': true, ':none': 'none', ':err': 'error',
        ':stale': new Date(now - SETUP_STALE_MS).toISOString(),
      },
    }));
    return true;
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}

// MicroVM の状態（ID と段階）
export async function readState(user) {
  return (await getUser(user))?.vm ?? null;
}

export async function writeState(user, value) {
  const { usersTable } = await config();
  await ddb.send(new UpdateCommand({
    TableName: usersTable, Key: { user },
    UpdateExpression: 'SET vm = :v',
    ExpressionAttributeValues: { ':v': { ...value, updatedAt: new Date().toISOString() } },
  }));
}

// ---- MicroVM の表（DynamoDB の gekko16-microvms）。書くのはワーカーだけ、読むのは仲介だけ。
//   キーは MicroVM の ID の先頭 40 文字。実行ロールのセッション名（Lambda-microvmsExecutor-<先頭 40 文字>）に入る部分
export const MICROVM_KEY_LENGTH = 40;
// MicroVM は最長 8 時間動き、一時停止のまま 8 時間保たれる。余裕を 1 時間足す
const MICROVM_RECORD_SECONDS = 17 * 3600;

export async function recordMicrovm(microvmId, user, sub, accessPointId) {
  const { microvmsTable } = await config();
  await ddb.send(new PutCommand({
    TableName: microvmsTable,
    Item: {
      key: microvmId.slice(0, MICROVM_KEY_LENGTH), microvmId, user, sub, accessPointId,
      recordedAt: new Date().toISOString(), expiresAt: Math.floor(Date.now() / 1000) + MICROVM_RECORD_SECONDS,
    },
  }));
}

export async function findMicrovm(key) {
  const { microvmsTable } = await config();
  const item = (await ddb.send(new GetCommand({ TableName: microvmsTable, Key: { key }, ConsistentRead: true }))).Item;
  // TTL の削除は遅れることがあるので、期限は自分でも確かめる
  return item && item.expiresAt * 1000 > Date.now() ? item : null;
}

// ---- 自前の Lambda（仲介、MCP の中継）を呼んだ作業環境の利用者を決める（実験 13）。
// 関数 URL（IAM 認証）が署名を確かめ、呼び出し元の ARN を requestContext に入れて渡す。要求の本文やヘッダーは見ない。
// 実行ロールは全員で共有する。セッション名は AWS（lambda.amazonaws.com）が Lambda-microvmsExecutor-<MicroVM の ID の先頭 40 文字>
// と付け、MicroVM の中からは変えられない。その 40 文字で MicroVM の表（ワーカーだけが書く）を引く。
const CALLER = new RegExp(
  `^arn:aws:sts::(\\d{12}):assumed-role/gekko16-exec/Lambda-microvmsExecutor-([A-Za-z0-9-]{1,${MICROVM_KEY_LENGTH}})$`,
);

// 呼び出し元の ARN の形だけを記録に残すために、アカウントと MicroVM の ID を伏せる
export function arnShape(arn) {
  return String(arn).slice(0, 200).replace(/\d{12}/g, '<account>').replace(/microvmsExecutor-[A-Za-z0-9-]+/, 'microvmsExecutor-<id>');
}

// 起動の直後は、ワーカーが記録を書く前にランチャーが呼ぶことがある。1 秒おきに 5 回まで読み直す。
// 返すのは { record, key, retries }。拒否するときは { denied: 'caller' | 'no-record', ... }
export async function callerOf(event) {
  const arn = String(event.requestContext?.authorizer?.iam?.userArn ?? '');
  const m = CALLER.exec(arn);
  if (!m || m[1] !== process.env.ACCOUNT_ID) return { denied: 'caller', caller: arnShape(arn) };
  const key = m[2];
  for (let retries = 0; ; retries++) {
    const record = await findMicrovm(key);
    if (record && NAME.test(record.user ?? '') && SUB.test(record.sub ?? '')) return { record, key, retries };
    if (retries >= 5) return { denied: 'no-record', key, retries };
    await new Promise((res) => setTimeout(res, 1000));
  }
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
