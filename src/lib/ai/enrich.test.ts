import { describe, expect, it } from "vitest";
import { aiTagsSchema, buildEnrichPrompt, enrichFingerprint, pickEnrichTargets } from "./enrich";

// AI の出力は境界値。schema 通りの形しか保存しない（壊れた行で DB を汚さないため）。
describe("AI 出力の検証", () => {
  it("正常な応答を受け入れる", () => {
    const tags = aiTagsSchema.parse({
      artist: "花譜",
      genres: ["J-POP", "電子音楽"],
      moods: ["切ない", "中毒性"],
      languages: ["ja"],
      era: "2020s",
      ai_dopamine: 7,
    });
    expect(tags.genres).toEqual(["J-POP", "電子音楽"]);
    expect(tags.ai_dopamine).toBe(7);
  });

  it("範囲外の ai_dopamine は未評価（undefined）に倒す", () => {
    for (const v of [-1, 11, "7", Number.NaN]) {
      const tags = aiTagsSchema.parse({ ai_dopamine: v });
      expect(tags.ai_dopamine).toBeUndefined();
    }
  });

  it("配列でない genres 等は空配列に倒す", () => {
    const tags = aiTagsSchema.parse({ genres: "J-POP", moods: 42 });
    expect(tags.genres).toEqual([]);
    expect(tags.moods).toEqual([]);
  });
});

describe("プロンプトの構成", () => {
  it("title だけを入力にする（URL のクエリや本文を渡さない）", () => {
    const prompt = buildEnrichPrompt({ title: "花譜　#22　「過去を喰らう」" });
    expect(prompt).toContain("花譜");
    expect(prompt).not.toContain("si=");
    expect(prompt).not.toContain("https://");
  });
});

describe("入力の指紋", () => {
  it("同じ url+title なら同じ指紋、title が違えば違う", async () => {
    const base = await enrichFingerprint({ url: "https://youtu.be/a", title: "曲A" });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await enrichFingerprint({ url: "https://youtu.be/a", title: "曲A" })).toBe(base);
    expect(await enrichFingerprint({ url: "https://youtu.be/a", title: "曲A改" })).not.toBe(base);
    expect(await enrichFingerprint({ url: "https://youtu.be/b", title: "曲A" })).not.toBe(base);
  });
});

describe("濃縮対象の選別", () => {
  const row = (message_id: string, title?: string) => ({
    message_id,
    url: `https://youtu.be/${message_id}`,
    timestamp: "2026-01-01T00:00:00Z",
    ...(title === undefined ? {} : { title }),
  });

  it("title の無い行は対象外", async () => {
    const rows = [row("a", "A"), row("b")];
    expect((await pickEnrichTargets(rows, new Map())).map((r) => r.message_id)).toEqual(["a"]);
  });

  // #125: 保存済み input_fingerprint で再濃縮をスキップする
  it("タグ済み・入力不変の行は対象から外れる", async () => {
    const rows = [row("a", "曲A"), row("b", "曲B")];
    const unchanged = new Map(
      await Promise.all(
        rows.map(async (r) => [r.message_id, await enrichFingerprint(r)] as [string, string]),
      ),
    );
    expect(await pickEnrichTargets(rows, unchanged)).toEqual([]);
  });

  it("指紋が変わった行（タイトル更新等）だけが再対象になる", async () => {
    const rows = [row("a", "曲A改"), row("b", "曲B")];
    const tags = new Map([
      ["a", await enrichFingerprint(row("a", "曲A"))],
      ["b", await enrichFingerprint(row("b", "曲B"))],
    ]);
    expect((await pickEnrichTargets(rows, tags)).map((r) => r.message_id)).toEqual(["a"]);
  });

  it("変更行は保存済み指紋と無関係に常に再対象（未タグ行は混在時も残る）", async () => {
    const rows = [row("a", "曲A"), row("b", "曲B"), row("c", "曲C")];
    const tags = new Map([["a", await enrichFingerprint(row("a", "曲A"))]]);
    // b, c は未タグ。a のみが指紋一致で除外
    expect((await pickEnrichTargets(rows, tags)).map((r) => r.message_id)).toEqual(["b", "c"]);
  });

  it("除外行は slice(0, limit) の枠を消費しない（未処理行が後列でも選出される）", async () => {
    // getMusicRows は timestamp DESC。先頭 2 行がタグ済み不変でも、
    // 3 行目以降の未処理行が limit の枠を使う（#125 の主目的）
    const rows = [row("a", "曲A"), row("b", "曲B"), row("c", "曲C"), row("d", "曲D")];
    const tags = new Map(
      await Promise.all(
        [rows[0], rows[1]].map(
          async (r) => [r.message_id, await enrichFingerprint(r)] as [string, string],
        ),
      ),
    );
    const targets = await pickEnrichTargets(rows, tags);
    expect(targets.map((r) => r.message_id)).toEqual(["c", "d"]);
    expect(targets.slice(0, 2).map((r) => r.message_id)).toEqual(["c", "d"]);
  });
});
