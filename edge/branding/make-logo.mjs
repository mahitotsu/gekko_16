// Cognito のログインの画面に載せるロゴ（logo.png）の元になる HTML を書き出す。
// ヤモリの絵は画面と同じ ui.mjs から取る。PNG にする手順は edge/README.md の「ログインの画面のロゴ」にある。
import fs from 'node:fs';
import path from 'node:path';
import { gecko } from '../app/ui.mjs';

const out = process.argv[2] ?? path.join(import.meta.dirname, 'logo.html');
fs.writeFileSync(out, `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}
div{width:350px;height:178px;display:flex;align-items:center;justify-content:center;gap:14px;
font:700 34px system-ui,sans-serif;letter-spacing:.02em;color:#2F3A2E}
</style></head><body><div>${gecko('normal', 96)}<span>gekko_16</span></div></body></html>`);
console.log(out);
