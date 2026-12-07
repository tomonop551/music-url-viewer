import { z } from "zod";

// AI の推定値の境界。score()（catalog.ts）と同じく、範囲外・不正値は「未評価」に倒す。
// 値が壊れた 1 行のせいで曲ごと落ちるのを避けるため。
const optionalStringArray = z
  .unknown()
  .transform((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []))
  .optional();

const optionalDopamine = z
  .unknown()
  .transform((v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10 ? v : undefined,
  )
  .optional();

export const aiTagsSchema = z.object({
  artist: z
    .unknown()
    .transform((v) =>
      typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 200) : undefined,
    )
    .optional(),
  genres: optionalStringArray,
  moods: optionalStringArray,
  languages: optionalStringArray,
  era: z
    .unknown()
    .transform((v) =>
      typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 40) : undefined,
    )
    .optional(),
  ai_dopamine: optionalDopamine,
});

// 提案（#24）の応答。message_id と reason の配列。候補外の id は route 側で落とす。
export const suggestionsSchema = z.object({
  recommendations: z
    .array(
      z.object({
        message_id: z.string(),
        reason: z.string().optional().default(""),
      }),
    )
    .optional(),
});

// 入力は title のみ。URL のクエリ（トラッキングパラメータ）や本文は AI に渡さない。
export function buildEnrichPrompt(record: { title?: string }): string {
  return [
    "次の曲について、アーティスト名・ジャンル・雰囲気・言語・年代・0〜10 の中毒性を推定してください。",
    "JSON 形式で返してください。",
    "",
    `曲名: ${record.title ?? ""}`,
  ].join("\n");
}

// 濃縮入力の指紋（#125）。アップロード時の保存（route の upsertAiTags）とスキップ判定が
// 同じ式を使うため、この 1 箇所に置く（式がずれると指紋が永久に一致せず全行が毎回再濃縮される）。
// node:crypto でなく Web Crypto: Workers 環境で node:crypto に依存できる保証が無い
// （src/proxy.ts の同じ制約。crypto.subtle は Workers/Node 双方で使える）。
export async function enrichFingerprint(record: {
  url: string;
  title?: string | null;
}): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${record.url}\n${record.title ?? ""}`),
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// 濃縮対象は title のある行のうち、未タグまたは入力（url+title）が変わった行だけ。
// title 無しでは推定の材料が無いため。tags は message_id → 保存済み input_fingerprint
// （music_ai_tags の全指紋）。指紋が一致する行は AI を呼んでも同じ結果になるため再濃縮せず、
// 予算を新規・変更行へ回す（#125）。行の型は呼び出し側が持つ形をそのまま維持する。
export async function pickEnrichTargets<
  Row extends { message_id: string; url: string; title?: string | null },
>(rows: Row[], tags: Map<string, string>): Promise<(Row & { title: string })[]> {
  const judged = await Promise.all(
    rows
      .filter(
        (r): r is Row & { title: string } => typeof r.title === "string" && r.title.trim() !== "",
      )
      .map(async (r) => ({
        row: r,
        changed: tags.get(r.message_id) !== (await enrichFingerprint(r)),
      })),
  );
  return judged.filter((j) => j.changed).map((j) => j.row);
}
