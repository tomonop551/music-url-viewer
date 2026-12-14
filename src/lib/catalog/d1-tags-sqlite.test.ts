import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { getMusicPage, MUSIC_PAGE_SIZE, type D1Database, type D1PreparedStatement } from "./d1";

// node:sqlite のメモリ DB を D1 の最小インターフェースで包む。
// 一覧の LEFT JOIN とタグ絞り込みは SQL そのものが対象なので、SQL 文字列の検証ではなく
// 実 SQLite に流して結果（件数・行）を確かめる。
// （PR #126 の sqlite-d1.ts が入ればこの包みはそちらへ差し替える）
function sqliteD1(sqlite: DatabaseSync): D1Database {
  const statement = (sql: string, params: unknown[]): D1PreparedStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => (sqlite.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null,
    all: async <T>() => ({
      results: sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[],
    }),
    run: async () => ({
      meta: { changes: Number(sqlite.prepare(sql).run(...(params as SQLInputValue[])).changes) },
    }),
  });
  return { prepare: (sql) => statement(sql, []), batch: async () => [] };
}

// D1 の実テーブルと同じ形（music_ai_tags の配列列は JSON 文字列）。タグ未付与・壊れた JSON・
// 大小文字違い・部分一致の罠（J-POP と J-POP-Rock）を 1 つの DB に同居させる。
const CATALOG: [string, string, string, string | null, number | null][] = [
  ["t1", "https://youtu.be/t1", "2026-01-05T00:00:00Z", "アタック", 7],
  ["t2", "https://youtu.be/t2", "2026-01-04T00:00:00Z", "未タグ曲", null],
  ["t3", "https://youtu.be/t3", "2026-01-03T00:00:00Z", null, null],
  ["t4", "https://youtu.be/t4", "2026-01-02T00:00:00Z", "壊れたタグ", null],
  ["t5", "https://youtu.be/t5", "2026-01-01T00:00:00Z", "別ジャンル", null],
];

const TAGS: [string, string | null, string | null, string | null][] = [
  ["t1", "ヨルシカ", '["J-POP","ロック"]', '["爽快"]'],
  ["t3", "花譜", '["j-pop"]', '["切ない","静か"]'],
  ["t4", "こわれもの", "not json", '["静か"]'],
  ["t5", "別名義", '["J-POP-Rock"]', '["爽快"]'],
];

function catalogDb(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE music_catalog (
      message_id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      title TEXT,
      dopamine INTEGER
    );
    CREATE TABLE music_ai_tags (
      message_id TEXT PRIMARY KEY,
      artist TEXT,
      genres TEXT,
      moods TEXT
    );
  `);
  const insertCatalog = sqlite.prepare("INSERT INTO music_catalog VALUES (?, ?, ?, ?, ?)");
  const insertTags = sqlite.prepare(
    "INSERT INTO music_ai_tags (message_id, artist, genres, moods) VALUES (?, ?, ?, ?)",
  );
  CATALOG.forEach((row) => insertCatalog.run(...row));
  TAGS.forEach((row) => insertTags.run(...row));
  return sqliteD1(sqlite);
}

const ids = (rows: { message_id: string }[]) => rows.map((row) => row.message_id);

describe("一覧のタグ結合（実 SQLite）", () => {
  it("タグ未付与の行も一覧から消えない（総件数は元のまま）", async () => {
    const page = await getMusicPage(catalogDb(), {});

    expect(page.total).toBe(CATALOG.length);
    expect(ids(page.rows)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    // タグは付いている行にだけ載る
    expect(page.rows[0]?.artist).toBe("ヨルシカ");
    expect(page.rows[0]?.genres).toEqual(["J-POP", "ロック"]);
    expect(page.rows[1]?.artist).toBeUndefined();
    expect(page.rows[1]?.genres).toBeUndefined();
  });

  it("壊れた JSON の行があっても一覧は落ちない（タグ無し扱い）", async () => {
    const page = await getMusicPage(catalogDb(), {});

    expect(page.total).toBe(CATALOG.length);
    expect(page.rows.find((row) => row.message_id === "t4")?.genres).toBeUndefined();
    expect(page.rows.find((row) => row.message_id === "t4")?.moods).toEqual(["静か"]);
  });
});

describe("ジャンル・気分の絞り込み（実 SQLite）", () => {
  it("ジャンルで絞ると total と行が一致し、部分一致では当たらない", async () => {
    const page = await getMusicPage(catalogDb(), { genre: "J-POP" });

    // 大小文字違い（j-pop）は同じジャンルとして拾い、J-POP-Rock は拾わない
    expect(ids(page.rows)).toEqual(["t1", "t3"]);
    expect(page.total).toBe(2);

    const popular = await getMusicPage(catalogDb(), { genre: "POP" });
    expect(popular.total).toBe(0);
    expect(popular.rows).toEqual([]);
  });

  it("ジャンル絞り込みでもページ数表示が件数と一致する", async () => {
    const first = await getMusicPage(catalogDb(), { genre: "J-POP", pageSize: 1 });
    expect(first).toMatchObject({ total: 2, page: 1, lastPage: 2, pageSize: 1 });
    expect(ids(first.rows)).toEqual(["t1"]);

    const second = await getMusicPage(catalogDb(), { genre: "J-POP", pageSize: 1, page: 2 });
    expect(ids(second.rows)).toEqual(["t3"]);

    // 件数を超えるページ指定は最終ページへ丸める
    const over = await getMusicPage(catalogDb(), { genre: "J-POP", pageSize: 1, page: 9 });
    expect(over.page).toBe(2);
  });

  it("気分とジャンルは AND で重なる", async () => {
    const page = await getMusicPage(catalogDb(), { genre: "J-POP", mood: "静か" });

    expect(ids(page.rows)).toEqual(["t3"]);
    expect(page.total).toBe(1);
  });

  it("ジャンル・気分とも未指定なら絞り込まない", async () => {
    const page = await getMusicPage(catalogDb(), { genre: "  ", mood: "" });
    expect(page.total).toBe(CATALOG.length);
  });

  it("一致する行が無ければ 0 件・1 ページ目", async () => {
    const page = await getMusicPage(catalogDb(), { genre: "演歌" });
    expect(page).toMatchObject({ total: 0, page: 1, lastPage: 1, rows: [] });
  });
});

describe("タグを使った検索（実 SQLite）", () => {
  it("タイトル未取得の行もアーティスト名で辿れる", async () => {
    const page = await getMusicPage(catalogDb(), { query: "花譜" });

    expect(ids(page.rows)).toEqual(["t3"]);
    expect(page.total).toBe(1);
  });

  it("タイトルと URL の検索は従来どおり効く", async () => {
    expect(ids((await getMusicPage(catalogDb(), { query: "未タグ" })).rows)).toEqual(["t2"]);
    expect(ids((await getMusicPage(catalogDb(), { query: "youtu.be/t1" })).rows)).toEqual(["t1"]);
  });

  it("検索語とタグは同時に効く", async () => {
    const page = await getMusicPage(catalogDb(), { query: "ヨルシカ", genre: "ロック" });
    expect(ids(page.rows)).toEqual(["t1"]);

    const none = await getMusicPage(catalogDb(), { query: "花譜", genre: "ロック" });
    expect(none.total).toBe(0);
  });
});

// 既定のページサイズで引いても件数が変わらないこと（LIMIT/OFFSET が条件に混ざらない）
describe("既定ページサイズ", () => {
  it("LIMIT に既定値を使って全件を 1 ページに収める", async () => {
    const page = await getMusicPage(catalogDb(), { genre: "J-POP" });
    expect(page.pageSize).toBe(MUSIC_PAGE_SIZE);
    expect(page.lastPage).toBe(1);
  });
});
