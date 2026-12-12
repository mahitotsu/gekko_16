// トークンの仲介（実験 10）。作業環境のラッパー（box-claude）が、実行ロールの SigV4 で呼ぶ。
// 関数 URL（IAM 認証）が署名を確かめ、呼び出し元の ARN を requestContext に入れて渡す。
// 利用者は、その ARN（assumed-role/gekko16-exec-<利用者>/...）だけで決める。要求の本文やクエリは見ない。
// 返すのは、連携済みならトークン、未連携なら linked: false と連携の画面の URL だけ。トークンはログに出さない。
import { config, log } from './lib.mjs';
import { githubConfig, tokenOf } from './github.mjs';

const CALLER = /^arn:aws:sts::(\d{12}):assumed-role\/gekko16-exec-([a-z0-9][a-z0-9-]{0,31})\/[^/]+$/;

function json(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) };
}

export async function handler(event) {
  const arn = String(event.requestContext?.authorizer?.iam?.userArn ?? '');
  const m = CALLER.exec(arn);
  const c = await config();
  if (!m || m[1] !== process.env.ACCOUNT_ID || !c.users.includes(m[2])) {
    log({ event: 'broker-denied', caller: arn.slice(0, 200) });
    return json(403, { error: 'この呼び出し元には、トークンを渡さない' });
  }
  const user = m[2];
  if (!(await githubConfig())) return json(200, { linked: false });
  const connectUrl = `https://${c.domain}/_gekko16/settings`;
  try {
    const token = await tokenOf(user);
    log({ event: 'broker', user, linked: Boolean(token) });
    return json(200, token ? { linked: true, token } : { linked: false, connectUrl });
  } catch (e) {
    log({ event: 'broker-error', user, name: e.name, message: String(e.message).slice(0, 300) });
    return json(502, { error: 'トークンを取り出せなかった' });
  }
}
