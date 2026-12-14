// 画面の見た目: マスコットのヤモリ（SVG、ステッカー風）、共通の枠と CSS。外部のフォントや画像は読まない（CSP は default-src 'none'）。
// ヤモリは利用者ごとに変わらない静的な絵で、表情（mood）だけを選ぶ。
//   normal … ふつう / alive … まばたきと体のわずかな揺れ（起動待ち）/ sleepy … ねむい / worried … こまった / key … 鍵を持つ
//   relieved … ほっとした（目を細める）

// ステッカー風: 太い濃い輪郭、平らな塗り、白い縁取り（台紙から切り抜いた形）と、わずかな影。
// 同じ輪郭を、影 → 白い縁 → 濃い輪郭 → 塗り の順に重ねて描く。id や filter は使わない（同じページに何匹も置くため）
// 背中側から見た姿。頭はくさび形で、目は頭の左右のふちに張り出す。口は描かない（上からは見えない）。
// 胴と尻尾は 1 本の背骨の曲線から作り、胴を「く」の字に、尻尾を逆向きにくねらせる。前脚は前へ、後ろ脚は後ろへ広げる。
const BODY = '#3E7C6B';
const DARK = '#2A5A4E';
const SPOT = '#E2B04A';
const EYE = '#F2C14E';
const INK = '#17211F';

// 形は読み込みのときに 1 回だけ計算する（利用者や表情で変わらない）
const G = (() => {
  const r1 = (n) => Math.round(n * 10) / 10;
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, k) => [a[0] * k, a[1] * k];
  const unit = (a) => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };
  const left = (d) => unit([-d[1], d[0]]);
  const at = (p, t) => { const u = 1 - t; return [0, 1].map((i) => u * u * u * p[0][i] + 3 * u * u * t * p[1][i] + 3 * u * t * t * p[2][i] + t * t * t * p[3][i]); };
  const dir = (p, t) => { const u = 1 - t; return [0, 1].map((i) => 3 * u * u * (p[1][i] - p[0][i]) + 6 * u * t * (p[2][i] - p[1][i]) + 3 * t * t * (p[3][i] - p[2][i])); };
  const pt = (q) => `${r1(q[0])} ${r1(q[1])}`;
  const b = 0.6; // くねりの強さ
  const B = [[100, 82], [100 + 8 * b, 104], [100 + 26 * b, 130], [100 + 6 * b, 156]]; // 首から腰
  const T = [B[3], add(B[3], mul(unit(dir(B, 1)), 34)), [78, 238], [26, 238]]; // 尻尾: 長く、細く、大きな弧
  const width = (t) => (t < 0.15 ? 12 + 5 * t / 0.15 : t < 0.55 ? 17 + 2 * (t - 0.15) / 0.4 : 19 - 4 * (t - 0.55) / 0.45);
  const rib = [];
  for (let i = 0; i <= 40; i++) rib.push([at(B, i / 40), dir(B, i / 40), width(i / 40)]);
  for (let i = 1; i <= 50; i++) rib.push([at(T, i / 50), dir(T, i / 50), Math.max(1.6, 14 * (1 - i / 50) ** 1.1)]);
  const L = rib.map(([p, d, w]) => add(p, mul(left(d), w)));
  const R = rib.map(([p, d, w]) => add(p, mul(left(d), -w))).reverse();
  const body = `M${L.map(pt).join('L')}L${R.map(pt).join('L')}Z`;
  const up = mul(unit(dir(B, 0)), -1);
  const head = `translate(${pt(B[0])}) rotate(${r1(Math.atan2(up[0], -up[1]) * 180 / Math.PI - 6 * b)})`;
  const legs = [], toes = [];
  for (const [t, side, fore] of [[0.2, 1, true], [0.2, -1, true], [0.9, 1, false], [0.9, -1, false]]) {
    const p = at(B, t), back = unit(dir(B, t)), n = mul(left(back), side);
    // 前脚: ひじを少し後ろへ、手は前へ。後ろ脚: ひざを前へ、足先は後ろへ（本物のヤモリの折れ方）
    const s = add(p, mul(n, 10));
    const e = fore ? add(add(s, mul(n, 24)), mul(back, 6)) : add(add(s, mul(n, 22)), mul(back, -16));
    const f = fore ? add(add(e, mul(n, 6)), mul(back, -20)) : add(add(e, mul(n, 8)), mul(back, 26));
    legs.push(`M${pt(s)}L${pt(e)}L${pt(f)}`);
    const v = unit(add(n, mul(back, fore ? -1.2 : 1.4)));
    const a0 = Math.atan2(v[1], v[0]);
    for (const da of [-64, -32, 0, 32, 64]) { const a = a0 + da * Math.PI / 180; toes.push([f, add(f, [13 * Math.cos(a), 13 * Math.sin(a)])]); }
  }
  const spine = `M${Array.from({ length: 21 }, (_, i) => pt(at(B, 0.08 + 0.9 * i / 20))).join('L')}`;
  const spots = [[0.3, 7, 3.5], [0.48, -8, 3.5], [0.66, 7, 3], [0.84, -6, 2.8]].map(([t, o, r]) => [add(at(B, t), mul(left(dir(B, t)), o)), r]);
  const bands = [0.16, 0.32, 0.48, 0.64].map((t) => { const w = 14 * (1 - t) ** 1.1 - 1, n = left(dir(T, t)); return `M${pt(add(at(T, t), mul(n, w)))}L${pt(add(at(T, t), mul(n, -w)))}`; });
  return { body, head, legs: legs.join(''), toeLines: toes.map(([a, c]) => `M${pt(a)}L${pt(c)}`).join(''), pads: toes.map(([, c]) => c), spine, spots, bands: bands.join(''), r1 };
})();
const HEAD = 'M-13 6 C-21 2 -23 -12 -22 -26 C-20 -44 -10 -63 0 -65 C10 -63 20 -44 22 -26 C23 -12 21 2 13 6 Z';
const EYES = [[-21, -30], [21, -30]];
const out = (x, d) => x + (x < 0 ? -d : d); // 目の中で、頭の外側へ寄せる

// 輪郭の形を、太さ w（線のぶんの上乗せ）と色で描く
function silhouette(color, w) {
  const pads = G.pads.map((c) => `<circle cx="${G.r1(c[0])}" cy="${G.r1(c[1])}" r="${2.6 + w * 0.22}"/>`).join('');
  const eyes = EYES.map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="${7 + w / 2}" ry="${9 + w / 2}"/>`).join('');
  return `<g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"><path d="${G.legs}" stroke-width="${6.5 + w}"/><path d="${G.toeLines}" stroke-width="${2.2 + w * 0.25}"/></g>`
    + `<g fill="${color}">${pads}</g><g fill="${color}" stroke="${color}" stroke-width="${w}" stroke-linejoin="round"><path d="${G.body}"/><g transform="${G.head}"><path d="${HEAD}"/>${eyes}</g></g>`;
}

const LINE = `fill="none" stroke="${INK}" stroke-width="3.4" stroke-linecap="round"`;
const EYE_FILL = EYES.map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="7" ry="9" fill="${EYE}"/>`).join('');
const LIDS = EYES.map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="7" ry="9" fill="${BODY}"/>`).join('');
const FACES = {
  open: `<g class="g-open">${EYE_FILL}${EYES.map(([x, y]) => `<ellipse cx="${out(x, 2)}" cy="${y}" rx="1.8" ry="6.5" fill="${INK}"/><circle cx="${out(x, 3.5)}" cy="${y - 4}" r="1.3" fill="#fff"/>`).join('')}</g>`,
  blink: `<g class="g-blink">${LIDS}${EYES.map(([x, y]) => `<path d="M${x} ${y - 7} L${x} ${y + 7}" ${LINE}/>`).join('')}</g>`,
  sleepy: LIDS + EYES.map(([x, y]) => `<path d="M${x} ${y - 6} Q${out(x, 3)} ${y} ${x} ${y + 6}" ${LINE}/>`).join(''),
  worried: EYE_FILL + EYES.map(([x, y]) => `<ellipse cx="${out(x, 2)}" cy="${y + 1}" rx="1.8" ry="4" fill="${INK}"/>`).join('')
    + `<path d="M-28 -45 L-15 -41" ${LINE}/><path d="M28 -45 L15 -41" ${LINE}/>`,
  relieved: LIDS + EYES.map(([x, y]) => `<path d="M${out(x, -2)} ${y - 6} Q${out(x, 5)} ${y} ${out(x, -2)} ${y + 6}" ${LINE}/>`).join(''),
};
const ZZZ = `<text x="150" y="40" font-size="18" font-weight="800" fill="${INK}" font-family="system-ui,sans-serif">z</text>`
  + `<text x="164" y="26" font-size="13" font-weight="800" fill="${INK}" font-family="system-ui,sans-serif">z</text>`;
const KEY = `<g fill="none" stroke-linecap="round" stroke-linejoin="round">`
  + [['#fff', 15], [INK, 9], [SPOT, 4.5]].map(([c, w]) => `<g stroke="${c}" stroke-width="${w}"><circle cx="164" cy="44" r="8"/><path d="M169 50 L184 66 M180 62 L176 66 M184 66 L180 70"/></g>`).join('')
  + '</g>';
const FACE_OF = {
  normal: [FACES.open, ''],
  alive: [FACES.open + FACES.blink, ''],
  sleepy: [FACES.sleepy, ZZZ],
  worried: [FACES.worried, ''],
  key: [FACES.open, KEY],
  relieved: [FACES.relieved, ''],
};

// ヤモリの SVG。幅 size px、高さはその 1.3 倍。alive は、まばたきと体のわずかな揺れ（起動待ち）
export function gecko(mood = 'normal', size = 120, cls = '') {
  const [face, extra] = FACE_OF[mood] ?? FACE_OF.normal;
  const pads = G.pads.map((c) => `<circle cx="${G.r1(c[0])}" cy="${G.r1(c[1])}" r="2.6"/>`).join('');
  return `<svg class="gecko ${mood === 'alive' ? 'alive ' : ''}${cls}" viewBox="0 0 200 260" width="${size}" height="${Math.round(size * 1.3)}" aria-hidden="true"><g class="g-all">`
    + `<g transform="translate(2 4)" opacity=".18">${silhouette(INK, 20)}</g>`
    + silhouette('#fff', 16)
    + silhouette(INK, 8)
    + `<g fill="none" stroke="${BODY}" stroke-linecap="round" stroke-linejoin="round"><path d="${G.legs}" stroke-width="6.5"/><path d="${G.toeLines}" stroke-width="2.2"/></g>`
    + `<g fill="${BODY}">${pads}<path d="${G.body}"/><g transform="${G.head}"><path d="${HEAD}"/></g></g>`
    + `<path d="${G.bands}" stroke="${DARK}" stroke-width="4" stroke-linecap="round"/>`
    + `<path d="${G.spine}" fill="none" stroke="${DARK}" stroke-width="5" stroke-linecap="round" stroke-dasharray="1 11"/>`
    + `<g fill="${SPOT}">${G.spots.map(([c, r]) => `<circle cx="${G.r1(c[0])}" cy="${G.r1(c[1])}" r="${r}"/>`).join('')}</g>`
    + `<g transform="${G.head}"><circle cx="-4" cy="-57" r="1.5" fill="${DARK}"/><circle cx="4" cy="-57" r="1.5" fill="${DARK}"/>${face}</g>`
    + `</g>${extra}</svg>`;
}

const FAVICON = `data:image/svg+xml,${encodeURIComponent(gecko('normal', 32).replace('class="gecko "', 'xmlns="http://www.w3.org/2000/svg"'))}`;

const CSS = `
:root{--bg:#FBF7EE;--ink:#2F3A2E;--muted:#5F6A5C;--card:#fff;--line:#E7E1D3;--accent:#3F6E3A;--accent-ink:#fff;--link:#3F6E3A;
--soft:#EEF5E6;--bar:#E3EBD9;--fill:#7FB36A;--field:#FFFDF8;--field-line:#D9D2C2;--bad:#FBE9E5;--shadow:0 10px 28px rgba(80,70,40,.09);color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#1C2440;--ink:#EDEAE0;--muted:#C3C6D4;--card:#232D50;--line:#34406A;--accent:#8CC47A;
--accent-ink:#1C2440;--link:#B9DCA6;--soft:#26325A;--bar:#34406A;--fill:#8CC47A;--field:#1C2440;--field-line:#45527F;--bad:#4A2A3A;--shadow:0 10px 28px rgba(0,0,0,.28)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--ink);
font-family:system-ui,'Hiragino Sans','Noto Sans JP',sans-serif;line-height:1.7}
a{color:var(--link)}
header{padding:20px 32px;display:flex;align-items:center;gap:10px}
header a{display:flex;align-items:center;gap:10px;color:inherit;text-decoration:none;font-weight:700;font-size:18px;letter-spacing:.02em}
main{flex:1;display:flex;justify-content:center;align-items:center;padding:16px 24px 32px}
footer{padding:20px 32px;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;font-size:13px;color:var(--muted)}
footer nav{display:flex;gap:20px}
h1{margin:0;font-size:28px;line-height:1.4}h2{margin:0;font-size:20px}
p{margin:0}.muted{color:var(--muted)}
.wait{width:100%;max-width:560px;display:flex;flex-direction:column;align-items:center;gap:20px;text-align:center}
.hero{position:relative;width:200px;height:200px;border-radius:50%;background:var(--soft);display:flex;align-items:center;justify-content:center;overflow:hidden}
@media (prefers-color-scheme:dark){.hero{width:240px;border-radius:20px;border:10px solid #34406A}
.hero::before{content:"";position:absolute;top:12px;right:14px;width:32px;height:32px;border-radius:50%;background:#F4E7B5}
.hero::after{content:"";position:absolute;top:0;bottom:0;left:50%;width:6px;margin-left:-3px;background:#34406A}
.hero svg{position:relative;z-index:1}}
.steps{width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:8px}
.step{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.step .mark{height:35px;visibility:hidden}.step.now .mark{visibility:visible}.step.now{color:var(--ink);font-weight:700}
.bar{width:100%;height:8px;border-radius:4px;background:var(--bar);overflow:hidden}
.bar i{display:block;height:100%;width:0;border-radius:4px;background:var(--fill);transition:width 1s linear}
.tip{width:100%;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px 20px;text-align:left;display:flex;flex-direction:column;gap:4px}
.tip b{font-size:12px;color:var(--link)}#tip{font-size:15px;line-height:1.6;min-height:3.2em;transition:opacity .6s}
@media (max-width:480px){#tip{min-height:4.8em}}
.card{width:100%;max-width:520px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px;display:flex;flex-direction:column;gap:18px}
.card.center{max-width:420px;align-items:center;text-align:center;gap:12px}
.card.center p{text-wrap:balance;word-break:auto-phrase}
.badge{flex:none;width:96px;height:96px;border-radius:50%;background:var(--soft);display:flex;align-items:center;justify-content:center}
.row{display:flex;align-items:center;gap:16px}
form{display:flex;flex-direction:column;gap:14px;margin:0}
label{display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:700}
input,select{font:inherit;font-weight:400;padding:10px 12px;border:1px solid var(--field-line);border-radius:10px;background:var(--field);color:var(--ink)}
button,.button{align-self:flex-start;min-height:44px;padding:10px 28px;border:0;border-radius:999px;background:var(--accent);color:var(--accent-ink);
font:inherit;font-weight:700;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
.card.center .button{align-self:center}
.status{padding:12px 16px;border-radius:12px;background:var(--soft);font-size:14px}.status.bad{background:var(--bad)}.status:empty{display:none}
.gecko.alive .g-open{animation:g-open 6s infinite}.gecko.alive .g-blink{opacity:0;animation:g-blink 6s infinite}
.gecko.alive .g-all{transform-box:view-box;transform-origin:100px 140px;animation:g-sway 3.5s ease-in-out infinite alternate}
.step.now .mark svg{animation:g-hop 1.4s ease-in-out infinite}
@keyframes g-blink{0%,93%{opacity:0}94%,97%{opacity:1}98%,100%{opacity:0}}
@keyframes g-open{0%,93%{opacity:1}94%,97%{opacity:0}98%,100%{opacity:1}}
@keyframes g-sway{from{transform:rotate(-2.5deg)}to{transform:rotate(2.5deg)}}
@keyframes g-hop{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
header nav{margin-left:auto;display:flex;gap:16px;align-items:center;font-size:14px;color:var(--muted)}
header .logo{padding:6px 12px 6px 8px;margin-left:-8px;border-radius:999px;transition:background-color .4s}header .logo:hover{background:var(--soft)}header .logo:hover .gecko{animation:g-hop .6s ease}
header nav a{font-weight:400;font-size:14px;color:var(--link);text-decoration:underline}
.home{width:100%;max-width:960px;display:flex;flex-direction:column;align-items:center;gap:20px;text-align:center}
.banner{width:100%;position:relative;overflow:hidden;border-radius:28px;border:1px solid var(--line);padding:44px 52px;display:flex;align-items:center;gap:44px;text-align:left;
background:radial-gradient(circle at 88% 18%,rgba(127,179,106,.30),transparent 42%),radial-gradient(circle at 6% 96%,rgba(233,169,160,.22),transparent 38%),linear-gradient(135deg,#F5EFDF,#E5EFD8)}
.banner-art{flex:none;width:210px;height:210px;border-radius:50%;background:rgba(255,255,255,.6);display:flex;align-items:center;justify-content:center;animation:b-float 6s ease-in-out infinite}
.banner-text{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.banner .eyebrow{font-size:13px;letter-spacing:.16em;font-weight:700;color:var(--link)}
.banner .wordmark{font-size:68px;line-height:1.05;font-weight:800;letter-spacing:.01em}.banner .wordmark span{color:var(--accent)}
.banner .tagline{font-size:22px;font-weight:700}.banner .button{margin-top:10px}
@keyframes b-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}
@media (prefers-color-scheme:dark){.banner{background:radial-gradient(circle at 86% 22%,#F4E9B8 0 22px,rgba(244,233,184,.16) 23px 54px,transparent 55px),
radial-gradient(circle at 70% 70%,#fff 0 1.2px,transparent 2px),radial-gradient(circle at 58% 16%,#fff 0 1px,transparent 2px),radial-gradient(circle at 95% 60%,#fff 0 1.2px,transparent 2px),radial-gradient(circle at 40% 88%,#fff 0 1px,transparent 2px),
linear-gradient(160deg,#28345F,#1A2140)}.banner-art{background:rgba(255,255,255,.07)}}
.welcome{display:flex;flex-direction:column;gap:4px;margin-top:12px}.welcome h2{font-size:24px}
@media (max-width:720px){.banner{flex-direction:column;text-align:center;padding:32px 24px;gap:20px}.banner-text{align-items:center}.banner-art{width:160px;height:160px}.banner-art svg{width:110px;height:143px}.banner .wordmark{font-size:48px}.banner .tagline{font-size:19px}}
.tiles{width:100%;display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;margin-top:8px;text-align:left}
.tile{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:22px;display:flex;flex-direction:column;gap:8px;color:inherit;text-decoration:none}
a.tile:hover{border-color:var(--fill)}.tile b{font-size:17px}.tile span{font-size:14px;color:var(--muted)}
.tile.off{opacity:.65}.tile.primary{border:2px solid var(--fill)}
.doc{width:100%;max-width:760px;display:flex;flex-direction:column;gap:56px;padding:8px 0 40px}
.doc section{display:flex;flex-direction:column;gap:14px}.doc h2{font-size:24px}.doc p{font-size:16px}
.doc .lead{font-size:18px;color:var(--muted)}.doc .note{font-size:13px;color:var(--muted)}
.cover{align-items:center;text-align:center}.cover h1{font-size:34px}
.day{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:14px}
.day li{display:flex;gap:16px;align-items:flex-start;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px 18px}
.day time{flex:none;width:52px;font-weight:700;color:var(--link)}.day b{display:block}
.day svg{flex:none;margin-left:auto}
.promises{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px}
.promises div{background:var(--soft);border-radius:16px;padding:18px;display:flex;flex-direction:column;gap:6px}
.guard{margin:0}.guard div{overflow-x:auto}.guard svg{display:block;width:100%;min-width:620px;height:auto;font-family:inherit}
.guard text{fill:var(--ink);text-anchor:middle;font-size:13px}.guard text[text-anchor="start"]{text-anchor:start}.guard .g-b{font-weight:700;font-size:14px}.guard .g-sm{font-size:13px}
.guard .g-s{font-size:11.5px;fill:var(--muted)}.guard .g-m{font-size:13px}.guard .g-mut{fill:var(--muted)}
.guard .g-room{fill:var(--soft);stroke:var(--line);stroke-width:1.5}
.guard .g-card{fill:var(--card);stroke:var(--line);stroke-width:1.5}.guard .g-strong{stroke:var(--muted)}
.guard .g-okb{stroke:var(--fill);stroke-width:2}.guard .g-dash{stroke-dasharray:6 5;fill:none}
.guard .g-fence{fill:var(--bg);stroke:var(--fill);stroke-width:3;stroke-dasharray:10 6}
.guard .g-gate{fill:var(--soft);stroke:var(--fill);stroke-width:2.5}
.guard .g-line{stroke:var(--muted);stroke-width:2;fill:none}.guard .g-ok{stroke:var(--fill);stroke-width:2.5}.guard .g-head{fill:var(--muted)}
.guard .g-dot{stroke:var(--muted);stroke-width:1.5;stroke-dasharray:3 4;fill:none}
.guard .g-link{stroke-dasharray:2 4}.guard .g-hum{stroke-dasharray:8 5}.guard .g-wall{fill:var(--line);stroke:var(--muted);stroke-width:1}
.guard .g-yes{fill:var(--card);stroke:var(--fill);stroke-width:2}.guard .g-v{stroke:var(--accent);stroke-width:2.5;fill:none;stroke-linecap:round;stroke-linejoin:round}
.guard .g-no{fill:var(--card);stroke:#C0664F;stroke-width:2}.guard .g-x{stroke:#C0664F;stroke-width:2.5;stroke-linecap:round}
.guard .g-ng{fill:#B0533C;font-weight:700}.guard .g-okt{fill:var(--accent);font-weight:700}
@media (prefers-color-scheme:dark){.guard .g-no,.guard .g-x{stroke:#E8907A}.guard .g-ng{fill:#F0A08C}}
.checks{margin:0;padding-left:1.2em;display:flex;flex-direction:column;gap:6px}
.site{width:100%;max-width:1060px;display:grid;grid-template-columns:180px minmax(0,760px);gap:56px;justify-content:center;align-items:start}
.toc{position:sticky;top:24px;padding-top:12px;font-size:14px}
.toc p{font-size:12px;letter-spacing:.12em;color:var(--muted);margin:0 0 8px 12px}
.toc ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;border-left:2px solid var(--line)}
.toc a{display:block;padding:6px 12px;margin-left:-2px;border-left:2px solid transparent;color:var(--muted);text-decoration:none;border-radius:0 10px 10px 0;transition:color .4s,background-color .4s,border-color .4s}
.toc a:hover{color:var(--ink);background:var(--soft)}
.toc a.here{color:var(--link);font-weight:700;border-left-color:var(--fill);background:var(--soft)}
@media (max-width:1080px){.site{display:block;max-width:760px}.toc{display:none}}
html.js{scroll-behavior:smooth}.doc section{scroll-margin-top:24px}
.js .doc section{opacity:0;transform:translateY(18px);transition:opacity .9s ease,transform .9s cubic-bezier(.25,.8,.25,1)}
.js .doc section.in{opacity:1;transform:none}
.js .cover .beat2,.js .cover .lead{opacity:0}
.js .cover.in .beat2{animation:beat .9s cubic-bezier(.25,.8,.25,1) 1.1s both}
.js .cover.in .lead{animation:beat .9s cubic-bezier(.25,.8,.25,1) 1.9s both}
@keyframes beat{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.cover h1 span{display:inline-block}
.js .guard:not(.play) .a{opacity:0}
.guard.play .a-grow{transform-box:fill-box;transform-origin:0 50%;animation:a-grow .55s cubic-bezier(.4,0,.2,1) var(--d) both}
.guard.play .a-growy{transform-box:fill-box;transform-origin:50% 0;animation:a-growy .6s cubic-bezier(.4,0,.2,1) var(--d) both}
.guard.play .a-pop{transform-box:fill-box;transform-origin:50% 50%;animation:a-pop .45s cubic-bezier(.3,1.4,.5,1) var(--d) both}
.guard.play .a-fade{animation:a-fade .45s ease var(--d) both}
.guard.play .a-lit{animation:a-lit .6s ease var(--d) both}
.guard.play .a-pulse{animation:a-pulse .7s ease var(--d) both}
@keyframes a-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes a-growy{from{transform:scaleY(0)}to{transform:scaleY(1)}}
@keyframes a-pop{0%{opacity:0;transform:scale(1.9)}100%{opacity:1;transform:scale(1)}}
@keyframes a-fade{from{opacity:0}to{opacity:1}}
@keyframes a-lit{from{stroke:var(--line);stroke-width:1.5}to{stroke:var(--fill);stroke-width:2.5}}
@keyframes a-pulse{0%,100%{stroke-width:2.5}40%{stroke-width:5}}
.guard.fade .a{animation:a-out .5s ease both}.guard.fade .a-lit{animation:a-unlit .5s ease both}
@keyframes a-out{from{opacity:1}to{opacity:0}}
@keyframes a-unlit{from{stroke:var(--fill);stroke-width:2.5}to{stroke:var(--line);stroke-width:1.5}}
.js .guard.still .a,.js .guard.still .a-lit,.js .guard.still .a-pulse{animation:none;opacity:1}.js .guard.still .a-lit{stroke:var(--fill);stroke-width:2.5}
.guard .replay{display:none}.js .guard .replay{display:block;margin:6px auto 0;font:inherit;font-size:13px;color:var(--link);background:none;border:0;cursor:pointer;text-decoration:underline}
.day li,.promises div,.trial div{transition:transform .4s cubic-bezier(.25,.8,.25,1),box-shadow .4s}
.day li:hover,.promises div:hover,.trial div:hover{transform:translateY(-3px);box-shadow:var(--shadow)}
.techs{display:flex;flex-direction:column;gap:10px}
.tech{background:var(--card);border:1px solid var(--line);border-radius:14px;transition:border-color .5s,box-shadow .5s}
.tech:hover{box-shadow:var(--shadow)}.tech[open]:not(.closing-now){border-color:var(--fill)}
.tech summary{cursor:pointer;list-style:none;padding:14px 18px;display:flex;gap:12px;align-items:baseline;font-weight:700}
.tech summary::-webkit-details-marker{display:none}
.tech summary::before{content:'+';flex:none;width:22px;height:22px;line-height:20px;text-align:center;border-radius:50%;border:1px solid var(--line);color:var(--link);font-weight:400;transition:transform .5s cubic-bezier(.25,.8,.25,1),background-color .5s}
.tech[open]:not(.closing-now) summary::before{transform:rotate(135deg);background:var(--soft)}
.tech summary span{font-weight:400;font-size:13px;color:var(--muted);margin-left:auto}
.tech .body{overflow:hidden}.tech .inner{padding:2px 18px 20px;display:flex;flex-direction:column;gap:12px;font-size:15px}
.tech .inner p,.tech .inner li{font-size:15px}.tech h3{margin:6px 0 0;font-size:16px}
.tech ul,.tech ol{margin:0;padding-left:1.3em;display:flex;flex-direction:column;gap:4px}
.tech code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.88em;background:var(--soft);border-radius:5px;padding:1px 5px;overflow-wrap:anywhere}
.tech figure{margin:0;display:flex;flex-direction:column;gap:6px}
.tech figure div{overflow-x:auto;border:1px solid var(--line);border-radius:10px}
.tech figure img{display:block;width:100%;min-width:600px;height:auto}
.tech figcaption,.tech .src{font-size:12.5px;color:var(--muted)}
.tech table{border-collapse:collapse;width:100%;font-size:14px}
.tech th,.tech td{border-bottom:1px solid var(--line);padding:7px 8px;text-align:left;vertical-align:top}
.tech th{font-weight:700;white-space:nowrap}
.trial{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px}
.trial div{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;display:flex;flex-direction:column;gap:6px}
.trial b{color:var(--link)}.trial span{font-size:15px}
.doc .closing{align-items:center;text-align:center}
@media (max-width:640px){.tech summary span{display:none}.cover h1{font-size:26px}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media (max-width:480px){header,footer{padding:16px 20px}h1{font-size:23px}.card{padding:24px}}
`;

export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'self'";

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ページ全体。main は <main> の中身（HTML）、footer は <footer> の中身（なければ出さない）
export function layout(title, main, { script = '', footer = '', nav = '' } = {}) {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} - gekko_16</title><link rel="icon" href="${FAVICON}"><style>${CSS}</style></head><body>
<header><a class="logo" href="/" title="トップページへ" aria-label="gekko_16（トップページへ）">${gecko('normal', 30)}<span>gekko_16</span></a>${nav ? `<nav>${nav}</nav>` : ''}</header>
<main>${main}</main>${footer ? `<footer>${footer}</footer>` : ''}${script ? `<script>${script}</script>` : ''}</body></html>`;
}

// 1 つの知らせを、ヤモリと一緒に中央に置く小さな画面
export function notice(mood, heading, html) {
  return `<div class="card center">${gecko(mood, 110)}<h1 style="font-size:20px">${escapeHtml(heading)}</h1>${html}</div>`;
}
