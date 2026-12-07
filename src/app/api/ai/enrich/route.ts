import { NextResponse } from "next/server";
import { z } from "zod";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  getD1Binding,
  getMusicRows,
  upsertAiTags,
  getAiBudgetCount,
  reserveAiBudget,
  type D1Database,
} from "@/lib/catalog/d1";
import type { MusicRow } from "@/lib/catalog/catalog";
import { buildEnrichPrompt, pickEnrichTargets, aiTagsSchema } from "@/lib/ai/enrich";
import { callOpenRouter } from "@/lib/ai/openrouter";
import { checkDailyLimit } from "@/lib/ai/budget";
import { createHash } from "node:crypto";

export const runtime = "nodejs";

// 1 日のモデル呼び出し上限（無料枠の消費を固定する）。1 件のタグ付け = 1 回と数える
// （以前は「1 リクエスト = 1 回」だったため、limit 件動かしても 1 回としか数えていなかった）。
const DAILY_LIMIT = 10;

// 同時に投げるモデル呼び出しの数。逐次だと「件数 × 1 件あたりの上限」まで伸びて
// Cloudflare の HTTP リクエスト上限（約 100 秒）に届く。少数並列にして壁時間を縮める。
const CONCURRENCY = 5;

// 1 件あたりの応答待ちの上限（ms）。フリーモデルは応答が遅いため既定は 30 秒。
const DEFAULT_TIMEOUT_MS = 30_000;

// limit の既定値。件数を増やすほど 1 リクエストの壁時間が伸びるため、既定は控えめにし、
// 上限の 50 は明示指定したときだけ使う。
const DEFAULT_LIMIT = 5;

type EnrichResult =
  { message_id: string; ok: true } | { message_id: string; ok: false; error: string };

const bodySchema = z.object({
  // 1 回の実行で処理する件数の上限（opt-in の手動実行。勝手に全部を回さない）
  limit: z.number().int().min(1).max(50).default(DEFAULT_LIMIT),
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

  const apiKey = process.env.OPENROUTER_API_KEY;
  const model = process.env.OPENROUTER_MODEL;
  if (!apiKey || !model) {
    return NextResponse.json({ error: "AI の設定がありません" }, { status: 503 });
  }
  const timeoutMs = readTimeoutMs(process.env.OPENROUTER_TIMEOUT_MS);

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    // 空でも許容（limit の既定値で動く）
  }
  const parsed = bodySchema.safeParse(body);
  const limit = parsed.success ? parsed.data.limit : DEFAULT_LIMIT;

  // 日付は JST 固定（Workers は UTC のため、そのままの toISOString では日本の「今日」とずれる）。
  const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const limitExceeded = () =>
    NextResponse.json(
      { error: `本日の AI 呼び出しは上限（${DAILY_LIMIT} 回）に達しました` },
      { status: 429 },
    );

  // 枠が尽きていればカタログを読む前に返す（全件 SELECT を無駄に走らせない）。
  const remaining = checkDailyLimit({
    count: await getAiBudgetCount(db, nowJst),
    limit: DAILY_LIMIT,
  }).remaining;
  if (remaining === 0) return limitExceeded();

  // 全行の読み出しが throw しても 500 にはしない。予算はまだ確保していないため消費は無く、
  // 0 件＋理由を 200 で返して呼び出し側に成否を判れせる。
  const allRows = await getMusicRows(db).catch(() => undefined);
  if (allRows === undefined) {
    return NextResponse.json({
      processed: 0,
      ok: 0,
      deferred: 0,
      results: [],
      error: "カタログの読み込みに失敗しました",
    });
  }

  // 残り枠で今回は動かせる件数までに絞る（あふれた分は次回以降に回す）。
  const targets = pickEnrichTargets(allRows).slice(0, limit);
  const batch = targets.slice(0, remaining);
  if (batch.length === 0) {
    return NextResponse.json({ processed: 0, ok: 0, deferred: 0, results: [] });
  }

  // 予算は「モデル呼び出し 1 回 = 1 カウント」。実行後に加算すると同時リクエストで上限を
  // 超えるため、動かす件数分を先に確保する（条件付き UPSERT なので判定と加算が原子的）。
  // 残り枠の取得から加算までの間に別リクエストが枠を埋めた場合も、null で上限超過になる。
  if ((await reserveAiBudget(db, nowJst, batch.length, DAILY_LIMIT)) === null) {
    return limitExceeded();
  }

  const results = await mapWithConcurrency(batch, CONCURRENCY, (row) =>
    enrichOne(db, row, { apiKey, model, timeoutMs }),
  );

  return NextResponse.json({
    processed: results.length,
    ok: results.filter((result) => result.ok).length,
    deferred: targets.length - batch.length,
    results,
  });
}

// 1 件のモデル呼び出しと保存。行単位の失敗は {ok:false} に折り込み、他の行の結果を失わせない
// （ここで throw して全体 500 にすると、この回で成功した行の書き込みと AI コストが無駄になる）。
async function enrichOne(
  db: D1Database,
  row: MusicRow & { title: string },
  opts: { apiKey: string; model: string; timeoutMs: number },
): Promise<EnrichResult> {
  const res = await callOpenRouter(
    { ...opts, prompt: buildEnrichPrompt(row) },
    "catalog_tags",
    responseSchema,
    aiTagsSchema,
  );
  if (!res.ok) {
    return { message_id: row.message_id, ok: false, error: res.error };
  }

  const stored = await upsertAiTags(db, {
    message_id: row.message_id,
    ...res.data,
    model: opts.model,
    created_at: new Date().toISOString(),
    input_fingerprint: createHash("sha256").update(`${row.url}\n${row.title}`).digest("hex"),
  }).then(
    () => true,
    () => false,
  );

  return stored
    ? { message_id: row.message_id, ok: true }
    : { message_id: row.message_id, ok: false, error: "タグの保存に失敗しました" };
}

// items を同時 concurrency 件ずつ処理し、入力順に並べた結果を返す。並列にすると完了順が
// 毎回変わるため、結果は添字で戻してレスポンスの順序を安定させる。
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// 1 件あたりの応答待ちの上限。未設定・数値でない場合は既定値。設定しても既定値よりは
// 伸ばさない（伸ばすと Workers のリクエスト上限に近づき、524 の原因に戻る）。
function readTimeoutMs(raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(value, DEFAULT_TIMEOUT_MS);
}
