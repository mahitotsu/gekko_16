// ログインの途中のクッキー（state と PKCE の verifier）に署名する鍵を作り、SSM（SecureString）に書く。
// 鍵の値は表示しない。読むのは画面の Lambda だけ。鍵を変えると、ログインの途中の人だけがやり直しになる。
// セッションのクッキーはセッション ID 方式で、この鍵を使わない（edge/app/lib.mjs の createSession）。
//   node edge/setup-key.mjs
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('./app/package.json', import.meta.url));
const { SSMClient, PutParameterCommand } = await import(require.resolve('@aws-sdk/client-ssm'));

const key = crypto.randomBytes(32).toString('hex');
await new SSMClient({ region: 'ap-northeast-1' }).send(new PutParameterCommand({
  Name: '/gekko16/edge/session-key', Type: 'SecureString', Overwrite: true, Value: key,
  Description: 'gekko16 のログインの途中のクッキーに署名する鍵（edge/setup-key.mjs が書く）',
}));
console.log(JSON.stringify({ ssm: '/gekko16/edge/session-key', keyLength: key.length }));
