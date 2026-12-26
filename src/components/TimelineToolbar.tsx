/**
 * 时间线工具栏：按类型 / 根筛选，导出为 CSV 或纯文本。
 *
 * 只做前端过滤，不改 reducer 状态：筛选是展示层能力，切回去立刻恢复全部条目。
 */
import { useMemo } from 'react';
import type { TimelineEntry, TimelineKind } from '../lib/reducer';
import { formatCount } from '../lib/format';
import { DownloadIcon } from './icons';

/** 可筛选的条目类型（`recovered` 是分隔符，不参与筛选）。 */
export const FILTERABLE_KINDS: ReadonlyArray<{ kind: TimelineKind; label: string }> = [
  { kind: 'added', label: '新增' },
  { kind: 'modified', label: '修改' },
  { kind: 'removed', label: '删除' },
  { kind: 'moved', label: '移动' },
  { kind: 'batch', label: '批量' },
];

export interface TimelineFilter {
  kinds: ReadonlySet<TimelineKind>;
  root: string;
}

export const EMPTY_FILTER: TimelineFilter = { kinds: new Set(), root: '' };

export function filterTimeline(entries: TimelineEntry[], filter: TimelineFilter): TimelineEntry[] {
  if (filter.kinds.size === 0 && filter.root === '') return entries;
  const rootKey = filter.root.toLowerCase();
  return entries.filter((entry) => {
    if (filter.kinds.size > 0 && !filter.kinds.has(entry.kind)) return false;
    if (rootKey !== '' && entry.root.toLowerCase() !== rootKey) return false;
    return true;
  });
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** 导出为 CSV：Excel 可直接打开，含 BOM 以免中文乱码。 */
export function timelineToCsv(entries: TimelineEntry[]): string {
  const header = ['时间', '类型', '根', '路径', '名称', '是否目录', '大小'].join(',');
  const rows = entries.map((entry) =>
    [
      csvCell(new Date(entry.receivedAt).toISOString()),
      csvCell(entry.kind),
      csvCell(entry.root),
      csvCell(entry.path),
      csvCell(entry.name),
      csvCell(entry.isDir ? '是' : '否'),
      csvCell(entry.size === null ? '' : String(entry.size)),
    ].join(','),
  );
  return `\uFEFF${[header, ...rows].join('\r\n')}`;
}

function download(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  // 延迟回收：立即 revoke 可能打断 WebView 尚未开始的下载。
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export interface TimelineToolbarProps {
  entries: TimelineEntry[];
  roots: string[];
  filter: TimelineFilter;
  onChange: (filter: TimelineFilter) => void;
}

export function TimelineToolbar({ entries, roots, filter, onChange }: TimelineToolbarProps) {
  const visible = useMemo(() => filterTimeline(entries, filter), [entries, filter]);
  const active = filter.kinds.size > 0 || filter.root !== '';

  const toggleKind = (kind: TimelineKind): void => {
    const next = new Set(filter.kinds);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    onChange({ ...filter, kinds: next });
  };

  return (
    <div className="timeline-tools" role="group" aria-label="时间线筛选">
      <div className="timeline-tools__kinds">
        {FILTERABLE_KINDS.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            className={`chip${filter.kinds.has(kind) ? ' chip--active' : ''}`}
            aria-pressed={filter.kinds.has(kind)}
            onClick={() => toggleKind(kind)}
          >
            {label}
          </button>
        ))}
      </div>
      {roots.length > 1 ? (
        <select
          className="timeline-tools__root"
          aria-label="按共享目录筛选"
          value={filter.root}
          onChange={(event) => onChange({ ...filter, root: event.target.value })}
        >
          <option value="">全部共享</option>
          {roots.map((root) => (
            <option key={root} value={root}>
              {root}
            </option>
          ))}
        </select>
      ) : null}
      <span className="timeline-tools__count">
        {active ? `${formatCount(visible.length)} / ${formatCount(entries.length)}` : ''}
      </span>
      <button
        type="button"
        className="icon-btn"
        title="导出为 CSV"
        aria-label="导出为 CSV"
        onClick={() => download('shareddir-changes.csv', timelineToCsv(visible), 'text/csv;charset=utf-8')}
        disabled={visible.length === 0}
      >
        <DownloadIcon size={13} />
      </button>
      {active ? (
        <button
          type="button"
          className="btn btn--tiny"
          onClick={() => onChange(EMPTY_FILTER)}
        >
          清除筛选
        </button>
      ) : null}
    </div>
  );
}
