import type { MusicUrlRecord } from "@/types/music";

import { compactUrl, DopamineChip, formatTimestamp, PlatformChip, TagChip } from "./MusicDisplay";

interface MusicCardProps {
  item: MusicUrlRecord;
}

export function MusicCard({ item }: MusicCardProps) {
  const title = item.title || compactUrl(item.url);

  return (
    <article className="group relative flex flex-col rounded-2xl border border-border bg-surface p-5 shadow-sm transition duration-150 hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-md focus-within:ring-2 focus-within:ring-blue-200">
      <div className="mb-3 flex items-center justify-between gap-3">
        <PlatformChip url={item.url} />
        <time
          dateTime={item.timestamp}
          className="ml-auto shrink-0 text-xs font-medium tabular-nums text-fg-muted"
        >
          {formatTimestamp(item.timestamp)}
        </time>
      </div>

      <h2 className="text-[15px] leading-snug font-semibold text-fg">
        {/* カード全面をクリック領域にするため、擬似要素でリンクの当たり判定を広げる */}
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          title={title}
          className="line-clamp-2 rounded outline-none group-hover:text-accent after:absolute after:inset-0"
        >
          {title}
          <span className="sr-only">（新しいタブで開く）</span>
        </a>
      </h2>

      {item.artist && (
        <p className="mt-1 truncate text-xs font-medium text-fg-muted">{item.artist}</p>
      )}

      {item.title && (
        <p className="mt-1.5 truncate text-xs text-fg-muted">{compactUrl(item.url)}</p>
      )}

      {/* AI タグ未取得の行は何も描かない（従来どおりの見た目に戻る） */}
      {(item.genres?.length ?? 0) + (item.moods?.length ?? 0) > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {item.genres?.map((genre) => (
            <TagChip key={`genre-${genre}`} kind="genre" value={genre} />
          ))}
          {item.moods?.map((mood) => (
            <TagChip key={`mood-${mood}`} kind="mood" value={mood} />
          ))}
        </div>
      )}

      {typeof item.dopamine === "number" && (
        <div className="mt-auto flex items-center pt-4">
          <DopamineChip value={item.dopamine} />
        </div>
      )}
    </article>
  );
}
