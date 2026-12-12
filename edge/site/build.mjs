// 紹介ページなど、S3 から配る静的なページを public/ に書き出す。中身を直したら実行し、書き出した結果もコミットする。
//   node edge/site/build.mjs
// 画像や動画は public/about/assets/ に置く（CloudFront が S3 に送るのは /about/* だけ。ページの CSP は、同じサイトの画像と動画を許す）。
import fs from 'node:fs';
import path from 'node:path';
import { layout } from '../app/ui.mjs';
import { about, FIGURES } from './about.mjs';

const out = path.join(import.meta.dirname, 'public');
const a = about();
fs.mkdirSync(path.join(out, 'about'), { recursive: true });
fs.writeFileSync(path.join(out, 'about', 'index.html'), layout('gekko_16 の紹介', a.main, { nav: a.nav, script: a.script }));
// 図は docs/figures が原本。写しを assets/ に置く（図を直したら、ここを実行し直す）
const assets = path.join(out, 'about', 'assets');
fs.mkdirSync(assets, { recursive: true });
for (const f of FIGURES) fs.copyFileSync(path.join(import.meta.dirname, '..', '..', 'docs', 'figures', f), path.join(assets, f));
console.log('wrote', path.join(out, 'about', 'index.html'));
