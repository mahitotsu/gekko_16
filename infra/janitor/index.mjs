// EFS の片付け（実験 13）。管理者が edge/admin-user.mjs から呼ぶ。/users のアクセスポイントを /mnt/users にマウントしている。
//   { "action": "list" }                 … /users の下のフォルダの名前を返す
//   { "action": "delete", "dir": "<名前>" } … /users/<名前> を、中身ごと消す。名前は英小文字・数字・ハイフンの 64 文字以内だけ
// フォルダの名前は、利用者の初期化で作るもの（Cognito の sub）と、前の版のもの（利用者名）がある。
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const ROOT = '/mnt/users';
const DIR = /^[a-z0-9-]{1,64}$/;

export async function handler(event) {
  const action = event?.action;
  if (action === 'list') {
    const entries = await readdir(ROOT, { withFileTypes: true });
    return { dirs: entries.filter((e) => e.isDirectory()).map((e) => e.name).sort() };
  }
  if (action === 'delete') {
    const dir = String(event?.dir ?? '');
    if (!DIR.test(dir)) throw new Error('フォルダの名前の形が正しくない');
    const target = path.join(ROOT, dir);
    if (path.dirname(target) !== ROOT) throw new Error('/users の直下だけを消す');
    const existed = await stat(target).then((s) => s.isDirectory(), () => false);
    if (existed) await rm(target, { recursive: true, force: true });
    console.log(JSON.stringify({ event: 'delete', dir, existed }));
    return { dir, existed, deleted: existed };
  }
  throw new Error('action は list か delete');
}
