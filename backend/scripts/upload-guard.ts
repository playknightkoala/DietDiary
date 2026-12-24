// 照片上傳防護回歸測試：起真實 HTTP 伺服器打 API。
// 覆蓋：(1) 上傳內容驗 magic bytes——標成 image/jpeg 的非 JPEG 一律 400 且零副作用（不落檔、不動 revision）；
// (2) multipart 特製欄位名稱（巢狀、超大陣列索引、過多欄位、過長欄位值）回 400，伺服器不當機；
// (3) 合法上傳在收緊的 limits 下仍可用（含一次 MAX_PHOTOS 張的邊界）；
// (4) 影像解碼器白名單——只解 JPEG/PNG/WebP，SVG/AVIF/GIF 等不進第三方解碼器。
// 用法：cd backend && npx tsx scripts/upload-guard.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dietdiary-ug-'));
process.env.DB_PATH = path.join(tmp, 'ug.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.PORT = '0'; // 讓 OS 配 port

let failed = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}

let dbRef: { close: () => void } | undefined;
let server: Server | undefined;
try {
  const { db } = await import('../src/db.js');
  dbRef = db;
  const { JWT_SECRET } = await import('../src/middleware/auth.js');
  const { MAX_PHOTOS } = await import('../src/validation.js');
  const { documentDataUri } = await import('../src/llm.js');
  ({ server } = await import('../src/index.js'));

  const srv = server;
  await new Promise<void>((resolve, reject) => {
    if (srv.listening) return resolve();
    srv.once('listening', resolve);
    srv.once('error', reject);
  });
  const addr = srv.address();
  const BASE = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const uid = Number(
    db.prepare(`INSERT INTO users (username, password_hash, status, role) VALUES ('ug@x.com', 'x', 'active', 'member')`).run().lastInsertRowid
  );
  const token = jwt.sign({ uid }, JWT_SECRET, { expiresIn: '1d' });
  const H = { Authorization: `Bearer ${token}` };
  const HJ = { ...H, 'Content-Type': 'application/json' };

  const blob = (bytes: Uint8Array | string) => new Blob([bytes], { type: 'image/jpeg' }); // 一律自報 image/jpeg
  const JPEG = blob(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
  const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  const created = await fetch(`${BASE}/api/days/2026-08-08/entries`, { method: 'POST', headers: HJ, body: JSON.stringify({ meal: 'lunch' }) });
  const entry = (await created.json()) as { id: number };
  const url = `${BASE}/api/entries/${entry.id}/photos`;
  const state = () => {
    const row = db.prepare('SELECT photos, revision FROM entries WHERE id = ?').get(entry.id) as { photos: string; revision: number };
    return { photos: (JSON.parse(row.photos) as string[]).length, revision: row.revision, files: fs.readdirSync(process.env.UPLOAD_DIR!).length };
  };
  const untouched = () => { const s = state(); return s.photos === 0 && s.revision === 0 && s.files === 0; };
  const post = (build: (f: FormData) => void) => { const f = new FormData(); build(f); return fetch(url, { method: 'POST', headers: H, body: f }); };

  // ---- (1) magic bytes ----
  const m1 = await post((f) => f.append('photos', blob(SVG), 'a.jpg'));
  check('SVG 內容自報 image/jpeg → 400', m1.status === 400);
  const m2 = await post((f) => f.append('photos', blob(PNG_HEAD), 'a.jpg'));
  check('PNG 內容自報 image/jpeg → 400', m2.status === 400);
  const m3 = await post((f) => f.append('photos', blob(new Uint8Array(0)), 'a.jpg'));
  check('空檔案 → 400', m3.status === 400);
  const m4 = await post((f) => { f.append('photos', JPEG, 'a.jpg'); f.append('photos', blob(SVG), 'b.jpg'); });
  check('一張合法＋一張偽裝 → 整批 400', m4.status === 400);
  check('以上皆零副作用（無檔案、photos 與 revision 未動）', untouched());

  // ---- (2) 特製 multipart ----
  const c1 = await post((f) => { f.append('a[b]', '1'); f.append('photos', JPEG, 'a.jpg'); });
  check('巢狀欄位名稱 a[b] → 400', c1.status === 400);
  const c2 = await post((f) => { f.append('items[4294967294]', '1'); f.append('items[x]', '1'); f.append('photos', JPEG, 'a.jpg'); });
  check('超大陣列索引欄位名稱 → 400', c2.status === 400);
  const c3 = await post((f) => { for (let i = 0; i < 50; i++) f.append(`f${i}`, '1'); f.append('photos', JPEG, 'a.jpg'); });
  check('過多文字欄位 → 400', c3.status === 400);
  const c4 = await post((f) => { f.append('expectedRevision', '1'.repeat(5000)); f.append('photos', JPEG, 'a.jpg'); });
  check('過長欄位值 → 400', c4.status === 400);
  const c5 = await post((f) => { f.append('x'.repeat(500), '1'); f.append('photos', JPEG, 'a.jpg'); });
  check('過長欄位名稱 → 400', c5.status === 400);
  const c6 = await post((f) => { for (let i = 0; i < MAX_PHOTOS + 1; i++) f.append('photos', JPEG, `p${i}.jpg`); });
  check(`超過 ${MAX_PHOTOS} 張 → 400`, c6.status === 400);
  const c7 = await post((f) => f.append('photos', blob(new Uint8Array(2 * 1024 * 1024 + 16).fill(0xff)), 'big.jpg'));
  check('單檔超過 2MB → 413', c7.status === 413);
  check('以上皆零副作用', untouched());
  const health = await fetch(`${BASE}/api/health`);
  check('伺服器仍存活', health.status === 200);

  // ---- (3) 合法上傳仍可用 ----
  const ok1 = await post((f) => { for (let i = 0; i < MAX_PHOTOS; i++) f.append('photos', JPEG, `p${i}.jpg`); f.append('expectedRevision', '0'); });
  const s1 = state();
  check(`一次上傳 ${MAX_PHOTOS} 張＋expectedRevision → 200`, ok1.status === 200 && s1.photos === MAX_PHOTOS && s1.files === MAX_PHOTOS && s1.revision === 1);

  // 舊 client 不帶 expectedRevision（multipart 裡沒有任何文字欄位）：相容行為不能被收緊的 limits 擋掉
  const created2 = await fetch(`${BASE}/api/days/2026-08-08/entries`, { method: 'POST', headers: HJ, body: JSON.stringify({ meal: 'dinner' }) });
  const entry2 = (await created2.json()) as { id: number };
  const legacyForm = new FormData();
  legacyForm.append('photos', JPEG, 'a.jpg');
  const ok2 = await fetch(`${BASE}/api/entries/${entry2.id}/photos`, { method: 'POST', headers: H, body: legacyForm });
  const ok2json = (await ok2.json()) as { photos?: string[]; revision?: number };
  check('舊 client 不帶 expectedRevision 上傳 → 200', ok2.status === 200 && ok2json.photos?.length === 1 && ok2json.revision === 1);

  // ---- (4) 解碼器白名單（documentDataUri 是 InBody 報告進 sharp 的入口；失敗回 null）----
  const base = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } });
  check('JPEG 可解碼', (await documentDataUri(await base().jpeg().toBuffer())) !== null);
  check('PNG 可解碼', (await documentDataUri(await base().png().toBuffer())) !== null);
  check('WebP 可解碼', (await documentDataUri(await base().webp().toBuffer())) !== null);
  check('SVG 不解碼', (await documentDataUri(Buffer.from(SVG))) === null);
  check('AVIF 不解碼', (await documentDataUri(await base().avif().toBuffer())) === null);
  check('GIF 不解碼', (await documentDataUri(await base().gif().toBuffer())) === null);
  check('TIFF 不解碼', (await documentDataUri(await base().tiff().toBuffer())) === null);
} finally {
  if (server) {
    const srv = server;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  try { dbRef?.close(); } catch { /* 已關或未開啟 */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* tmp 清不掉不影響結果 */ }
}

if (failed) {
  console.error(`\n${failed} 個案例失敗`);
  process.exit(1);
}
console.log('\n照片上傳防護回歸全部通過');
