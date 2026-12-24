import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { invalidateLegacyPhotoOwner } from './middleware/auth.js';
import { CUSTOM_ITEM_TYPES, CUSTOM_KCAL_FACTOR, FOOD_KEYS, MAX_CUSTOM_ITEMS, MAX_ITEMS, MEAL_KEYS } from './validation.js';

export type Food = Record<(typeof FOOD_KEYS)[number], number>;

// 自定義熱量項目（六大類無法表達的食物）；預設類型（糖/酒精/蛋白質）的 kcal 由 amount×係數導出
export interface CustomItem {
  type: (typeof CUSTOM_ITEM_TYPES)[number];
  name: string;
  amount: number | null;
  kcal: number;
}

export const UPLOAD_DIR = process.env.UPLOAD_DIR || './uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export interface EntryRow {
  id: number;
  meal: string;
  desc: string;
  photos: string;
  eat_time: string;
  food: string;
  photo_foods: string;
  photo_customs: string;
  items: string;
  orig_data: string;
  food_edited_at: number;
  revision: number;
}

// entries 的標準欄位清單：所有讀 entry 的 SELECT 一律用這個常數，
// 避免新增欄位時漏改某處（漏了不會爆錯、只會讓 marker/通知悄悄判斷錯誤）
export const ENTRY_COLS = 'id, meal, desc, photos, eat_time, food, photo_foods, photo_customs, items, orig_data, food_edited_at, revision';

// 無照片的食物項目頁（可與照片頁並存）
export interface EntryItem {
  food: Food;
  customItems: CustomItem[];
}

export interface DayRow {
  water: number;
  water_time: string;
  ex_min: string;
  ex_desc: string;
  ex_time: string;
  body_weight: string;
  body_fat: string;
  body_waist: string;
  body_muscle: string;
  body_fatkg: string;
  body_musclepct: string;
  body_time: string;
}

export function emptyFood(): Food {
  return Object.fromEntries(FOOD_KEYS.map((k) => [k, 0])) as Food;
}

export function parseFood(json: string): Food {
  try {
    return { ...emptyFood(), ...JSON.parse(json) };
  } catch {
    return emptyFood();
  }
}

// 逐張照片的份數（photo url → Food）
export function parsePhotoFoods(json: string): Record<string, Food> {
  try {
    const o = JSON.parse(json);
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      const out: Record<string, Food> = {};
      for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === 'object') out[k] = { ...emptyFood(), ...(v as Partial<Food>) };
      }
      return out;
    }
  } catch { /* fallthrough */ }
  return {};
}

// 多張照片份數加總（一位小數，避免浮點誤差）
export function sumFoods(foods: Food[]): Food {
  const total = emptyFood();
  for (const f of foods) {
    for (const k of FOOD_KEYS) total[k] = Math.round((total[k] + (f[k] || 0)) * 10) / 10;
  }
  return total;
}

// 自定義熱量項目清單；壞資料一律回空陣列（比照 parsePhotoFoods 的防禦式解析）
export function parseCustomItems(json: string): CustomItem[] {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (it): it is CustomItem =>
        !!it && typeof it === 'object' && CUSTOM_ITEM_TYPES.includes(it.type) && typeof it.kcal === 'number'
    );
  } catch {
    return [];
  }
}

export function customItemsKcal(items: CustomItem[]): number {
  return Math.round(items.reduce((a, it) => a + (it.kcal || 0), 0));
}

// 寫入前正規化：夾限範圍、預設類型的 kcal 一律由 amount×係數重新導出（不信任 client 算的值，
// 確保 AI/UI 熱量一致）、去除完全空白的項目
export function normalizeCustomItems(items: CustomItem[]): CustomItem[] {
  const out: CustomItem[] = [];
  for (const it of items) {
    const factor = CUSTOM_KCAL_FACTOR[it.type];
    const amount = it.amount == null ? null : Math.min(9999, Math.max(0, Math.round(it.amount * 10) / 10));
    const kcal = factor
      ? Math.round((amount || 0) * factor)
      : Math.min(9999, Math.max(0, Math.round(it.kcal || 0)));
    const name = it.type === 'custom' ? it.name.trim().slice(0, 50) : '';
    if (!name && !kcal && !(amount && amount > 0)) continue; // 全空白的項目不存
    out.push({ type: it.type, name, amount: factor ? amount : null, kcal });
    if (out.length >= MAX_CUSTOM_ITEMS) break;
  }
  return out;
}

// 逐張照片的自定義項目（photo url → CustomItem[]）；防禦式解析
export function parsePhotoCustoms(json: string): Record<string, CustomItem[]> {
  try {
    const o = JSON.parse(json);
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      const out: Record<string, CustomItem[]> = {};
      for (const [k, v] of Object.entries(o)) {
        if (Array.isArray(v)) {
          const list = parseCustomItems(JSON.stringify(v));
          if (list.length) out[k] = list;
        }
      }
      return out;
    }
  } catch { /* fallthrough */ }
  return {};
}

// 無照片的食物項目頁；防禦式解析
export function parseItems(json: string): EntryItem[] {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((it): it is { food?: unknown; customItems?: unknown } => !!it && typeof it === 'object')
      .map((it) => ({
        food: { ...emptyFood(), ...(typeof it.food === 'object' && it.food ? (it.food as Partial<Food>) : {}) },
        customItems: Array.isArray(it.customItems) ? parseCustomItems(JSON.stringify(it.customItems)) : [],
      }));
  } catch {
    return [];
  }
}

// 寫入前正規化 items：food clamp（0–99、一位小數）＋ customs 正規化＋剔除全空項（無份數也無自定義）
export function normalizeItems(items: EntryItem[]): EntryItem[] {
  const out: EntryItem[] = [];
  for (const it of items) {
    const food = emptyFood();
    for (const k of FOOD_KEYS) {
      const v = Number(it.food?.[k]) || 0;
      food[k] = Math.round(Math.min(99, Math.max(0, v)) * 10) / 10;
    }
    const customItems = normalizeCustomItems(it.customItems ?? []);
    if (!FOOD_KEYS.some((k) => food[k] > 0) && !customItems.length) continue;
    out.push({ food, customItems });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

// 不變量：food 欄位 = 照片份數加總 + items 份數加總
export function computeEntryFood(photoFoods: Record<string, Food>, items: EntryItem[]): Food {
  return sumFoods([...Object.values(photoFoods), ...items.map((it) => it.food)]);
}

// 整筆的自定義項目彙總（照片綁定＋無照片項目），供顯示、AI 與 marker 判斷
export function entryAllCustoms(e: { photoCustoms: Record<string, CustomItem[]>; items: EntryItem[] }): CustomItem[] {
  return [...Object.values(e.photoCustoms).flat(), ...e.items.flatMap((it) => it.customItems)];
}

// 營養師調整前的會員原始資料快照（''＝未被調整過）。
// food 為快照當下的整筆份數總和（legacy 紀錄的份數只存在 food 欄位，必須一併快照才不會遺失）
export interface OrigData {
  photoFoods: Record<string, Food>;
  photoCustoms: Record<string, CustomItem[]>;
  items: EntryItem[];
  food: Food;
}

export function parseOrigData(json: string): OrigData | null {
  if (!json) return null;
  try {
    const o = JSON.parse(json);
    if (!o || typeof o !== 'object') return null;
    return {
      photoFoods: parsePhotoFoods(JSON.stringify(o.photoFoods ?? {})),
      photoCustoms: parsePhotoCustoms(JSON.stringify(o.photoCustoms ?? {})),
      items: parseItems(JSON.stringify(o.items ?? [])),
      food: { ...emptyFood(), ...(typeof o.food === 'object' && o.food ? o.food : {}) },
    };
  } catch {
    return null;
  }
}

export function parsePhotos(json: string): string[] {
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

// 上傳內容必須真的是 JPEG（SOI＋下一個 marker 起始）：multer 的 fileFilter 只看得到 client 自報的
// mimetype，光靠它擋不住「標成 image/jpeg 的其他格式」被存成 .jpg、之後再送進影像解碼器
export function isJpeg(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

// 移除 JPEG 的 APP1（EXIF）段：
// 1) LLM gateway 的圖片解析器遇到帶 EXIF 的 JPEG 會 500（實測同一張照片去 EXIF 即正常）
// 2) 部分手機瀏覽器壓縮後仍留 EXIF，可能夾帶 GPS 等隱私資訊，存檔前一併去除
export function stripJpegExif(buf: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  const out: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= buf.length && buf[i] === 0xff) {
    const marker = buf[i + 1];
    if (marker === 0xda) break; // SOS：其後為壓縮影像資料，整段保留
    const len = buf.readUInt16BE(i + 2) + 2;
    if (i + len > buf.length) break; // 段長異常，放棄處理
    if (marker !== 0xe1) out.push(buf.subarray(i, i + len)); // 丟棄 APP1（EXIF）
    i += len;
  }
  out.push(buf.subarray(i));
  return Buffer.concat(out);
}

export function unlinkPhoto(photoUrl: string) {
  if (!photoUrl.startsWith('/uploads/')) return;
  // 呼叫此函式時 DB 都已不再擁有這張照片：立即讓 legacy 擁有者對照表失效，
  // 就算實體 unlink 失敗（檔案殘留），photoAuth 也不會再放行（fail-closed）
  invalidateLegacyPhotoOwner(photoUrl);
  const file = path.join(UPLOAD_DIR, path.basename(photoUrl));
  fs.unlink(file, () => {});
}

export function entryToJson(e: EntryRow) {
  return {
    id: e.id,
    meal: e.meal,
    desc: e.desc,
    photos: parsePhotos(e.photos),
    eatTime: e.eat_time ?? '',
    food: parseFood(e.food), // = 照片份數＋items 份數的總和
    photoFoods: parsePhotoFoods(e.photo_foods ?? '{}'),
    photoCustoms: parsePhotoCustoms(e.photo_customs ?? '{}'),
    items: parseItems(e.items ?? '[]'),
    orig: parseOrigData(e.orig_data ?? ''), // 營養師調整前的會員原始資料（null＝未被調整）
    foodEditedAt: e.food_edited_at ?? 0, // >0＝營養師調整過份數
    revision: e.revision ?? 0, // 樂觀鎖版本號：編輯視窗開啟時記下，儲存帶 expectedRevision 防跨裝置覆蓋
  };
}

// 最近記過的「餐」（新→舊），供「從歷史加入」：以原始紀錄為單位分組，
// 一張卡＝一餐（照片頁＋無照片項目頁，各自份數與自定義＋整筆敘述），可整餐或逐頁帶入
export interface HistoryPhoto {
  photo: string;
  food: Food;
  customItems: CustomItem[];
}

export interface HistoryMeal {
  entryId: number;
  date: string;
  meal: string;
  desc: string;
  photos: HistoryPhoto[];
  items: EntryItem[];
}

// 照片「內容指紋」：同一張圖（含逐位元組複製出來的副本）指紋相同、換一張新圖才會不同。
// 以檔名為鍵快取（照片檔寫入後不再變動，故安全），避免每次都重讀檔。讀不到檔時退回用檔名當身分。
const photoFingerprintCache = new Map<string, string>();
function photoFingerprint(photoUrl: string): string {
  const base = path.basename(photoUrl);
  const cached = photoFingerprintCache.get(base);
  if (cached) return cached;
  let sig: string;
  try {
    sig = crypto.createHash('sha1').update(fs.readFileSync(path.join(UPLOAD_DIR, base))).digest('hex');
  } catch {
    sig = 'name:' + base;
  }
  photoFingerprintCache.set(base, sig);
  return sig;
}

// 相同的一餐只保留最新一筆；每張卡＝一筆原始紀錄（只收有記份數或自定義項目的照片）。
// limit 是「每餐別」的餐卡上限，冷門餐別（宵夜／點心）才不會被高頻餐別擠掉整個名額。
// 去重身分＝「餐別 ＋ 各照片（內容指紋＋份數＋自定義）的集合」（不含敘述）：改敘述不算新的一筆，
// 改份數／自定義或換照片才算新的；同一餐記在不同餐別會在各自的分頁出現。
export function getEntryHistory(userId: number, limit: number, excludeId?: number): HistoryMeal[] {
  const rows = db
    .prepare(
      `SELECT id, date, meal, desc, photos, food, photo_foods, photo_customs, items FROM entries
       WHERE user_id = ? AND (photos != '[]' OR items != '[]') AND id != ? ORDER BY date DESC, id DESC LIMIT 1000`
    )
    .all(userId, excludeId ?? -1) as (EntryRow & { date: string })[];

  const meals: HistoryMeal[] = [];
  const seen = new Set<string>();
  const perMeal = new Map<string, number>();
  for (const row of rows) {
    if ((perMeal.get(row.meal) ?? 0) >= limit) continue; // 餐別額滿先跳過，避免多算照片指紋（要讀檔）
    const photos = parsePhotos(row.photos);
    const pf = parsePhotoFoods(row.photo_foods);
    const pc = parsePhotoCustoms(row.photo_customs ?? '{}');
    const rowItems = parseItems(row.items ?? '[]');
    const entryFood = parseFood(row.food);
    const anyPerPhoto = photos.some((u) => FOOD_KEYS.some((k) => (pf[u]?.[k] ?? 0) > 0));

    const cardPhotos: HistoryPhoto[] = [];
    for (const url of photos) {
      const customItems = normalizeCustomItems(pc[url] ?? []);
      let food = pf[url];
      const hasOwn = food && FOOD_KEYS.some((k) => (food![k] || 0) > 0);
      if (!hasOwn) {
        // 舊資料（無逐張份數、無 items）：整筆份數視為記在第一張。
        // items 非空時 food 含 items 的份數，不可再掛到照片上（會複製到重複的份數）
        if (!anyPerPhoto && !rowItems.length && url === photos[0] && FOOD_KEYS.some((k) => (entryFood[k] || 0) > 0)) {
          food = entryFood;
        } else {
          // 沒份數也沒自定義的照片也要列入（「加入整餐」承諾帶入所有照片），份數記 0
          food = emptyFood();
        }
      }
      cardPhotos.push({ photo: url, food: { ...emptyFood(), ...food } as Food, customItems });
    }
    // 無照片項目頁：只收有份數或自定義的（寫入時已正規化，這裡再保險過濾一次）
    const cardItems = rowItems.filter(
      (it) => FOOD_KEYS.some((k) => (it.food[k] || 0) > 0) || it.customItems.length
    );
    // 無照片單一份數的 legacy 紀錄（items 空、photo 也沒有）：整筆份數視為一個項目頁
    if (!photos.length && !cardItems.length && FOOD_KEYS.some((k) => (entryFood[k] || 0) > 0)) {
      cardItems.push({ food: entryFood, customItems: [] });
    }
    // 整餐至少要有一點內容（任一照片有份數/自定義，或有項目頁）才成卡；純照片無任何份數的紀錄不列入
    const hasAnyData =
      cardPhotos.some((p) => FOOD_KEYS.some((k) => (p.food[k] || 0) > 0) || p.customItems.length) || cardItems.length > 0;
    if (!hasAnyData) continue;

    // 餐級指紋：各照片（內容指紋＋份數＋自定義）＋各項目頁（份數＋自定義）排序串接，與順序無關
    const photoSigs = cardPhotos.map(
      (p) => `p:${photoFingerprint(p.photo)}:${FOOD_KEYS.map((k) => p.food[k] || 0).join(',')}:${JSON.stringify(p.customItems)}`
    );
    const itemSigs = cardItems.map(
      (it) => `i:${FOOD_KEYS.map((k) => it.food[k] || 0).join(',')}:${JSON.stringify(it.customItems)}`
    );
    const sig = row.meal + '|' + [...photoSigs, ...itemSigs].sort().join('||');
    if (seen.has(sig)) continue;
    seen.add(sig);
    perMeal.set(row.meal, (perMeal.get(row.meal) ?? 0) + 1);
    meals.push({ entryId: row.id, date: row.date, meal: row.meal, desc: row.desc, photos: cardPhotos, items: cardItems });
  }
  return meals;
}

export type PhotoRating = 'green' | 'yellow' | 'red';

export function getPhotoRatings(entryId: number): Record<string, PhotoRating> {
  const rows = db
    .prepare('SELECT photo, rating FROM photo_ratings WHERE entry_id = ?')
    .all(entryId) as { photo: string; rating: PhotoRating }[];
  return Object.fromEntries(rows.map((r) => [r.photo, r.rating]));
}

// 對外回傳的 entry 一律附上營養師的照片評分（無評分＝空物件）與留言數；ownerId＝紀錄擁有者
export function entryToJsonWithRatings(e: EntryRow, ownerId: number) {
  return { ...entryToJson(e), ratings: getPhotoRatings(e.id), commentCount: countComments(ownerId, `entry:${e.id}`) };
}

// ---- 逐筆喝水紀錄（一筆＝動態牆一則貼文）----

export interface WaterLogRow {
  id: number;
  ml: number;
  time: string;
}

// 重算 days 的喝水快取：water＝當日 log 總和、water_time＝最後一次喝水時間
export function recomputeDayWater(userId: number, date: string) {
  ensureDayRow(userId, date);
  const agg = db
    .prepare("SELECT COALESCE(SUM(ml), 0) AS total, COALESCE(MAX(time), '') AS latest FROM water_logs WHERE user_id = ? AND date = ?")
    .get(userId, date) as { total: number; latest: string };
  db.prepare('UPDATE days SET water = ?, water_time = ? WHERE user_id = ? AND date = ?')
    .run(agg.total, agg.latest, userId, date);
}

// 刪除一筆喝水 log（連同其留言與通知），回傳是否有刪到
export function deleteWaterLog(userId: number, date: string, logId: number): boolean {
  const info = db
    .prepare('DELETE FROM water_logs WHERE id = ? AND user_id = ? AND date = ?')
    .run(logId, userId, date);
  if (!info.changes) return false;
  const target = `water:${logId}`;
  db.prepare('DELETE FROM entry_comments WHERE user_id = ? AND target = ?').run(userId, target);
  // 掛在這筆 log 上的通知（member_id=0＝本人的、>0＝營養師收到的追蹤通知）
  db.prepare('DELETE FROM notifications WHERE target = ? AND (member_id = ? OR (member_id = 0 AND user_id = ?))').run(target, userId, userId);
  recomputeDayWater(userId, date);
  return true;
}

// ---- 逐筆運動紀錄（一筆＝動態牆一則貼文）----

export interface ExLogRow {
  id: number;
  min: string;
  desc: string;
  time: string;
}

// 重算 days 的運動快取（供月曆亮燈與舊版前端相容）：
// ex_min＝當日總分鐘、ex_desc＝各筆敘述串接、ex_time＝最後一次運動時間
export function recomputeDayEx(userId: number, date: string) {
  ensureDayRow(userId, date);
  const rows = db
    .prepare('SELECT min, desc, time FROM ex_logs WHERE user_id = ? AND date = ?')
    .all(userId, date) as ExLogRow[];
  const total = rows.reduce((a, r) => a + (Number(r.min) || 0), 0);
  const descs = rows.filter((r) => r.desc).map((r) => r.desc).join('、');
  const latest = rows.reduce((a, r) => (r.time > a ? r.time : a), '');
  db.prepare('UPDATE days SET ex_min = ?, ex_desc = ?, ex_time = ? WHERE user_id = ? AND date = ?')
    .run(total > 0 ? String(Math.round(total * 10) / 10) : '', descs, latest, userId, date);
}

// 刪除一筆運動 log（連同其留言與通知），回傳是否有刪到
export function deleteExLog(userId: number, date: string, logId: number): boolean {
  const info = db
    .prepare('DELETE FROM ex_logs WHERE id = ? AND user_id = ? AND date = ?')
    .run(logId, userId, date);
  if (!info.changes) return false;
  const target = `ex:${logId}`;
  db.prepare('DELETE FROM entry_comments WHERE user_id = ? AND target = ?').run(userId, target);
  db.prepare('DELETE FROM notifications WHERE target = ? AND (member_id = ? OR (member_id = 0 AND user_id = ?))').run(target, userId, userId);
  recomputeDayEx(userId, date);
  return true;
}

// ---- 留言（target：entry:<id> / water:<id> / ex:<id>，owner 為紀錄擁有者）----

export interface CommentJson {
  id: number;
  body: string;
  createdAt: number;
  author: string;
  role: string;
  mine: boolean;
  ai: boolean; // true＝AI 產生的評語（顯示 AI 標籤、不可編輯）
  aiModel: string; // AI 評語實際使用的模型（非 AI 留言為空字串）
  feedback: number; // 擁有者對這則 AI 評語的評價（1／-1／0；非 AI 留言為 0）
}

// AI 評語在留言串內的顯示名稱
export const AI_AUTHOR_NAME = 'AI 助手';

// 三種 target（entry:/water:/ex:）皆為全域唯一 id；
// ownerId＝紀錄擁有者，帶進條件是為了命中 (user_id, target) 索引（單查 target 會全表掃描）
export function countComments(ownerId: number, target: string): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM entry_comments WHERE user_id = ? AND target = ?').get(ownerId, target);
  return (row as { c: number }).c;
}

export function listComments(ownerId: number, target: string, viewerId: number): CommentJson[] {
  // 作者顯示名稱：檢視者（營養師）替作者取的私人暱稱＞作者自訂暱稱＞帳號
  const rows = db
    .prepare(
      `SELECT c.id, c.body, c.created_at, c.author_id, c.is_ai, c.ai_model, u.role,
              COALESCE(NULLIF(a.alias, ''), NULLIF(u.nickname, ''), u.username) AS display_name
       FROM entry_comments c
       JOIN users u ON u.id = c.author_id
       LEFT JOIN member_aliases a ON a.member_id = c.author_id AND a.dietitian_id = ?
       WHERE c.user_id = ? AND c.target = ? ORDER BY c.id`
    )
    .all(viewerId, ownerId, target) as { id: number; body: string; created_at: number; author_id: number; is_ai: number; ai_model: string; display_name: string; role: string }[];
  return rows.map((r) => ({
    id: r.id,
    body: r.body,
    createdAt: r.created_at,
    author: r.is_ai ? AI_AUTHOR_NAME : r.display_name,
    role: r.role,
    // AI 評語不屬於任何人（不顯示編輯／刪除選單）
    mine: !r.is_ai && r.author_id === viewerId,
    ai: !!r.is_ai,
    aiModel: r.is_ai ? r.ai_model || '' : '',
    // 評價一律以紀錄擁有者的投票為準（本人在自己頁面投；營養師檢視時看得到但不投）
    feedback: r.is_ai ? getAiFeedback(ownerId, 'comment', String(r.id)) : 0,
  }));
}

// unread＝true：營養師在某一餐的留言，會員尚未在必讀視窗看過（會員自己的留言與 AI 評語一律 false）
export function createComment(ownerId: number, target: string, authorId: number, body: string, isAi = false, aiModel = '', unread = false) {
  db.prepare(
    'INSERT INTO entry_comments (user_id, target, author_id, body, created_at, is_ai, ai_model, unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ownerId, target, authorId, body, Date.now(), isAi ? 1 : 0, aiModel, unread ? 1 : 0);
}

// ---- 通知（營養師留言／照片評分／調整份數時通知會員）----

export type NotificationType = 'comment' | 'rating' | 'food' | 'post';

// 取得通知對象貼文所屬日期（三種 target 皆以 id 反查資料表）
export function notificationDate(target: string): string {
  const id = Number(target.slice(target.indexOf(':') + 1));
  const table = target.startsWith('entry:') ? 'entries' : target.startsWith('water:') ? 'water_logs' : 'ex_logs';
  const row = db.prepare(`SELECT date FROM ${table} WHERE id = ?`).get(id) as { date: string } | undefined;
  return row?.date ?? '';
}

// 同一貼文的同類型未讀通知只保留一則（例如一筆紀錄多張照片評分只算一則），重複事件僅更新時間
// memberId：接收者為營養師時，標記通知來自哪位會員的貼文（0＝自己的紀錄）
// 通知一律 best-effort：呼叫端都是在主要寫入「已提交之後」才通知，
// 通知資料表寫入失敗只記 log、絕不 throw——否則主要操作明明成功卻回 500，
// 前端不更新 revision 基準，使用者重試還會撞 409
export function pushNotification(userId: number, type: NotificationType, target: string, memberId = 0) {
  try {
    const date = notificationDate(target);
    if (!date) return;
    const existing = db
      .prepare('SELECT id FROM notifications WHERE user_id = ? AND type = ? AND target = ? AND member_id = ? AND read = 0')
      .get(userId, type, target, memberId) as { id: number } | undefined;
    if (existing) {
      db.prepare('UPDATE notifications SET created_at = ?, date = ? WHERE id = ?').run(Date.now(), date, existing.id);
    } else {
      db.prepare('INSERT INTO notifications (user_id, type, target, date, member_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        userId,
        type,
        target,
        date,
        memberId,
        Date.now()
      );
    }
  } catch (e) {
    console.error('pushNotification failed (ignored):', e);
  }
}

// 追蹤的會員發布新貼文（飲食／喝水／運動）時，通知所有追蹤者（營養師）。best-effort（見 pushNotification）
export function notifyFollowers(memberId: number, target: string) {
  try {
    const followers = db
      .prepare('SELECT dietitian_id AS id FROM follows WHERE member_id = ?')
      .all(memberId) as { id: number }[];
    for (const f of followers) pushNotification(f.id, 'post', target, memberId);
  } catch (e) {
    console.error('notifyFollowers failed (ignored):', e);
  }
}

// 會員在自己的貼文留言時，通知所有曾在該貼文留言的營養師／管理者（排除留言者本人）。best-effort
export function notifyCommentWatchers(ownerId: number, target: string, authorId: number) {
  try {
    const watchers = db
      .prepare(
        `SELECT DISTINCT c.author_id AS id FROM entry_comments c JOIN users u ON u.id = c.author_id
         WHERE c.user_id = ? AND c.target = ? AND c.author_id != ? AND u.role IN ('dietitian','admin')`
      )
      .all(ownerId, target, authorId) as { id: number }[];
    for (const w of watchers) pushNotification(w.id, 'comment', target, ownerId);
  } catch (e) {
    console.error('notifyCommentWatchers failed (ignored):', e);
  }
}

// 確認留言對象屬於該會員（三種 target 皆查各自資料表的擁有者）
export function commentTargetOwned(ownerId: number, target: string): boolean {
  const id = Number(target.slice(target.indexOf(':') + 1));
  const table = target.startsWith('entry:') ? 'entries' : target.startsWith('water:') ? 'water_logs' : 'ex_logs';
  return !!db.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`).get(id, ownerId);
}

export function deletePhotoRatings(entryId: number, photos?: string[]) {
  if (photos === undefined) {
    db.prepare('DELETE FROM photo_ratings WHERE entry_id = ?').run(entryId);
    return;
  }
  const del = db.prepare('DELETE FROM photo_ratings WHERE entry_id = ? AND photo = ?');
  for (const p of photos) del.run(entryId, p);
}

// ---- 營養師回饋「逐餐必讀」視窗（會員端）----
// 未讀來源三種，全部掛在資料列本身：photo_ratings.unread（照片燈號）、entry_comments.unread
// （營養師在某一餐的留言）、entries.food_unread_at（份量調整）。會員看完視窗後由 markReviewsRead 清除。

export interface ReviewComment {
  id: number;
  body: string;
  createdAt: number;
  author: string;
  role: string; // 作者角色（dietitian／admin），前端顯示對應標籤
}

export interface ReviewItem {
  date: string;
  entry: ReturnType<typeof entryToJson>;
  ratings: Record<string, PhotoRating>; // 只含未讀的燈號
  comments: ReviewComment[]; // 只含未讀的營養師留言（舊→新）
  foodUnreadAt: number; // >0＝有未讀的份量調整（已讀時原值送回比對）
}

// 一次最多顯示幾餐：營養師一口氣回饋很多餐時分批跳，其餘留到下一輪
const REVIEW_MAX_MEALS = 30;

export function listUnreadReviews(userId: number): ReviewItem[] {
  const ratingRows = db
    .prepare(
      `SELECT pr.entry_id, pr.photo, pr.rating FROM photo_ratings pr
       JOIN entries e ON e.id = pr.entry_id
       WHERE pr.unread = 1 AND e.user_id = ?`
    )
    .all(userId) as { entry_id: number; photo: string; rating: PhotoRating }[];
  // 作者名稱：會員檢視，無私人暱稱可言——作者自訂暱稱＞帳號（同 listComments 去掉 alias 的部分）
  const commentRows = db
    .prepare(
      `SELECT c.id, c.target, c.body, c.created_at, u.role, COALESCE(NULLIF(u.nickname, ''), u.username) AS author
       FROM entry_comments c JOIN users u ON u.id = c.author_id
       WHERE c.user_id = ? AND c.unread = 1 AND c.is_ai = 0 AND c.target LIKE 'entry:%'
       ORDER BY c.id`
    )
    .all(userId) as { id: number; target: string; body: string; created_at: number; role: string; author: string }[];
  const adjustRows = db
    .prepare('SELECT id, food_unread_at FROM entries WHERE user_id = ? AND food_unread_at > 0')
    .all(userId) as { id: number; food_unread_at: number }[];

  const ratingsBy = new Map<number, Record<string, PhotoRating>>();
  for (const r of ratingRows) {
    const m = ratingsBy.get(r.entry_id) ?? {};
    m[r.photo] = r.rating;
    ratingsBy.set(r.entry_id, m);
  }
  const commentsBy = new Map<number, ReviewComment[]>();
  for (const c of commentRows) {
    const entryId = Number(c.target.slice('entry:'.length));
    const list = commentsBy.get(entryId) ?? [];
    list.push({ id: c.id, body: c.body, createdAt: c.created_at, author: c.author, role: c.role });
    commentsBy.set(entryId, list);
  }
  const adjustBy = new Map(adjustRows.map((a) => [a.id, a.food_unread_at]));

  const ids = [...new Set([...ratingsBy.keys(), ...commentsBy.keys(), ...adjustBy.keys()])];
  if (!ids.length) return [];
  // 再以擁有者條件取這些餐（留言的 target 只是字串、不是 FK：查不到餐＝孤兒，直接略過）
  const entryRows: (EntryRow & { date: string })[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    entryRows.push(
      ...(db
        .prepare(`SELECT ${ENTRY_COLS}, date FROM entries WHERE user_id = ? AND id IN (${chunk.map(() => '?').join(',')})`)
        .all(userId, ...chunk) as (EntryRow & { date: string })[])
    );
  }

  const mealOrder = (meal: string) => {
    const i = (MEAL_KEYS as readonly string[]).indexOf(meal);
    return i < 0 ? MEAL_KEYS.length : i;
  };
  const items: ReviewItem[] = [];
  for (const row of entryRows) {
    const entry = entryToJson(row);
    // 照片已不在這一餐的評分無從顯示（正常流程刪照片時評分會一併刪除，這裡只是防禦）
    const ratings = Object.fromEntries(Object.entries(ratingsBy.get(row.id) ?? {}).filter(([url]) => entry.photos.includes(url)));
    const comments = commentsBy.get(row.id) ?? [];
    const foodUnreadAt = adjustBy.get(row.id) ?? 0;
    if (!Object.keys(ratings).length && !comments.length && !foodUnreadAt) continue;
    items.push({ date: row.date, entry, ratings, comments, foodUnreadAt });
  }
  items.sort(
    (a, b) => a.date.localeCompare(b.date) || mealOrder(a.entry.meal) - mealOrder(b.entry.meal) || a.entry.id - b.entry.id
  );
  return items.slice(0, REVIEW_MAX_MEALS);
}

export interface ReviewsReadPayload {
  ratings: { entryId: number; photo: string; rating: PhotoRating }[];
  commentIds: number[];
  adjustments: { entryId: number; foodUnreadAt: number }[];
}

// 會員看完必讀視窗：只把「實際顯示過的」標已讀。
// - 每一筆都是條件式 UPDATE，擁有者條件寫在 WHERE 內（fail-closed）：別人的或不存在的 id＝0 筆變更、靜默略過
// - 帶顯示當下的燈號／food_unread_at 比對：翻頁期間營養師換了燈號或又調整一次，不會被誤標已讀
// - 重送冪等（server 已提交但回應遺失時 client 重試）：第二次全部 0 筆變更
// - 同一餐同類型已無剩餘未讀時，對應的鈴鐺通知在同一交易標已讀（看完視窗鈴鐺不再亮著）
// - 不動 entries.revision：已讀標記不是餐的內容，不該讓開著的編輯視窗撞 409
export function markReviewsRead(userId: number, payload: ReviewsReadPayload) {
  db.transaction(() => {
    const touched = { rating: new Set<number>(), comment: new Set<number>(), food: new Set<number>() };

    const markRating = db.prepare(
      `UPDATE photo_ratings SET unread = 0
       WHERE entry_id = ? AND photo = ? AND rating = ? AND unread = 1
         AND entry_id IN (SELECT id FROM entries WHERE user_id = ?)`
    );
    for (const r of payload.ratings) {
      if (markRating.run(r.entryId, r.photo, r.rating, userId).changes) touched.rating.add(r.entryId);
    }

    // 留言所屬的餐由資料列的 target 反查，不信任 client
    const commentTarget = db.prepare(
      `SELECT target FROM entry_comments WHERE id = ? AND user_id = ? AND unread = 1 AND target LIKE 'entry:%'`
    );
    const markComment = db.prepare('UPDATE entry_comments SET unread = 0 WHERE id = ? AND user_id = ? AND unread = 1');
    for (const id of payload.commentIds) {
      const row = commentTarget.get(id, userId) as { target: string } | undefined;
      if (!row) continue;
      markComment.run(id, userId);
      touched.comment.add(Number(row.target.slice('entry:'.length)));
    }

    const markFood = db.prepare('UPDATE entries SET food_unread_at = 0 WHERE id = ? AND user_id = ? AND food_unread_at = ?');
    for (const a of payload.adjustments) {
      if (markFood.run(a.entryId, userId, a.foodUnreadAt).changes) touched.food.add(a.entryId);
    }

    const readNotification = db.prepare(
      'UPDATE notifications SET read = 1 WHERE user_id = ? AND member_id = 0 AND type = ? AND target = ? AND read = 0'
    );
    const ratingLeft = db.prepare('SELECT 1 FROM photo_ratings WHERE entry_id = ? AND unread = 1 LIMIT 1');
    const commentLeft = db.prepare('SELECT 1 FROM entry_comments WHERE user_id = ? AND target = ? AND unread = 1 LIMIT 1');
    const foodLeft = db.prepare('SELECT 1 FROM entries WHERE id = ? AND food_unread_at > 0');
    for (const id of touched.rating) {
      if (!ratingLeft.get(id)) readNotification.run(userId, 'rating', `entry:${id}`);
    }
    for (const id of touched.comment) {
      if (!commentLeft.get(userId, `entry:${id}`)) readNotification.run(userId, 'comment', `entry:${id}`);
    }
    for (const id of touched.food) {
      if (!foodLeft.get(id)) readNotification.run(userId, 'food', `entry:${id}`);
    }
  })();
}

// ---- AI 評價（使用者對某則 AI 產出按讚/倒讚）----

export type AiFeedbackKind = 'comment' | 'daily' | 'ocr_caption' | 'ocr_food';

// 取得使用者對某則 AI 產出的評價（1＝讚、-1＝倒讚、0＝未評價）
export function getAiFeedback(userId: number, kind: AiFeedbackKind, ref: string): number {
  const row = db
    .prepare('SELECT vote FROM ai_feedback WHERE user_id = ? AND kind = ? AND ref = ?')
    .get(userId, kind, ref) as { vote: number } | undefined;
  return row?.vote ?? 0;
}

// 設定評價：vote 為 0 時清除（等同再按一次同一鍵取消）。
// body＝被評價當下的 AI 內容快照（供日後當偏好範例；清除時不需要）。
export function setAiFeedback(userId: number, kind: AiFeedbackKind, ref: string, vote: number, body = '') {
  if (vote === 0) {
    db.prepare('DELETE FROM ai_feedback WHERE user_id = ? AND kind = ? AND ref = ?').run(userId, kind, ref);
    return;
  }
  db.prepare(
    `INSERT INTO ai_feedback (user_id, kind, ref, vote, body, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, kind, ref) DO UPDATE SET vote = excluded.vote, body = excluded.body, created_at = excluded.created_at`
  ).run(userId, kind, ref, vote, body, Date.now());
}

// 取得某則 AI 產出「目前」的內容（供投票時擷取快照）：comment 查留言、daily 查當日總評
export function currentAiBody(userId: number, kind: AiFeedbackKind, ref: string): string {
  if (kind === 'comment') {
    const row = db
      .prepare('SELECT body FROM entry_comments WHERE id = ? AND user_id = ? AND is_ai = 1')
      .get(ref, userId) as { body: string } | undefined;
    return row?.body ?? '';
  }
  const row = db
    .prepare('SELECT body FROM daily_summaries WHERE user_id = ? AND date = ?')
    .get(userId, ref) as { body: string } | undefined;
  return row?.body ?? '';
}

export interface PrefBucket { liked: string[]; disliked: string[] }

function bucketVotes(rows: { vote: number; body: string }[], perSide: number): PrefBucket {
  const liked: string[] = [];
  const disliked: string[] = [];
  for (const r of rows) {
    const bucket = r.vote === 1 ? liked : disliked;
    if (bucket.length < perSide) bucket.push(r.body);
  }
  return { liked, disliked };
}

// 偏好範例：只用「這位使用者自己」的讚/倒讚 body 當範例（混用評語與今日總評兩種 kind）。
// 刻意「不」共用其他使用者的 body：
//   1) comment/daily 的 body 是針對某人飲食/身體數據產生的內容，注入他人 prompt 會造成跨使用者個資外洩；
//   2) ocr_* 的 body 由前端任意提供、且投票只需登入不需 AI 權限，共用等於開放持久化 prompt injection。
// 保留 global 欄位（回空）以維持既有介面。
export function getFeedbackExamples(userId: number): { personal: PrefBucket; global: PrefBucket } {
  const own = db
    .prepare("SELECT vote, body FROM ai_feedback WHERE user_id = ? AND body != '' ORDER BY created_at DESC")
    .all(userId) as { vote: number; body: string }[];
  return { personal: bucketVotes(own, 3), global: { liked: [], disliked: [] } };
}

// ---- AI 今日總評（每人每天一筆，重新產生覆蓋）----

export interface DailySummaryJson {
  body: string;
  model: string;
  createdAt: number;
  feedback: number; // 擁有者對這份總評的評價（1／-1／0）
}

export function getDailySummary(userId: number, date: string): DailySummaryJson | null {
  // 總評與擁有者評價一次 LEFT JOIN 取回（原本分兩查）
  const row = db
    .prepare(
      `SELECT s.body, s.model, s.created_at, COALESCE(f.vote, 0) AS vote
       FROM daily_summaries s
       LEFT JOIN ai_feedback f ON f.user_id = s.user_id AND f.kind = 'daily' AND f.ref = s.date
       WHERE s.user_id = ? AND s.date = ?`
    )
    .get(userId, date) as { body: string; model: string; created_at: number; vote: number } | undefined;
  return row ? { body: row.body, model: row.model, createdAt: row.created_at, feedback: row.vote } : null;
}

export function upsertDailySummary(userId: number, date: string, body: string, model: string) {
  db.prepare(
    `INSERT INTO daily_summaries (user_id, date, body, model, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET body = excluded.body, model = excluded.model, created_at = excluded.created_at`
  ).run(userId, date, body, model, Date.now());
}

export function getDayJson(userId: number, date: string) {
  const row = db
    .prepare('SELECT * FROM days WHERE user_id = ? AND date = ?')
    .get(userId, date) as DayRow | undefined;
  const entryRows = db
    .prepare(`SELECT ${ENTRY_COLS} FROM entries WHERE user_id = ? AND date = ? ORDER BY id`)
    .all(userId, date) as EntryRow[];
  const waterRows = db
    .prepare('SELECT id, ml, time FROM water_logs WHERE user_id = ? AND date = ? ORDER BY CASE WHEN time = ? THEN 1 ELSE 0 END, time, id')
    .all(userId, date, '') as WaterLogRow[];
  const exRows = db
    .prepare('SELECT id, min, desc, time FROM ex_logs WHERE user_id = ? AND date = ? ORDER BY CASE WHEN time = ? THEN 1 ELSE 0 END, time, id')
    .all(userId, date, '') as ExLogRow[];

  // 當日所有照片評分一次取回（原本每筆 entry 各查一次）
  const ratingsByEntry = new Map<number, Record<string, PhotoRating>>();
  if (entryRows.length) {
    const ratingRows = db
      .prepare(
        `SELECT pr.entry_id, pr.photo, pr.rating
         FROM photo_ratings pr
         JOIN entries e ON e.id = pr.entry_id
         WHERE e.user_id = ? AND e.date = ?`
      )
      .all(userId, date) as { entry_id: number; photo: string; rating: PhotoRating }[];
    for (const r of ratingRows) {
      const m = ratingsByEntry.get(r.entry_id) ?? {};
      m[r.photo] = r.rating;
      ratingsByEntry.set(r.entry_id, m);
    }
  }

  // 當日所有留言數一次 GROUP BY 取回（原本每筆紀錄各查一次且掃全表）；
  // key 是帶前綴的 target 字串（entry:12 / water:12 是不同目標）。空集合不組 IN ()。
  const commentCounts = new Map<string, number>();
  const targets = [
    ...entryRows.map((e) => `entry:${e.id}`),
    ...waterRows.map((w) => `water:${w.id}`),
    ...exRows.map((x) => `ex:${x.id}`),
  ];
  // SQLite bind 參數上限 32766，單日紀錄數沒有硬上限，分批每 500 筆查一次保險；
  // 一般每日資料量仍只會有一次查詢
  for (let i = 0; i < targets.length; i += 500) {
    const batch = targets.slice(i, i + 500);
    const countRows = db
      .prepare(
        `SELECT target, COUNT(*) AS c FROM entry_comments
         WHERE user_id = ? AND target IN (${batch.map(() => '?').join(', ')})
         GROUP BY target`
      )
      .all(userId, ...batch) as { target: string; c: number }[];
    for (const r of countRows) commentCounts.set(r.target, r.c);
  }

  // 這一天適用的體重＝當天（含）以前最近一次量測：今日攝取熱量卡的 TDEE 目標據此計算，
  // 之後記錄新體重只影響「記錄當天含以後」的目標，過去日期維持當時的體重
  const weightRow = db
    .prepare(`SELECT date, body_weight FROM days WHERE user_id = ? AND date <= ? AND body_weight != '' ORDER BY date DESC LIMIT 1`)
    .get(userId, date) as { date: string; body_weight: string } | undefined;
  const weightVal = weightRow ? parseFloat(weightRow.body_weight) : NaN;

  const entries = entryRows.map((e) => ({
    ...entryToJson(e),
    ratings: ratingsByEntry.get(e.id) ?? {},
    commentCount: commentCounts.get(`entry:${e.id}`) ?? 0,
  }));
  const waterLogs = waterRows.map((w) => ({ ...w, commentCount: commentCounts.get(`water:${w.id}`) ?? 0 }));
  const exLogs = exRows.map((x) => ({ ...x, commentCount: commentCounts.get(`ex:${x.id}`) ?? 0 }));
  return {
    // 舊版前端相容（新版已不使用；ex 固定 0 避免舊 bundle 讀取時炸掉）
    commentCounts: { ex: 0 },
    water: row?.water ?? 0,
    waterTime: row?.water_time ?? '',
    waterLogs,
    // ex / exTime 為快取（總分鐘／敘述串接／最後時間），供舊版前端與月曆亮燈；新版前端請用 exLogs
    ex: { min: row?.ex_min ?? '', desc: row?.ex_desc ?? '' },
    exTime: row?.ex_time ?? '',
    exLogs,
    body: {
      weight: row?.body_weight ?? '',
      fat: row?.body_fat ?? '',
      waist: row?.body_waist ?? '',
      muscle: row?.body_muscle ?? '',
      fatkg: row?.body_fatkg ?? '',
      musclepct: row?.body_musclepct ?? '',
    },
    bodyTime: row?.body_time ?? '',
    // 這一天適用的體重（當天含以前最近一次；null＝這天之前沒有任何體重紀錄）
    weightAt: weightRow && isFinite(weightVal) ? { date: weightRow.date, value: weightVal } : null,
    entries,
    aiSummary: getDailySummary(userId, date),
  };
}

export function entryHasData(e: {
  desc: string;
  photos: string[];
  food: Food;
  photoCustoms: Record<string, CustomItem[]>;
  items: EntryItem[];
}) {
  return !!(
    e.desc ||
    e.photos.length ||
    Object.values(e.food).some((v) => v > 0) ||
    entryAllCustoms(e).length
  );
}

export function ensureDayRow(userId: number, date: string) {
  db.prepare('INSERT OR IGNORE INTO days (user_id, date) VALUES (?, ?)').run(userId, date);
}

// 有紀錄的日期集合（週曆／月曆亮燈），供本人與營養師檢視共用
export function getMarkedDates(userId: number, from: string, to: string): string[] {
  const dates = new Set<string>();
  const dayRows = db
    .prepare('SELECT * FROM days WHERE user_id = ? AND date >= ? AND date <= ?')
    .all(userId, from, to) as (DayRow & { date: string })[];
  for (const r of dayRows) {
    const hasBody = [r.body_weight, r.body_fat, r.body_waist, r.body_muscle, r.body_fatkg, r.body_musclepct].some((v) => v !== '');
    const hasEx = (r.ex_min && +r.ex_min > 0) || !!r.ex_desc;
    if (r.water > 0 || hasEx || hasBody) dates.add(r.date);
  }
  const entryRows = db
    .prepare('SELECT date, desc, photos, food, photo_customs, items FROM entries WHERE user_id = ? AND date >= ? AND date <= ?')
    .all(userId, from, to) as (EntryRow & { date: string })[];
  for (const r of entryRows) {
    if (!dates.has(r.date) && entryHasData(entryToJson(r))) dates.add(r.date);
  }
  return [...dates].sort();
}

// 刪除會員時清掉其所有資料與照片檔。
// 照片檔必須等 DB 交易成功後才刪（同 entries PATCH 的原則）：
// 若交易因任何原因失敗（例如漏刪某張 REFERENCES users 的表觸發 FK constraint），
// 先刪檔會造成「會員還在、照片已毀」的不可回復狀態。
export function deleteUserData(userId: number) {
  const photoRows = db.prepare('SELECT photos FROM entries WHERE user_id = ?').all(userId) as { photos: string }[];
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM photo_ratings WHERE entry_id IN (SELECT id FROM entries WHERE user_id = ?)').run(userId);
    db.prepare('DELETE FROM notifications WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM member_aliases WHERE member_id = ? OR dietitian_id = ?').run(userId, userId);
    db.prepare('DELETE FROM follows WHERE member_id = ? OR dietitian_id = ?').run(userId, userId);
    db.prepare('DELETE FROM entry_comments WHERE user_id = ? OR author_id = ?').run(userId, userId);
    db.prepare('DELETE FROM entries WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM water_logs WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM ex_logs WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM days WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM goal_periods WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM daily_summaries WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM body_ai_comments WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM ai_feedback WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM kb_votes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });
  tx();
  for (const r of photoRows) parsePhotos(r.photos).forEach(unlinkPhoto);
}
