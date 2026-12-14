// トークンの仲介（実験 10）。作業環境のラッパー（box-claude）とスクリプトが、実行ロールの SigV4 で呼ぶ。
// 関数 URL（IAM 認証）が署名を確かめ、呼び出し元の ARN を requestContext に入れて渡す。要求の本文やクエリは見ない。
// 実行ロールは全員で共有する（実験 13）。利用者は、ARN のセッション名にある MicroVM の ID で決める（lib.mjs の callerOf）。
// 記録がなければ渡さない。
// 返すのは、連携済みならトークン、未連携なら linked: false と連携の画面の URL だけ。トークンはログに出さない。
// パス /efs では、EFS のマウント用の資格情報を返す（credential_process の形。実験 12）。マウント用のロールを、
// タグ ap（本人のアクセスポイントの ID）と SourceIdentity（利用者名）を付けて引き受ける。ロールは、タグと同じアクセスポイントしか許さない。
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { config, callerOf, log } from './lib.mjs';
import { githubConfig, tokenOf } from './github.mjs';

const sts = new STSClient({});
const ACCESS_POINT = /^fsap-[0-9a-f]{8,40}$/;

async function efsCredentials(user, ap) {
  if (!ACCESS_POINT.test(ap ?? '')) throw new Error('アクセスポイントの ID の形が正しくない');
  const r = await sts.send(new AssumeRoleCommand({
    RoleArn: process.env.EFS_MOUNT_ROLE_ARN, RoleSessionName: `efs-${user}`, SourceIdentity: user,
    DurationSeconds: 900, Tags: [{ Key: 'ap', Value: ap }],
  }));
  const c = r.Credentials;
  log({ event: 'efs-credentials', user, accessPoint: ap, expiration: c.Expiration });
  return json(200, {
    Version: 1, AccessKeyId: c.AccessKeyId, SecretAccessKey: c.SecretAccessKey, SessionToken: c.SessionToken,
    Expiration: new Date(c.Expiration).toISOString(),
  });
}

function json(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) };
}

export async function handler(event) {
  const who = await callerOf(event);
  if (who.denied) {
    log({ event: 'broker-denied', why: who.denied, caller: who.caller, microvm: who.key, retries: who.retries });
    return json(403, { error: 'この呼び出し元には、トークンを渡さない' });
  }
  const { record, key, retries } = who;
  const { user } = record;
  const c = await config();
  if (event.rawPath === '/efs') {
    try {
      log({ event: 'broker-caller', user, sub: record.sub, microvm: key, retries, path: 'efs' });
      return await efsCredentials(user, record.accessPointId);
    } catch (e) {
      log({ event: 'efs-credentials-error', user, name: e.name, message: String(e.message).slice(0, 300) });
      return json(502, { error: 'マウント用の資格情報を作れなかった' });
    }
  }
  if (!(await githubConfig())) return json(200, { linked: false });
  const connectUrl = `https://${c.domain}/_gekko16/settings`;
  try {
    const token = await tokenOf(record.sub);
    log({ event: 'broker', user, sub: record.sub, microvm: key, retries, linked: Boolean(token) });
    return json(200, token ? { linked: true, token } : { linked: false, connectUrl });
  } catch (e) {
    log({ event: 'broker-error', user, name: e.name, message: String(e.message).slice(0, 300) });
    return json(502, { error: 'トークンを取り出せなかった' });
  }
}
