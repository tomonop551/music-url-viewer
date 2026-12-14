import { describe, expect, it, vi } from "vitest";
import { pickDailyIndex } from "./daily-pick";
import {
  getD1Binding,
  getDailyPick,
  getMusicPage,
  MUSIC_PAGE_SIZE,
  type D1Database,
  type D1PreparedStatement,
} from "./d1";

describe("D1 バインディングの検証", () => {
  it("欠落・別物は undefined を返してログに残す", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(getD1Binding({})).toBeUndefined();
    expect(getD1Binding({ DB: { prepare: "not a function" } })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("prepare と batch を持つならそのまま渡す", () => {
    const binding = { prepare: () => ({}), batch: async () => [] } as unknown as D1Database;
    expect(getD1Binding({ DB: binding })).toBe(binding);
  });
});

// 渡された SQL とパラメータを記録するだけの偽 D1。件数と行は呼び出し側が与える。
function fakeDb(total: number, rows: unknown[] = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const statement = (sql: string, params: unknown[]): D1PreparedStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      queries.push({ sql, params });
      return { total } as T;
    },
    all: async <T>() => {
      queries.push({ sql, params });
      return { results: rows as T[] };
    },
    run: async () => ({ meta: { changes: 1 } }),
  });
  const db: D1Database = { prepare: (sql) => statement(sql, []), batch: async () => [] };
  return { db, queries };
}

const musicRow = {
  message_id: "1",
  url: "https://youtu.be/demo",
  timestamp: "2026-01-01T00:00:00Z",
};

describe("一覧のページング", () => {
  it("1 ページ目は 50 件を先頭から取る", async () => {
    const { db, queries } = fakeDb(222, [musicRow]);
    const result = await getMusicPage(db, {});
    expect(result).toMatchObject({ total: 222, page: 1, pageSize: MUSIC_PAGE_SIZE, lastPage: 5 });
    expect(result.rows).toEqual([
      { message_id: "1", url: "https://youtu.be/demo", timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const select = queries[1];
    expect(select.sql).not.toContain("WHERE");
    expect(select.params).toEqual([MUSIC_PAGE_SIZE, 0]);
  });

  it("2 ページ目は OFFSET でずらす", async () => {
    const { db, queries } = fakeDb(222);
    await getMusicPage(db, { page: 2 });
    expect(queries[1].params).toEqual([MUSIC_PAGE_SIZE, MUSIC_PAGE_SIZE]);
  });

  it("件数を超えるページ指定は最終ページへ丸める", async () => {
    expect((await getMusicPage(fakeDb(222).db, { page: 99 })).page).toBe(5);
    // 0 件でも 1 ページ目として扱う（空のページに行き止まりを作らない）
    expect((await getMusicPage(fakeDb(0).db, { page: 3 })).page).toBe(1);
  });

  it("検索語はタイトル・URL・アーティスト名に当てる", async () => {
    const { db, queries } = fakeDb(3);
    await getMusicPage(db, { query: "  花譜  " });
    expect(queries[0].sql).toContain("m.title LIKE ?");
    expect(queries[0].sql).toContain("m.url LIKE ?");
    // タイトル未取得の行もアーティスト名で辿れるようにする
    expect(queries[0].sql).toContain("t.artist LIKE ?");
    // 前後の空白は落として部分一致にする
    expect(queries[0].params).toEqual(["%花譜%", "%花譜%", "%花譜%"]);
    expect(queries[1].params).toEqual(["%花譜%", "%花譜%", "%花譜%", MUSIC_PAGE_SIZE, 0]);
  });

  it("ワイルドカードは文字として検索する", async () => {
    const { db, queries } = fakeDb(0);
    await getMusicPage(db, { query: "100%_test\\" });
    expect(queries[0].params).toEqual([
      "%100\\%\\_test\\\\%",
      "%100\\%\\_test\\\\%",
      "%100\\%\\_test\\\\%",
    ]);
  });
});

describe("AI タグの取得と絞り込み", () => {
  it("一覧はタグを LEFT JOIN で足し、未タグ行も数える", async () => {
    const { db, queries } = fakeDb(3, [
      {
        message_id: "1",
        url: "https://youtu.be/demo",
        timestamp: "2026-01-01T00:00:00Z",
        artist: "ヨルシカ",
        genres: '["J-POP","ロック"]',
        moods: '["爽快"]',
      },
      // タグ未付与の行（LEFT JOIN の右側は NULL）。一覧から消えてはいけない。
      musicRow,
    ]);
    const result = await getMusicPage(db, {});

    expect(result.total).toBe(3);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.genres).toEqual(["J-POP", "ロック"]);
    expect(result.rows[1]?.genres).toBeUndefined();

    for (const query of queries) {
      expect(query.sql).toContain("LEFT JOIN music_ai_tags");
      expect(query.sql).not.toContain("INNER JOIN");
    }
    expect(queries[1].sql).toContain("t.artist");
    expect(queries[1].sql).toContain("t.genres");
  });

  it("ジャンル絞り込みは JSON の要素一致で行い、LIKE の部分一致にしない", async () => {
    const { db, queries } = fakeDb(2);
    const result = await getMusicPage(db, { genre: " J-POP " });

    // 件数も同じ FROM・同じ条件で数える（total と表示件数がずれない）
    expect(queries[0].sql).toContain("LEFT JOIN music_ai_tags");
    expect(queries[0].sql).toContain("json_each");
    expect(queries[0].sql).toContain("json_valid(t.genres)");
    expect(queries[0].sql).not.toContain("genres LIKE");
    expect(queries[0].params).toEqual(["J-POP"]);
    expect(queries[1].params).toEqual(["J-POP", MUSIC_PAGE_SIZE, 0]);
    expect(result.total).toBe(2);
  });

  it("ジャンルと気分は AND で重ねる", async () => {
    const { db, queries } = fakeDb(1);
    await getMusicPage(db, { genre: "ロック", mood: "静か" });

    expect(queries[0].sql).toContain("json_valid(t.genres)");
    expect(queries[0].sql).toContain("json_valid(t.moods)");
    expect(queries[0].sql).toContain(" AND ");
    expect(queries[0].params).toEqual(["ロック", "静か"]);
    expect(queries[1].params).toEqual(["ロック", "静か", MUSIC_PAGE_SIZE, 0]);
  });

  it("検索語・ジャンル・気分の順にパラメータを束ねる", async () => {
    const { db, queries } = fakeDb(120);
    await getMusicPage(db, { query: "花譜", genre: "J-POP", mood: "静か", page: 2 });

    expect(queries[1].params).toEqual([
      "%花譜%",
      "%花譜%",
      "%花譜%",
      "J-POP",
      "静か",
      MUSIC_PAGE_SIZE,
      MUSIC_PAGE_SIZE,
    ]);
  });
});

// getDailyPick は「全件数」→「1 行」の順に first() を呼ぶ。呼び出し順で応答を返す偽 D1。
function fakePickDb(total: number, row: unknown | null) {
  const queries: { sql: string; params: unknown[] }[] = [];
  let calls = 0;
  const statement = (sql: string, params: unknown[]): D1PreparedStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      queries.push({ sql, params });
      calls += 1;
      return (calls === 1 ? { total } : row) as T | null;
    },
    all: async <T>() => {
      queries.push({ sql, params });
      return { results: [] as T[] };
    },
    run: async () => ({ meta: { changes: 1 } }),
  });
  const db: D1Database = { prepare: (sql) => statement(sql, []), batch: async () => [] };
  return { db, queries };
}

describe("今日の一曲の取得", () => {
  it("全件数から決めた OFFSET で 1 件だけ引く", async () => {
    const { db, queries } = fakePickDb(223, musicRow);
    const pick = await getDailyPick(db, "2026-10-26");

    expect(pick).toEqual({
      message_id: "1",
      url: "https://youtu.be/demo",
      timestamp: "2026-01-01T00:00:00Z",
    });
    // 検索語で絞らない（絞り込み後の件数で選ぶと、検索のたびに曲が変わる）
    expect(queries[0].sql).toContain("COUNT(*) AS total");
    expect(queries[0].sql).not.toContain("WHERE");
    expect(queries[1].sql).toContain("ORDER BY message_id");
    expect(queries[1].params).toEqual([pickDailyIndex("2026-10-26", 223)]);
  });

  it("同じ日付なら同じ OFFSET、日付が変われば変わる", async () => {
    const today = fakePickDb(223, musicRow);
    const sameDay = fakePickDb(223, musicRow);
    const tomorrow = fakePickDb(223, musicRow);
    await getDailyPick(today.db, "2026-10-26");
    await getDailyPick(sameDay.db, "2026-10-26");
    await getDailyPick(tomorrow.db, "2026-10-27");

    expect(sameDay.queries[1].params).toEqual(today.queries[1].params);
    expect(tomorrow.queries[1].params).not.toEqual(today.queries[1].params);
  });

  it("0 件なら行を引かずに null", async () => {
    const { db, queries } = fakePickDb(0, null);
    expect(await getDailyPick(db, "2026-10-26")).toBeNull();
    expect(queries).toHaveLength(1);
  });

  it("OFFSET の位置に行が無ければ null", async () => {
    const { db } = fakePickDb(223, null);
    expect(await getDailyPick(db, "2026-10-26")).toBeNull();
  });
});
