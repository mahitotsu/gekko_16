// CloudFront Functions（viewer request）: S3 から配るページ（/about/*）を、ログインした人だけに見せる。
//   セッションのクッキーがない → /_gekko16/login?next=about へ 302
//   クッキーはあるが、KVS に有効な行がない → /_gekko16/ended?next=about へ 302（理由を知らせる画面）
//   正しい → / で終わる URL に index.html を足して S3 へ（S3 の REST の口は、フォルダの index を返さないため）
// クッキーの確かめ方は viewer-request.js と同じ（CloudFront Functions は、ほかのファイルを読み込めないので、同じ処理を写している）。
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

async function sessionUser(req) {
  const c = req.cookies.gekko16s;
  if (!c || !/^[A-Za-z0-9_-]{43}$/.test(c.value)) return null;
  let v;
  try {
    v = await kvs.get('s:' + crypto.createHash('sha256').update(c.value).digest('hex'));
  } catch (e) {
    return null;
  }
  const parts = String(v).split('.');
  if (parts.length !== 2) return null;
  const user = parts[0], exp = parts[1];
  if (!NAME.test(user) || !/^[0-9]{1,12}$/.test(exp)) return null;
  if (Number(exp) * 1000 < Date.now()) return null;
  return user;
}

async function handler(event) {
  const req = event.request;
  if (!(await sessionUser(req))) {
    const to = req.cookies.gekko16s ? '/_gekko16/ended?next=about' : '/_gekko16/login?next=about';
    return { statusCode: 302, statusDescription: 'Found', headers: { location: { value: to }, 'cache-control': { value: 'no-store' } } };
  }
  // S3 にはクッキーを渡さない（キャッシュのキーにも入れない）
  req.cookies = {};
  if (req.uri.endsWith('/')) req.uri += 'index.html';
  return req;
}
