import Link from "next/link";

interface EmptyStateProps {
  // 「検索をクリア」のリンク先（"/" または "/playlists"）
  base: string;
  // 検索語や AI タグで絞り込んでいるか。false なら「データが無い」を伝える。
  hasFilter: boolean;
}

// 一覧の空状態。絞り込み中なら「条件に合わなかった」を伝えてクリア導線を出す。
export function EmptyState({ base, hasFilter }: EmptyStateProps) {
  return (
    <div className="rounded-2xl border border-dashed border-border-strong bg-surface px-6 py-16 text-center">
      <p className="text-sm text-fg-muted">
        {hasFilter ? "検索条件に一致する曲が見つかりませんでした。" : "表示できるURLがありません。"}
      </p>
      {hasFilter && (
        <Link
          href={base}
          className="mt-4 inline-block rounded-lg border border-border-strong px-3 py-1.5 text-sm text-fg-muted transition hover:bg-surface-muted"
        >
          検索をクリア
        </Link>
      )}
    </div>
  );
}
