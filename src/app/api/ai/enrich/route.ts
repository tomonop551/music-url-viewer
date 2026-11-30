import { NextResponse } from "next/server";
import { z } from "zod";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  getD1Binding,
  getMusicRows,
  getAiTagFingerprints,
  upsertAiTags,
  incrementAiBudget,
} from "@/lib/catalog/d1";
import {
  buildEnrichPrompt,
  enrichFingerprint,
  pickEnrichTargets,
  aiTagsSchema,
} from "@/lib/ai/enrich";
import { callOpenRouter } from "@/lib/ai/openrouter";
import { checkDailyLimit } from "@/lib/ai/budget";

export const runtime = "nodejs";

// 1 日の AI 呼び出し上限（無料枠の消費を固定する）。1 リクエスト = 1 回と数える。
const DAILY_LIMIT = 10;

type EnrichResult =
  { message_id: string; ok: true } | { message_id: string; ok: false; error: string };

const bodySchema = z.object({
  // 1 回の実行で処理する件数の上限（opt-in の手動実行。勝手に全部を回さない）
  limit: z.number().int().min(1).max(50).default(10),
});

const responseSchema = {
  type: "object",
  properties: {
    artist: { type: "string", description: "アーティスト名（推定で良い）" },
    genres: { type: "array", items: { type: "string" }, description: "ジャンル（最大 5 件）" },
    moods: { type: "array", items: { type: "string" }, description: "雰囲気（最大 5 件）" },
    languages: {
      type: "array",
      items: { type: "string" },
      description: "歌詞の言語（ja / en など）",
    },
    era: { type: "string", description: "年代（例: 2020s）" },
    ai_dopamine: { type: "number", description: "0〜10 の中毒性の推定" },
  },
  required: ["artist", "genres", "moods", "languages", "era", "ai_dopamine"],
  additionalProperties: false,
} as const;

export async function POST(request: Request) {
  const { env } = getCloudflareContext();
  const db = getD1Binding(env);
  if (!db) {
    return NextResponse.json({ error: "D1 に接続できません" }, { status: 503 });
  }

  // 実行の前に当日回数を加算し、上限に達していたら拒否する。
  // 加算を先にするのは、同時リクエストでも上限を超えて実行させないため
  // （拒否された分はカウンタに残るが、日付が変われば数え直す）。
  // 日付は JST 固定（Workers は UTC のため、そのままの toISOString では日本の「今日」とずれる）。
  const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const count = await incrementAiBudget(db, nowJst);
  const budget = checkDailyLimit({ count, limit: DAILY_LIMIT });
  if (!budget.allowed) {
    return NextResponse.json(
      { error: `本日の AI 呼び出しは上限（${DAILY_LIMIT} 回）に達しました` },
      { status: 429 },
    );
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  const model = process.env.OPENROUTER_MODEL;
  if (!apiKey || !model) {
    return NextResponse.json({ error: "AI の設定がありません" }, { status: 503 });
  }

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    // 空でも許容（limit の既定値で動く）
  }
  const parsed = bodySchema.safeParse(body);
  const limit = parsed.success ? parsed.data.limit : 10;

  // 全行の読み出しが throw しても 500 にはしない。この時点で消費した予算カウントは
  // 戻らないため、0 件＋理由を 200 で返して呼び出し側に成否を判れせる。
  const allRows = await getMusicRows(db).catch(() => undefined);
  if (allRows === undefined) {
    return NextResponse.json({
      processed: 0,
      ok: 0,
      results: [],
      error: "カタログの読み込みに失敗しました",
    });
  }

  // 保存済み指紋の読み出し失敗は「未タグ」扱いで継続する（fail-open）。ここが 500 になると
  // tags テーブルを持たない環境で濃縮が一切回せなくなる。指紋が読めない回は再濃縮が
  // 増えるだけなので、予算の浪费より実行の保証を取る。
  const savedFingerprints = await getAiTagFingerprints(db).catch(() => new Map<string, string>());
  const targets = (await pickEnrichTargets(allRows, savedFingerprints)).slice(0, limit);

  // 対象 0 件はエラーではないが、既存の 200 + processed: 0 + 理由 の形式に合わせる（#125）。
  // 予算は実行前に 1 回計上済みなので、この回も 1 リクエスト = 1 計上の変化はない。
  if (targets.length === 0) {
    return NextResponse.json({
      processed: 0,
      ok: 0,
      results: [],
      error: "濃縮対象がありません（全行タグ済みで入力不変、またはタイトルのある行が無い）",
    });
  }

  const results: EnrichResult[] = [];
  for (const row of targets) {
    const prompt = buildEnrichPrompt(row);
    const fingerprint = await enrichFingerprint(row);

    const res = await callOpenRouter(
      { apiKey, model, prompt },
      "catalog_tags",
      responseSchema,
      aiTagsSchema,
    );
    if (!res.ok) {
      results.push({ message_id: row.message_id, ok: false, error: res.error });
      continue;
    }

    // 書き込みの D1 例外で行ごと {ok:false, error} に折り込む。ここで throw して
    // 全体 500 にすると、この回で成功した行の書き込みと AI コストがまとめて無駄に
    // なる（再実行は先頭から組み直されるため）。
    const stored = await upsertAiTags(db, {
      message_id: row.message_id,
      ...res.data,
      model,
      created_at: new Date().toISOString(),
      input_fingerprint: fingerprint,
    }).then(
      () => true,
      () => false,
    );
    results.push(
      stored
        ? { message_id: row.message_id, ok: true }
        : { message_id: row.message_id, ok: false, error: "タグの保存に失敗しました" },
    );
  }

  const okCount = results.filter((r) => r.ok).length;
  return NextResponse.json({ processed: results.length, ok: okCount, results });
}
