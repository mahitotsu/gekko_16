// 画面の見た目: マスコットのヤモリ（SVG、ステッカー風）、共通の枠と CSS。外部のフォントや画像は読まない（CSP は default-src 'none'）。
// ヤモリは利用者ごとに変わらない静的な絵で、表情（mood）だけを選ぶ。
//   normal … ふつう / alive … まばたきと尻尾の揺れ（起動待ち）/ sleepy … ねむい / worried … こまった / key … 鍵を持つ
//   relieved … ほっとした（目を細めて笑う）

// ステッカー風: 太い濃い輪郭、平らな塗り、白い縁取り（台紙から切り抜いた形）と、わずかな影。
// 同じ輪郭を、影 → 白い縁 → 濃い輪郭 → 塗り の順に重ねて描く。id や filter は使わない（同じページに何匹も置くため）
const BODY = '#3E7C6B';
const DARK = '#2A5A4E';
const SPOT = '#E2B04A';
const EYE = '#F2C14E';
const INK = '#17211F';
const TAIL = 'M100 158 C 100 192, 124 204, 124 224 C 124 242, 104 250, 90 242';
const LEGS = 'M86 94 L62 86 L52 66 M114 94 L138 86 L148 66 M88 148 L64 160 L56 182 M112 148 L136 160 L144 182';
const TOES = [[45, 63], [50, 57], [57, 59], [155, 63], [150, 57], [143, 59], [49, 186], [54, 191], [61, 189], [151, 186], [146, 191], [139, 189]];
const HEAD = 'M100 18 C 122 18 136 36 134 54 C 132 72 118 82 100 82 C 82 82 68 72 66 54 C 64 36 78 18 100 18 Z';
const EYES = [[75, 50], [125, 50]];

// 輪郭の形を、太さ w（線のぶんの上乗せ）と色で描く。尻尾は、影・白い縁・輪郭の層ごとに g-tail を付けて一緒に揺らす（alive）。
// 尻尾は塗りを重ねず、輪郭の色（黒）のまま見せる
function silhouette(color, w) {
  const toes = TOES.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${4.5 + w / 2}"/>`).join('');
  const eyes = EYES.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${10 + w / 2}"/>`).join('');
  return `<g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">`
    + `<path class="g-tail" d="${TAIL}" stroke-width="${14 + w}"/><path d="${LEGS}" stroke-width="${10 + w}"/></g>`
    + `<g fill="${color}" stroke="${color}" stroke-width="${w}" stroke-linejoin="round">${toes}`
    + `<ellipse cx="100" cy="120" rx="23" ry="46"/><path d="${HEAD}"/>${eyes}</g>`;
}

const LIDS = EYES.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="10" fill="${BODY}"/>`).join('');
const FACES = {
  open: `<g class="g-open" fill="${INK}"><ellipse cx="75" cy="50" rx="2.2" ry="7"/><ellipse cx="125" cy="50" rx="2.2" ry="7"/>`
    + `<circle cx="78" cy="46" r="1.6" fill="#fff"/><circle cx="128" cy="46" r="1.6" fill="#fff"/></g>`,
  blink: `<g class="g-blink">${LIDS}<g fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"><path d="M67 51 L83 51"/><path d="M117 51 L133 51"/></g></g>`,
  smile: `<path d="M93 70 Q100 74 107 70" fill="none" stroke="${INK}" stroke-width="2.5" stroke-linecap="round"/>`,
  sleepy: `${LIDS}<g fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"><path d="M67 52 Q75 56 83 52"/><path d="M117 52 Q125 56 133 52"/></g>`
    + `<circle cx="100" cy="70" r="2.6" fill="${INK}"/>`
    + `<text x="140" y="22" font-size="18" font-weight="800" fill="${INK}" font-family="system-ui,sans-serif">z</text>`
    + `<text x="154" y="10" font-size="13" font-weight="800" fill="${INK}" font-family="system-ui,sans-serif">z</text>`,
  worried: `<g fill="${INK}"><ellipse cx="75" cy="52" rx="2.2" ry="5.5"/><ellipse cx="125" cy="52" rx="2.2" ry="5.5"/></g>`
    + `<g fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"><path d="M64 36 L84 32"/><path d="M136 36 L116 32"/>`
    + `<path d="M91 71 Q95.5 67 100 71 Q104.5 75 109 71"/></g>`,
  relieved: `${LIDS}<g fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"><path d="M67 53 Q75 45 83 53"/><path d="M117 53 Q125 45 133 53"/></g>`,
  key: `<g fill="none" stroke-linecap="round" stroke-linejoin="round">`
    + `<g stroke="#fff" stroke-width="15"><circle cx="164" cy="44" r="8"/><path d="M169 50 L184 66 M180 62 L176 66 M184 66 L180 70"/></g>`
    + `<g stroke="${INK}" stroke-width="9"><circle cx="164" cy="44" r="8"/><path d="M169 50 L184 66 M180 62 L176 66 M184 66 L180 70"/></g>`
    + `<g stroke="${SPOT}" stroke-width="4.5"><circle cx="164" cy="44" r="8"/><path d="M169 50 L184 66 M180 62 L176 66 M184 66 L180 70"/></g></g>`,
};

const FACE_OF = {
  normal: FACES.open + FACES.smile,
  alive: FACES.open + FACES.blink + FACES.smile,
  sleepy: FACES.sleepy,
  worried: FACES.worried,
  key: FACES.open + FACES.smile + FACES.key,
  relieved: FACES.relieved + FACES.smile,
};

// ヤモリの SVG。幅 size px、高さはその 1.3 倍
export function gecko(mood = 'normal', size = 120, cls = '') {
  const toes = TOES.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="4.5"/>`).join('');
  return `<svg class="gecko ${mood === 'alive' ? 'alive ' : ''}${cls}" viewBox="0 0 200 260" width="${size}" height="${Math.round(size * 1.3)}" aria-hidden="true">`
    + `<g transform="translate(2 4)" opacity=".18">${silhouette(INK, 20)}</g>`
    + silhouette('#fff', 16)
    + silhouette(INK, 8)
    + `<g fill="none" stroke="${BODY}" stroke-linecap="round" stroke-linejoin="round"><path d="${LEGS}" stroke-width="10"/></g>`
    + `<g fill="${BODY}">${toes}<ellipse cx="100" cy="120" rx="23" ry="46"/><path d="${HEAD}"/></g>`
    + `<path d="M100 84 L100 160" stroke="${DARK}" stroke-width="5" stroke-linecap="round" stroke-dasharray="1 11"/>`
    + `<g fill="${SPOT}"><circle cx="89" cy="104" r="4"/><circle cx="111" cy="118" r="4"/><circle cx="90" cy="136" r="3.5"/><circle cx="110" cy="150" r="3"/><circle cx="100" cy="34" r="3.5"/></g>`
    + EYES.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="10" fill="${EYE}"/>`).join('')
    + (FACE_OF[mood] ?? FACE_OF.normal)
    + '</svg>';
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
.tip b{font-size:12px;color:var(--link)}#tip{font-size:15px;transition:opacity .6s}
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
.gecko.alive .g-tail{transform-box:view-box;transform-origin:100px 160px;animation:g-sway 3.5s ease-in-out infinite alternate}
.step.now .mark svg{animation:g-hop 1.4s ease-in-out infinite}
@keyframes g-blink{0%,93%{opacity:0}94%,97%{opacity:1}98%,100%{opacity:0}}
@keyframes g-open{0%,93%{opacity:1}94%,97%{opacity:0}98%,100%{opacity:1}}
@keyframes g-sway{from{transform:rotate(-5deg)}to{transform:rotate(5deg)}}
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
