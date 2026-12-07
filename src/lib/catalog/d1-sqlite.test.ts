// #125 の受け入れ条件のうち「指紋の書き込み → 読み戻し」往復を、実 SQL × node:sqlite で
// 検証する（ハーネスは ./sqlite-d1.ts。route を 2 回呼す API レベルの往復は route.test.ts 側）。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getAiTagFingerprints, incrementAiBudget, upsertAiTags } from "./d1";
import { createSqliteD1, SQLITE_SCHEMA } from "./sqlite-d1";
import { enrichFingerprint, pickEnrichTargets } from "@/lib/ai/enrich";

describe("指紋の DB 往復（実 SQL × node:sqlite）", () => {
  it("upsertAiTags の書き込み → getAiTagFingerprints の読み出しで指紋が一致する", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SQLITE_SCHEMA);
    const db = createSqliteD1(sqlite);
    const row = {
      message_id: "a",
      url: "https://youtu.be/a",
      timestamp: "2026-01-01T00:00:00Z",
      title: "曲A",
    };
    await upsertAiTags(db, {
      message_id: row.message_id,
      genres: ["J-POP"],
      model: "m",
      created_at: "2026-01-01T00:00:00Z",
      input_fingerprint: await enrichFingerprint(row),
    });
    const tags = await getAiTagFingerprints(db);
    expect(tags.get("a")).toBe(await enrichFingerprint(row));
    expect(tags.get("missing")).toBeUndefined();
    // 読み戻した指紋で選別すると、入力不変の行は対象から外れる
    expect(await pickEnrichTargets([row], tags)).toEqual([]);
  });

  it("upsert（ON CONFLICT DO UPDATE）は指紋を上書きし、古い指紋は残らない", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SQLITE_SCHEMA);
    const db = createSqliteD1(sqlite);
    const before = {
      message_id: "a",
      url: "https://youtu.be/a",
      timestamp: "2026-01-01T00:00:00Z",
      title: "曲A",
    };
    await upsertAiTags(db, {
      message_id: "a",
      model: "m",
      created_at: "2026-01-01T00:00:00Z",
      input_fingerprint: await enrichFingerprint(before),
    });
    // タイトルが変わった行は、古い指紋のままだと再対象になる
    const after = { ...before, title: "曲A改" };
    expect(
      (await pickEnrichTargets([after], await getAiTagFingerprints(db))).map((r) => r.title),
    ).toEqual(["曲A改"]);
    // 再濃縮後の upsert で指紋が上書きされ、同一条件では再び 0 件になる
    await upsertAiTags(db, {
      message_id: after.message_id,
      model: "m",
      created_at: "2026-01-02T00:00:00Z",
      input_fingerprint: await enrichFingerprint(after),
    });
    expect(await pickEnrichTargets([after], await getAiTagFingerprints(db))).toEqual([]);
  });

  it("incrementAiBudget は 1 呼び出し = 1 加算（#125 で挙動を変えない）", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SQLITE_SCHEMA);
    const db = createSqliteD1(sqlite);
    expect(await incrementAiBudget(db, "2026-11-30")).toBe(1);
    expect(await incrementAiBudget(db, "2026-11-30")).toBe(2);
    expect(await incrementAiBudget(db, "2026-12-01")).toBe(1);
  });
});
