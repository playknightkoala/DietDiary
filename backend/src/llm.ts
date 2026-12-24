import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { UPLOAD_DIR, stripJpegExif } from './helpers.js';

// 影像解碼器白名單（libvips 全域設定）：本專案只會處理 JPEG（餐點照片）與 JPEG/PNG/WebP（InBody 報告），
// 其餘格式（HEIF/AVIF、SVG、GIF、TIFF…）一律不解碼。sharp 會依內容自動判斷格式，不看副檔名，
// 少開一個解碼器就少一個第三方函式庫（libheif、librsvg…）的弱點曝露面
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpegBuffer', 'VipsForeignLoadPngBuffer', 'VipsForeignLoadWebpBuffer'] });

// 對接 eland LLM Gateway（LiteLLM，OpenAI 相容）。Token 只存在後端，絕不外流到前端。
// 需要的環境變數：
//   LLM_TOKEN        （必填）呼叫 gateway 的 Bearer token
//   LLM_BASE_URL     （選填）預設 https://eigw.elandai.cloud
//   LLM_CHAT_URL     （選填）完整的 chat completions 端點，未設定時由 BASE_URL 推導
//   LLM_OCR_MODEL    （選填）記錄餐點時判斷單張照片份數＋寫敘述用的「視覺」模型，預設 gemma-4-31b
//                    （唯一的看圖模型：e4b 看圖品質不佳且僅能讀一張，不作視覺備援；
//                     31b 偶爾整批 500（間歇性），OCR 失敗時回報稍後再試）
//   LLM_COMMENT_MODEL（選填）純文字 AI 評語用的模型，預設 gemma-4-12b
const LLM_TOKEN = (process.env.LLM_TOKEN || '').trim();
const BASE_URL = (process.env.LLM_BASE_URL || 'https://eigw.elandai.cloud').replace(/\/$/, '');
const CHAT_URL = process.env.LLM_CHAT_URL || `${BASE_URL}/v1/chat/completions`;

// 記錄餐點時看單張照片（判份數＋寫敘述）用的視覺模型——唯一會看圖的模型，沒有視覺備援
// （e4b 看圖品質不佳且僅能讀一張圖，只作純文字評語的備援使用）
export const OCR_MODEL = process.env.LLM_OCR_MODEL || 'gemma-4-31b';
// 純文字評語用的模型；主模型（12b）壞掉時自動退回備援（e4b，純文字）
export const COMMENT_MODEL = process.env.LLM_COMMENT_MODEL || 'gemma-4-12b';
export const COMMENT_FALLBACK_MODEL = process.env.LLM_COMMENT_FALLBACK_MODEL || 'gemma-4-e4b';

// 註：AI 評語已改為純文字（不附照片），視覺模型只剩「記錄餐點時判斷單張照片份數＋寫敘述」用。
export function aiConfigured(): boolean {
  return !!LLM_TOKEN;
}

// ---- 共用菜色知識庫（embedding 參考）總開關 ----
// AI_KB_ENABLED＝總開關（預設關）；AI_EMBED_URL＝外部 embedding 服務位址（文字/圖片向量）。
// 記憶體吃緊或服務未就緒時保持關閉：知識庫完全不介入，OCR／評語／總評照舊運作。
export const KB_ENABLED = /^(1|true|yes|on)$/i.test((process.env.AI_KB_ENABLED || '').trim());
export const EMBED_URL = (process.env.AI_EMBED_URL || '').replace(/\/$/, '');
// 兩者皆備妥才視為啟用（缺 URL 一律當關閉，避免半殘狀態）
export function kbActive(): boolean {
  return KB_ENABLED && !!EMBED_URL;
}

// OpenAI 相容的訊息內容：純文字或（文字＋圖片）陣列
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  // 要求回傳 JSON 物件（gateway 支援時）；不支援時仍會靠提示詞約束
  json?: boolean;
}

// gateway 對「整個請求」的圖片總量有上限（實測 base64 約 10 萬字元、原始檔總計約 75KB，超過整個請求 500；
// 單張或多張都算在同一個總量內）。送給視覺模型前把照片縮小重壓到預算以內。
export const MAX_IMAGES_TOTAL_BYTES = Math.max(20_000, Number(process.env.LLM_MAX_IMAGE_BYTES) || 68_000);

async function shrinkJpeg(buf: Buffer, maxBytes: number): Promise<Buffer> {
  let out = buf;
  for (const { size, quality } of [
    { size: 640, quality: 75 },
    { size: 640, quality: 60 },
    { size: 512, quality: 60 },
    { size: 384, quality: 55 },
    { size: 320, quality: 50 },
    { size: 256, quality: 50 },
    { size: 192, quality: 45 },
  ]) {
    out = await sharp(buf)
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
    if (out.length <= maxBytes) return out;
  }
  return out; // 極端情況仍超標：回傳最小版本，交由上層總量檢查捨去
}

// 讀取 uploads 內的照片，處理成可安全送給視覺模型的 JPEG buffer：
// 1) 去除 EXIF（gateway 解析帶 EXIF 的 JPEG 會 500）；2) 超過 maxBytes 則縮小重壓（涵蓋既有舊照片）
export async function photoBufferForLlm(photoUrl: string, maxBytes: number): Promise<Buffer | null> {
  if (!photoUrl.startsWith('/uploads/')) return null;
  const file = path.join(UPLOAD_DIR, path.basename(photoUrl));
  try {
    let buf = stripJpegExif(fs.readFileSync(file));
    if (buf.length > maxBytes) buf = await shrinkJpeg(buf, maxBytes);
    return buf;
  } catch {
    return null;
  }
}

export function bufferDataUri(buf: Buffer): string {
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

// 文件照片（InBody 報告等）專用：轉灰階、優先保留解析度再降品質——
// 報告上的數字比餐點照片細小得多，同樣的位元組預算下灰階＋高解析度的可讀性最好
export async function documentDataUri(input: Buffer, maxBytes = MAX_IMAGES_TOTAL_BYTES): Promise<string | null> {
  try {
    for (const { size, quality } of [
      { size: 1100, quality: 55 },
      { size: 1000, quality: 50 },
      { size: 900, quality: 50 },
      { size: 800, quality: 48 },
      { size: 700, quality: 45 },
      { size: 640, quality: 45 },
      { size: 512, quality: 42 },
    ]) {
      const out = await sharp(input)
        .rotate() // 依 EXIF 方向轉正後再去除中繼資料（sharp 輸出不帶 EXIF）
        .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
        .grayscale()
        .jpeg({ quality })
        .toBuffer();
      if (out.length <= maxBytes) return bufferDataUri(out);
    }
    return null; // 極端情況壓不進預算：放棄，讓呼叫端回報
  } catch {
    return null; // 不是可解析的圖片
  }
}

// 單張照片版（OCR 用）：整個請求只有這一張，可用完整總量預算
export async function photoDataUri(photoUrl: string): Promise<string | null> {
  const buf = await photoBufferForLlm(photoUrl, MAX_IMAGES_TOTAL_BYTES);
  return buf ? bufferDataUri(buf) : null;
}

export function imagePart(dataUri: string): ContentPart {
  return { type: 'image_url', image_url: { url: dataUri } };
}
export function textPart(text: string): ContentPart {
  return { type: 'text', text };
}

// 單次模型呼叫的逾時（毫秒）。主模型卡住時要留時間換備援：
// 兩段嘗試合計需小於 nginx 對 /api/ai/ 的 proxy_read_timeout（150s），預設 45s×2＝90s。
const TIMEOUT_MS = Math.max(5_000, Number(process.env.LLM_TIMEOUT_MS) || 45_000);

// 呼叫 gateway 取得單一回覆文字；逾時、非 2xx 或格式異常皆丟出錯誤（由呼叫端轉成 502/503）
export async function chat(opts: ChatOptions): Promise<string> {
  if (!aiConfigured()) throw new Error('AI 服務尚未設定');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_TOKEN}`,
      },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.4,
        max_tokens: opts.maxTokens ?? 800,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`LLM gateway ${res.status}: ${detail.slice(0, 300)}`);
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('LLM 回覆為空');
    return text.trim();
  } finally {
    clearTimeout(timeout);
  }
}

// 從模型回覆中抽出第一個 JSON 物件（容忍 ```json 圍欄或前後多餘文字）
export function extractJson<T = unknown>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) throw new Error('LLM 未回傳 JSON');
  return JSON.parse(raw.slice(start, end + 1)) as T;
}
