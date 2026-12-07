// enrich route の部分失敗・並列実行・予算計上。D1 を偽バインディングで回し、OpenRouter は
// 外部境界としてモックする（route のオーケストレーションだけを検証し、AI 実応答は
// openrouter テスト側が担保）。予算は偽 D1 に当日回数を持たせ、モデル呼び出し 1 回 =
// 1 カウントで増えることを確かめる。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type EnrichCall = {
  apiKey: string;
  model: string;
  prompt: string;
  timeoutMs?: number;
};

const mocks = vi.hoisted(() => ({
  callOpenRouter:
    vi.fn<
      (opts: EnrichCall) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
    >(),
  env: { DB: undefined as unknown },
}));

// getCloudflareContext は実行環境の境界なので置き換える（DB の中は偽 D1 で回す）。
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: mocks.env }),
}));
// OpenRouter は外部 API。route のオーケストレーション（部分失敗の折り込み・並列度）だけを検証する。
vi.mock("@/lib/ai/openrouter", () => ({
  callOpenRouter: (opts: EnrichCall) => mocks.callOpenRouter(opts),
}));

import { POST } from "./route";
import type { D1Database, D1PreparedStatement } from "@/lib/catalog/d1";

// music_catalog の SELECT・music_ai_budget の加算・music_ai_tags の UPSERT を SQL で判別する偽 D1。
// 予算は当日回数を保持し、reserveAiBudget の条件付き加算（合計が上限を超えたら加算しない）と
// 同じ判定をする。failOn で任意の段階（読み出し / 特定行の書き込み）に例外を混ぜられる。
function fakeDb(
  options: {
    rows?: unknown[];
    failSelect?: boolean;
    failUpsertFor?: string;
    usedBudget?: number;
  } = {},
) {
  const upserted: unknown[][] = [];
  const budget = { count: options.usedBudget ?? 0 };
  const statement = (sql: string, params: unknown[]): D1PreparedStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      if (sql.includes("SELECT count FROM music_ai_budget")) return { count: budget.count } as T;
      if (sql.includes("excluded.count")) {
        const amount = Number(params[1]);
        const limit = Number(params[2]);
        if (budget.count + amount > limit) return null;
        budget.count += amount;
        return { count: budget.count } as T;
      }
      return null;
    },
    all: async <T>() => {
      if (options.failSelect) throw new Error("D1_ERROR: too many SQL variables");
      return { results: (options.rows ?? []) as T[] };
    },
    run: async () => {
      if (options.failUpsertFor !== undefined && String(params[0]) === options.failUpsertFor) {
        throw new Error("D1_ERROR: write failed");
      }
      upserted.push(params);
      return { meta: { changes: 1 } };
    },
  });
  const db: D1Database = { prepare: (sql) => statement(sql, []), batch: async () => [] };
  return { db, upserted, budget };
}

const row = (message_id: string, title: string) => ({
  message_id,
  url: `https://youtu.be/${message_id}`,
  timestamp: "2026-01-01T00:00:00Z",
  title,
});

const rowsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => row(`m${index}`, `曲${index}`));

const tags = {
  artist: "花譜",
  genres: ["J-POP"],
  moods: [],
  languages: ["ja"],
  era: "2020s",
  ai_dopamine: 7,
};

const post = (body?: unknown) =>
  POST(
    new Request("https://example.com/api/ai/enrich", {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

// 呼び出しごとに delayMs 待ってから成功を返す。同時実行数と壁時間の計測に使う。
const delayedSuccess = (delayMs: number) => {
  const state = { inFlight: 0, maxInFlight: 0 };
  mocks.callOpenRouter.mockImplementation(async () => {
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    state.inFlight -= 1;
    return { ok: true, data: tags };
  });
  return state;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("OPENROUTER_MODEL", "test-model");
  mocks.callOpenRouter.mockResolvedValue({ ok: true, data: tags });
});

afterEach(() => vi.unstubAllEnvs());

describe("enrich API の部分失敗", () => {
  it("途中の行で upsert が throw しても 200 + 行単位の成否 JSON を入力順で返す", async () => {
    const { db, upserted } = fakeDb({
      rows: [row("a", "曲A"), row("b", "曲B"), row("c", "曲C")],
      failUpsertFor: "b",
    });
    mocks.env.DB = db;

    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      processed: 3,
      ok: 2,
      deferred: 0,
      results: [
        { message_id: "a", ok: true },
        { message_id: "b", ok: false, error: "タグの保存に失敗しました" },
        { message_id: "c", ok: true },
      ],
    });
    // 失敗行の後の行も書き込みが続いていること（全 loss しない）
    expect(upserted.map((params) => params[0])).toEqual(["a", "c"]);
  });

  it("getMusicRows が throw する場合は 200 + 0 件 + 理由を返す", async () => {
    mocks.env.DB = fakeDb({ failSelect: true }).db;

    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      processed: 0,
      ok: 0,
      deferred: 0,
      results: [],
      error: "カタログの読み込みに失敗しました",
    });
  });

  it("title の無い行は対象外（AI を呼ばない）", async () => {
    mocks.env.DB = fakeDb({
      rows: [row("a", "曲A"), { message_id: "b", url: "u", timestamp: "t" }],
    }).db;

    const response = await post();
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(1);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(1);
  });
});

describe("enrich API の予算計上", () => {
  it("既定は 5 件まで（limit 省略時）", async () => {
    const { db, budget } = fakeDb({ rows: rowsOf(10) });
    mocks.env.DB = db;

    const response = await post();
    expect(await response.json()).toMatchObject({ processed: 5, ok: 5, deferred: 0 });
    expect(budget.count).toBe(5);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(5);
  });

  it("モデル呼び出し 1 回 = 1 カウント（limit=10 で +10 になる）", async () => {
    const { db, budget } = fakeDb({ rows: rowsOf(12) });
    mocks.env.DB = db;

    const response = await post({ limit: 10 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ processed: 10, ok: 10, deferred: 0 });
    expect(budget.count).toBe(10);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(10);
  });

  it("残り枠で足りない分は deferred に回し、モデルを呼ばない", async () => {
    const { db, budget } = fakeDb({ rows: rowsOf(12), usedBudget: 4 });
    mocks.env.DB = db;

    const response = await post({ limit: 10 });
    expect(await response.json()).toMatchObject({ processed: 6, ok: 6, deferred: 4 });
    expect(budget.count).toBe(10);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(6);
  });

  it("枠を使い切っていれば 429 を返し、モデルもカタログも読まない", async () => {
    const { db, budget } = fakeDb({ rows: rowsOf(5), usedBudget: 10 });
    mocks.env.DB = db;

    const response = await post({ limit: 10 });
    expect(response.status).toBe(429);
    expect(budget.count).toBe(10);
    expect(mocks.callOpenRouter).not.toHaveBeenCalled();
  });
});

describe("enrich API の並列実行と壁時間", () => {
  it("モデル呼び出しは同時 5 件まで並列に走る（逐次待ちにしない）", async () => {
    const state = delayedSuccess(40);
    mocks.env.DB = fakeDb({ rows: rowsOf(10) }).db;

    const started = performance.now();
    const response = await post({ limit: 10 });
    const elapsed = performance.now() - started;

    expect(state.maxInFlight).toBe(5);
    // 10 件を 5 並列で回すので 2 巡。逐次なら 10 × 40ms = 400ms かかる。
    expect(elapsed).toBeLessThan(40 * 4);
    expect(await response.json()).toMatchObject({ processed: 10, ok: 10 });
    console.log(
      `[enrich] limit=10 の壁時間: ${Math.round(elapsed)}ms（同時 ${state.maxInFlight} 件）`,
    );
  });

  it("limit=50 でも 1 リクエストは 60 秒以内に終わる（残り枠の 10 件を実行）", async () => {
    delayedSuccess(20);
    mocks.env.DB = fakeDb({ rows: rowsOf(60) }).db;

    const started = performance.now();
    const response = await post({ limit: 50 });
    const elapsed = performance.now() - started;

    expect(await response.json()).toMatchObject({ processed: 10, ok: 10, deferred: 40 });
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(10);
    expect(elapsed).toBeLessThan(60_000);
    console.log(`[enrich] limit=50 の壁時間: ${Math.round(elapsed)}ms（10 件を同時 5 件）`);
  });

  it("OPENROUTER_TIMEOUT_MS で 1 件あたりの上限を短縮できる（既定値を超える値は丸める）", async () => {
    vi.stubEnv("OPENROUTER_TIMEOUT_MS", "15000");
    mocks.env.DB = fakeDb({ rows: rowsOf(1) }).db;
    await post();
    expect(mocks.callOpenRouter.mock.calls[0][0].timeoutMs).toBe(15_000);

    vi.stubEnv("OPENROUTER_TIMEOUT_MS", "60000");
    await post();
    expect(mocks.callOpenRouter.mock.calls[1][0].timeoutMs).toBe(30_000);

    vi.stubEnv("OPENROUTER_TIMEOUT_MS", "0");
    await post();
    expect(mocks.callOpenRouter.mock.calls[2][0].timeoutMs).toBe(30_000);
  });
});
