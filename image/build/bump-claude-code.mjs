// Claude Code の VS Code 拡張（linux-arm64）の版を上げる。管理者が手元で実行し、そのあとデプロイしてイメージを作り直す。
//   node image/build/bump-claude-code.mjs            … Marketplace の最新の版にする
//   node image/build/bump-claude-code.mjs 2.1.345    … 版を指定する
// Marketplace から VSIX（gzip で包まれたまま）を取り、SHA-256 を計算して、image/versions.env の 4 行を書き換える。
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const ENV = path.join(import.meta.dirname, '..', 'versions.env');
const PLATFORM = 'linux-arm64';
const GALLERY = 'https://marketplace.visualstudio.com/_apis/public/gallery';

async function latestVersion() {
  const r = await fetch(`${GALLERY}/extensionquery`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json;api-version=7.2-preview.1' },
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: 'anthropic.claude-code' }] }], flags: 16 }),
  });
  if (!r.ok) throw new Error(`Marketplace の問い合わせに失敗した: ${r.status}`);
  const versions = (await r.json()).results[0].extensions[0].versions;
  const found = versions.find((v) => v.targetPlatform === PLATFORM && !v.properties?.some((p) => p.key === 'Microsoft.VisualStudio.Code.PreRelease' && p.value === 'true'));
  if (!found) throw new Error(`${PLATFORM} の版が見つからない`);
  return found.version;
}

const version = process.argv[2] ?? (await latestVersion());
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版の形が違う: ${version}`);
const url = `${GALLERY}/publishers/anthropic/vsextensions/claude-code/${version}/vspackage?targetPlatform=${PLATFORM}`;
// fetch は gzip を自動で展開してしまう。Dockerfile の curl と同じく、包まれたままのバイト列で SHA-256 を取る
function download(u, hops = 5) {
  return new Promise((resolve, reject) => {
    https.get(u, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, u).toString(), hops - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`VSIX を取れない: ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}
const body = await download(url);
const sha = crypto.createHash('sha256').update(body).digest('hex');

const before = fs.readFileSync(ENV, 'utf8');
const after = before
  .replace(/^# Claude Code の VS Code 拡張、[^、]+、/m, `# Claude Code の VS Code 拡張、${version}、`)
  .replace(/^CLAUDE_CODE_VERSION=.*$/m, `CLAUDE_CODE_VERSION=${version}`)
  .replace(/^CLAUDE_CODE_VSIX_URL=.*$/m, `CLAUDE_CODE_VSIX_URL=${url}`)
  .replace(/^CLAUDE_CODE_VSIX_SHA256=.*$/m, `CLAUDE_CODE_VSIX_SHA256=${sha}`);
const old = before.match(/^CLAUDE_CODE_VERSION=(.*)$/m)?.[1];
if (after === before) {
  console.log(`変更なし: すでに ${version}`);
} else {
  fs.writeFileSync(ENV, after);
  console.log(`${old} → ${version}（VSIX ${body.length} バイト、SHA-256 ${sha}）。デプロイしてイメージを作り直す`);
}
