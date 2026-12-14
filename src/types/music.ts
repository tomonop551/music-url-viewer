export interface MusicUrlRecord {
  message_id: string;
  url: string;
  timestamp: string;
  title?: string;
  dopamine?: number;
  // AI タグ（enrich が music_ai_tags に保存したもの）。未付与の行では欠ける。
  artist?: string;
  genres?: string[];
  moods?: string[];
  [key: string]: unknown;
}
