// CloudFront Functions（viewer request）: 署名付きのセッションのクッキーで利用者を決め、本人の MicroVM へ中継する。
// この関数は /code/*（VS Code）にだけ付く。/ と /about/ と /_gekko16/* は画面の Lambda に行く。
//   クッキーがない・不正・期限切れ → /_gekko16/login?next=code へ 302（MicroVM には届かない）
//   正しいが、本人の行き先が KVS にない → /_gekko16/start へ 302（起動待ちの画面）
//   正しく、行き先がある → 行き先を本人の MicroVM のエンドポイントに差し替え、入口のトークンを付ける
//   （行き先の MicroVM が終わっていて 5xx になったときは、CloudFront のカスタムエラー応答が起動待ちの画面へ送る）
// クッキーは「利用者名.期限（UNIX 秒）.署名」。署名は HMAC-SHA256、鍵は KVS の hmac（edge/setup-key.mjs が書く）。
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

function redirect(location) {
  return { statusCode: 302, statusDescription: 'Found', headers: { location: { value: location }, 'cache-control': { value: 'no-store' } } };
}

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
  const user = await sessionUser(req);
  if (!user) return redirect('/_gekko16/login?next=code');

  let target, token;
  try {
    target = await kvs.get('u:' + user + ':target');
    token = await kvs.get('u:' + user + ':token');
  } catch (e) {
    return redirect('/_gekko16/start');
  }

  const viewerHost = req.headers.host.value;
  // 利用者が送ってきた同じ名前のヘッダーは捨てる（入口のトークンと転送元は、関数だけが付ける）
  // （CloudFront Functions は for...of を受け付けないので、添字で回す）
  const names = Object.keys(req.headers);
  for (let i = 0; i < names.length; i++) {
    if (names[i].indexOf('x-aws-') === 0 || names[i] === 'x-forwarded-host') delete req.headers[names[i]];
  }
  delete req.cookies.gekko16s;
  // VS Code は英語の表示に固定する（表示言語は、このクッキーか Accept-Language の先頭で決まる）
  delete req.cookies['vscode.nls.locale'];
  req.headers['accept-language'] = { value: 'en' };
  cf.updateRequestOrigin({
    domainName: target,
    customHeaders: { 'x-aws-proxy-auth': token, 'x-aws-proxy-port': '8000', 'x-forwarded-host': viewerHost },
  });
  return req;
}
