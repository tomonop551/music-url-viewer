// カタログ境界。D1 から読んだ行の検証と、URL の表示用正規化を担う。
import { z } from "zod";
import type { MusicUrlRecord } from "@/types/music";

// 0–10 の有限数だけを嗜好性として通す。boolean・範囲外・NaN は「未評価」に倒す。
// ここで null に寄せるのは、値が壊れた 1 行のせいで曲ごと一覧から消えるのを避けるため。
export function score(value: unknown): number | null {
  if (typeof value === "boolean" || typeof value !== "number" || !Number.isFinite(value))
    return null;
  return value >= 0 && value <= 10 ? value : null;
}

// D1 の all<T>() は型アサーションで中身を検証しないため、信頼の起点をこのスキーマに置く。
// 空文字・null は「未取得」に寄せる（表示側は値の有無だけで判断できる）。
const optionalText = z
  .string()
  .nullish()
  .transform((v) => v || undefined)
  .optional();

// 配列列（genres 等）は D1 では JSON 文字列、フィクスチャでは配列のまま来る。どちらも
// 同じ形に寄せるのは、表示側に「ソースごとの読み分け」を持ち込まないため。
// 壊れた値は行ごと落とさず「未取得」に倒す（1 行の破損で一覧を失わない）。
export function parseTagList(raw: unknown): string[] | undefined {
  const values = typeof raw === "string" ? parseJson(raw) : raw;
  if (!Array.isArray(values)) return undefined;
  const tags = values.filter((value): value is string => typeof value === "string" && value !== "");
  return tags.length > 0 ? tags : undefined;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const tagList = z
  .unknown()
  .transform((raw) => parseTagList(raw))
  .optional();

export const musicRowSchema = z.object({
  message_id: z.string().min(1),
  url: z.string().min(1),
  timestamp: z.string().min(1),
  title: optionalText,
  // 0–10 の有限数以外は「未評価」に倒す。値が壊れた 1 行のせいで曲ごと消えるのを避ける。
  dopamine: z
    .unknown()
    .transform((v) => score(v) ?? undefined)
    .optional(),
  // AI タグ（music_ai_tags を LEFT JOIN で取る）。未付与の行では undefined。
  artist: optionalText,
  genres: tagList,
  moods: tagList,
});

export type MusicRow = z.infer<typeof musicRowSchema>;

const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "open.spotify.com",
  "music.apple.com",
]);

// https + ホワイトリストホスト以外は拒否（SSRF 予防）。youtube 系は watch?v=<id> へ正規化。
export function canonicalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const u = URL.parse(value);
  if (u === null) return null;
  if (u.protocol !== "https:" || !HOSTS.has(u.hostname) || u.username !== "" || u.password !== "") {
    return null;
  }
  if (u.hostname === "youtu.be") {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(u.pathname.replace(/^\/+/, ""))}`;
  }
  if (
    u.hostname === "youtube.com" ||
    u.hostname === "www.youtube.com" ||
    u.hostname === "music.youtube.com"
  ) {
    const video = u.searchParams.get("v");
    if (video) return `https://www.youtube.com/watch?v=${encodeURIComponent(video)}`;
  }
  return u.origin + u.pathname;
}

// 形の合わない行はその行だけ落とす。1 行の破損で一覧全体を失わないため。
// 落としたことはログに残す（黙って欠けると「データが消えた」と誤解される）。
export function parseMusicRows(values: unknown[]): MusicRow[] {
  const rows = values.flatMap((value) => {
    const parsed = musicRowSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  const dropped = values.length - rows.length;
  if (dropped > 0) console.warn(`[catalog] music_catalog の ${dropped} 行を検証で除外しました`);
  return rows;
}

// MusicRow を表示用の MusicUrlRecord へ写す。title / dopamine / AI タグは未取得のときだけ欠かせる。
export function toRecord(row: MusicRow): MusicUrlRecord {
  return {
    message_id: row.message_id,
    url: row.url,
    timestamp: row.timestamp,
    ...(row.title ? { title: row.title } : {}),
    ...(row.dopamine !== undefined ? { dopamine: row.dopamine } : {}),
    ...(row.artist ? { artist: row.artist } : {}),
    ...(row.genres ? { genres: row.genres } : {}),
    ...(row.moods ? { moods: row.moods } : {}),
  };
}
