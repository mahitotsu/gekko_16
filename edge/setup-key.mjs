// セッションのクッキーに署名する鍵を作り、SSM（SecureString）と CloudFront の KVS の両方に書く。
// 鍵の値は表示しない。鍵を変えると、全員のセッションが切れて、ログインし直しになる。
//   node edge/setup-key.mjs <KeyValueStoreArn>
// KVS の書き込みは SigV4A の署名が要るので、@aws-sdk/signature-v4a を使う（edge/app の依存を使い回す）。
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('./app/package.json', import.meta.url));
await import(require.resolve('@aws-sdk/signature-v4a'));
const { SSMClient, PutParameterCommand } = await import(require.resolve('@aws-sdk/client-ssm'));
const { CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, PutKeyCommand } =
  await import(require.resolve('@aws-sdk/client-cloudfront-keyvaluestore'));

const [kvsArn] = process.argv.slice(2);
if (!kvsArn?.startsWith('arn:aws:cloudfront::')) {
  console.error('使い方: node edge/setup-key.mjs <KeyValueStoreArn>');
  process.exit(2);
}

const key = crypto.randomBytes(32).toString('hex');
await new SSMClient({ region: 'ap-northeast-1' }).send(new PutParameterCommand({
  Name: '/gekko16/edge/session-key', Type: 'SecureString', Overwrite: true, Value: key,
  Description: 'gekko16 のセッションのクッキーに署名する鍵（edge/setup-key.mjs が書く）',
}));
const kv = new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
const d = await kv.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
const r = await kv.send(new PutKeyCommand({ KvsARN: kvsArn, IfMatch: d.ETag, Key: 'hmac', Value: key }));
console.log(JSON.stringify({ ssm: '/gekko16/edge/session-key', kvsItemCount: r.ItemCount, keyLength: key.length }));
