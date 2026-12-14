// CloudFront Functions（viewer request）: 紹介ページ（/about/*）の、/ で終わる URL に index.html を足して S3 へ送る。
// S3 の REST の口は、フォルダの index を返さないため。紹介ページは公開なので、セッションは確かめない（KVS も読まない）。
function handler(event) {
  var req = event.request;
  if (req.uri.endsWith('/')) req.uri += 'index.html';
  return req;
}
