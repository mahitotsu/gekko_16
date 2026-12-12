// CloudFront Functions（viewer request）: S3 から配るページ（/about/*）を、ログインした人だけに見せる。
//   クッキーがない・不正・期限切れ → /_gekko16/login?next=about へ 302
//   正しい → / で終わる URL に index.html を足して S3 へ（S3 の REST の口は、フォルダの index を返さないため）
// クッキーの確かめ方は viewer-request.js と同じ（CloudFront Functions は、ほかのファイルを読み込めないので、同じ処理を写している）。
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

async function sessionUser(req) {
  const c = req.cookies.gekko16s;
  if (!c) return null;
  const parts = c.value.split('.');
  if (parts.length !== 3) return null;
  const user = parts[0], exp = parts[1], sig = parts[2];
  if (!NAME.test(user) || !/^[0-9]{1,12}$/.test(exp)) return null;
  if (Number(exp) * 1000 < Date.now()) return null;
  let key;
  try {
    key = await kvs.get('hmac');
  } catch (e) {
    return null;
  }
  const want = crypto.createHmac('sha256', key).update(user + '.' + exp).digest('hex');
  return want === sig ? user : null;
}

async function handler(event) {
  const req = event.request;
  if (!(await sessionUser(req))) {
    return { statusCode: 302, statusDescription: 'Found', headers: { location: { value: '/_gekko16/login?next=about' }, 'cache-control': { value: 'no-store' } } };
  }
  // S3 にはクッキーを渡さない（キャッシュのキーにも入れない）
  req.cookies = {};
  if (req.uri.endsWith('/')) req.uri += 'index.html';
  return req;
}
