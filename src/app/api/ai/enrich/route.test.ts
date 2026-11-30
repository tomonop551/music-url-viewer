// enrich route の部分失敗受け皿。D1 を偽バインディングで回し、OpenRouter は外部境界と
// してモックする（route のオーケストレーションだけを検証し、AI 実応答は openrouter テスト側が担保）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createSqliteD1, SQLITE_SCHEMA } from "@/lib/catalog/sqlite-d1";

const mocks = vi.hoisted(() => ({
  callOpenRouter: vi.fn(),
  env: { DB: undefined as unknown },
}));

// getCloudflareContext は実行環境の境界なので置き換える（DB の中は偽 D1 で回す）。
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: mocks.env }),
}));
// OpenRouter は外部 API。route のオーケストレーション（部分失敗の折り込み）だけを検証する。
vi.mock("@/lib/ai/openrouter", () => ({
  callOpenRouter: (...args: unknown[]) => mocks.callOpenRouter(...args),
}));

import { POST } from "./route";
import { enrichFingerprint } from "@/lib/ai/enrich";
import type { D1Database, D1PreparedStatement } from "@/lib/catalog/d1";

// music_catalog の SELECT / music_ai_tags の SELECT・UPSERT をSQLで判別する偽 D1。
// failOn で任意の段階（読み出し / 特定行の書き込み）に例外を混ぜられる。
function fakeDb(
  options: {
    rows?: unknown[];
    tags?: { message_id: string; input_fingerprint: string }[];
    failSelect?: boolean;
    failUpsertFor?: string;
  } = {},
) {
  const upserted: unknown[][] = [];
  const statement = (sql: string, params: unknown[]): D1PreparedStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      // incrementAiBudget の RETURNING count のみ first を使う
      if (sql.includes("music_ai_budget")) return { count: 1 } as T;
      return null;
    },
    all: async <T>() => {
      if (options.failSelect) throw new Error("D1_ERROR: too many SQL variables");
      if (sql.includes("music_ai_tags")) return { results: (options.tags ?? []) as T[] };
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
  return { db, upserted };
}

const row = (message_id: string, title: string) => ({
  message_id,
  url: `https://youtu.be/${message_id}`,
  timestamp: "2026-01-01T00:00:00Z",
  title,
});

const tags = {
  artist: "花譜",
  genres: ["J-POP"],
  moods: [],
  languages: ["ja"],
  era: "2020s",
  ai_dopamine: 7,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("OPENROUTER_MODEL", "test-model");
  mocks.callOpenRouter.mockResolvedValue({ ok: true, data: tags });
});

afterEach(() => vi.unstubAllEnvs());

describe("enrich API の部分失敗", () => {
  it("途中の行で upsert が throw しても 200 + 行単位の成否 JSON を返す", async () => {
    const { db, upserted } = fakeDb({
      rows: [row("a", "曲A"), row("b", "曲B"), row("c", "曲C")],
      failUpsertFor: "b",
    });
    mocks.env.DB = db;

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      processed: 3,
      ok: 2,
      results: [
        { message_id: "a", ok: true },
        { message_id: "b", ok: false, error: "タグの保存に失敗しました" },
        { message_id: "c", ok: true },
      ],
    });
    // 失敗行の後の行も書き込みが続いていること（全 loss しない）
    expect(upserted.map((p) => p[0])).toEqual(["a", "c"]);
  });

  it("getMusicRows が throw する場合は 200 + 0 件 + 理由を返す", async () => {
    mocks.env.DB = fakeDb({ failSelect: true }).db;

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      processed: 0,
      ok: 0,
      results: [],
      error: "カタログの読み込みに失敗しました",
    });
  });

  it("title の無い行は対象外（AI を呼ばない）", async () => {
    mocks.env.DB = fakeDb({
      rows: [row("a", "曲A"), { message_id: "b", url: "u", timestamp: "t" }],
    }).db;

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(1);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(1);
  });
});

// #125: 保存済み input_fingerprint による再濃縮スキップ
describe("enrich API の再実行スキップ", () => {
  // 受け入れ条件の本命: POST を同一条件で 2 回呼す。D1 は node:sqlite ハーネスに
  // 実 SQL を流す（偽 D1 だと upsert→SELECT の相互作用が模倣に留まるため）。
  it("同一条件で 2 回実行すると 2 回目は processed: 0（実 SQL × node:sqlite）", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SQLITE_SCHEMA);
    for (const [id, title] of [
      ["a", "曲A"],
      ["b", "曲B"],
    ] as const) {
      sqlite
        .prepare("INSERT INTO music_catalog VALUES (?, ?, ?, ?, NULL)")
        .run(id, `https://youtu.be/${id}`, "2026-01-01T00:00:00Z", title);
    }
    mocks.env.DB = createSqliteD1(sqlite);

    const first = await POST(new Request("https://example.com/api/ai/enrich", { method: "POST" }));
    expect((await first.json()).processed).toBe(2);

    const second = await POST(new Request("https://example.com/api/ai/enrich", { method: "POST" }));
    const body = await second.json();
    expect(body.processed).toBe(0);
    expect(body.error).toContain("濃縮対象がありません");
    // AI 呼び出しは 1 回目分（2 行）だけ。2 回目は 0 回
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(2);
    // 予算は 1 リクエスト = 1 計上のまま（スキップ回も計上される。挙動を変えない）
    const budget = sqlite.prepare("SELECT count AS c FROM music_ai_budget").get() as unknown as {
      c: number;
    };
    expect(budget.c).toBe(2);
  });

  it("保存される指紋は enrichFingerprint と同じ式（書き込み側と判定側はずれない）", async () => {
    const rows = [row("a", "曲A")];
    const { db, upserted } = fakeDb({ rows });
    mocks.env.DB = db;

    await POST(new Request("https://example.com/api/ai/enrich", { method: "POST" }));
    // upsertAiTags の bind は (message_id, ..., input_fingerprint) の順。指紋は最後のパラメータ
    expect(upserted[0][upserted[0].length - 1]).toBe(await enrichFingerprint(rows[0]));
  });

  it("全行タグ済み・入力不変なら 200 + processed: 0 + 理由（AI を呼ばない）", async () => {
    const rows = [row("a", "曲A"), row("b", "曲B")];
    const tags = await Promise.all(
      rows.map(async (r) => ({
        message_id: r.message_id,
        input_fingerprint: await enrichFingerprint(r),
      })),
    );
    mocks.env.DB = fakeDb({ rows, tags }).db;

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.processed).toBe(0);
    expect(body.ok).toBe(0);
    expect(body.results).toEqual([]);
    expect(body.error).toContain("濃縮対象がありません");
    expect(mocks.callOpenRouter).not.toHaveBeenCalled();
  });

  it("タイトルが変わった行だけが再選出され、指紋一致の行は AI を呼ばない", async () => {
    const rows = [row("a", "曲A改"), row("b", "曲B")];
    const tags = [
      { message_id: "a", input_fingerprint: await enrichFingerprint(row("a", "曲A")) },
      { message_id: "b", input_fingerprint: await enrichFingerprint(row("b", "曲B")) },
    ];
    mocks.env.DB = fakeDb({ rows, tags }).db;

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    const body = await response.json();
    expect(body).toEqual({
      processed: 1,
      ok: 1,
      results: [{ message_id: "a", ok: true }],
    });
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(1);
  });

  it("getAiTagFingerprints の読み出し失敗は未タグ扱いで継続（500 にしない）", async () => {
    // failSelect は catalog 読み出しにも効くので、tags だけ throw する偽 D1 を作る
    const rows = [row("a", "曲A")];
    const statement = (sql: string): D1PreparedStatement => ({
      bind: () => statement(sql),
      first: async <T>() => {
        if (sql.includes("music_ai_budget")) return { count: 1 } as T;
        return null;
      },
      all: async <T>() => {
        if (sql.includes("music_ai_tags"))
          throw new Error("D1_ERROR: no such table: music_ai_tags");
        return { results: rows as T[] };
      },
      run: async () => ({ meta: { changes: 1 } }),
    });
    mocks.env.DB = {
      prepare: (sql: string) => statement(sql),
      batch: async () => [],
    };

    const response = await POST(
      new Request("https://example.com/api/ai/enrich", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).processed).toBe(1);
    expect(mocks.callOpenRouter).toHaveBeenCalledTimes(1);
  });
});
