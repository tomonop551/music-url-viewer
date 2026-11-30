// node:sqlite（D1 と同じ SQLite 準拠エンジン）を D1Database に見せる検証ハーネス。
// 偽 D1 と違い SQL を解釈するため、「upsertAiTags で保存した指紋を pickEnrichTargets が
// 読み戻す」という DB を跨ぐ往復（#125）を route 込みでそのまま検証できる。
// テスト専用（本番コードから import しない）。
// 注意: D1 のバインド 100 個上限は node:sqlite には無い。その点は本ハーネスで保証しない
// （上限を避ける設計は d1.ts の getAiTagFingerprints のコメント参照）。
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { D1Database, D1PreparedStatement } from "./d1";

// music_catalog / music_ai_tags / music_ai_budget の最小定義。
// 列構成は d1.ts の実 SQL（upsertAiTags / getAiTagFingerprints / incrementAiBudget）と揃える。
export const SQLITE_SCHEMA = `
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
  moods TEXT,
  languages TEXT,
  era TEXT,
  ai_dopamine REAL,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  input_fingerprint TEXT NOT NULL
);
CREATE TABLE music_ai_budget (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);
`;

export function createSqliteD1(sqlite: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => {
      let params: SQLInputValue[] = [];
      const stmt: D1PreparedStatement = {
        bind: (...next) => {
          params = next as SQLInputValue[];
          return stmt;
        },
        first: async <T>() => (sqlite.prepare(sql).get(...params) as T | null) ?? null,
        all: async <T>() => ({ results: sqlite.prepare(sql).all(...params) as T[] }),
        run: async () => {
          const r = sqlite.prepare(sql).run(...params);
          return {
            meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) },
          };
        },
      };
      return stmt;
    },
    batch: async () => [],
  };
}
