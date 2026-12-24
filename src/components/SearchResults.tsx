/**
 * 大窗口检索结果：受控只读列表，双击打开、右键操作。
 *
 * 额外提供“只看文件 / 只看文件夹”和按名称排序，命中多时更容易定位；
 * 排序只影响展示，不改变后端评分顺序之外的信息。
 */
import { useMemo, useState, type MouseEvent } from 'react';
import type { SearchHit } from '../lib/api';
import { formatSize, formatTime } from '../lib/format';
import { FileIcon, FolderIcon } from './icons';

type KindFilter = 'all' | 'file' | 'dir';
type SortMode = 'relevance' | 'name' | 'mtime';

export interface SearchResultsProps {
  query: string;
  results: SearchHit[];
  searching: boolean;
  error: string | null;
  onOpen: (target: SearchHit) => void;
  onContextMenu: (target: SearchHit, event: MouseEvent) => void;
}

export function SearchResults({
  query,
  results,
  searching,
  error,
  onOpen,
  onContextMenu,
}: SearchResultsProps) {
  const [kind, setKind] = useState<KindFilter>('all');
  const [sort, setSort] = useState<SortMode>('relevance');

  const visible = useMemo(() => {
    const filtered = results.filter((hit) =>
      kind === 'all' ? true : kind === 'dir' ? hit.isDir : !hit.isDir,
    );
    if (sort === 'relevance') return filtered;
    const sorted = [...filtered];
    if (sort === 'name') {
      sorted.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    } else {
      sorted.sort((a, b) => {
        const left = a.mtime === null ? 0 : Date.parse(a.mtime);
        const right = b.mtime === null ? 0 : Date.parse(b.mtime);
        return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
      });
    }
    return sorted;
  }, [kind, results, sort]);

  return (
    <section className="search-results" aria-label="文件检索结果">
      <header className="search-results__head">
        <span className="search-results__title">检索结果</span>
        <span className="search-results__meta">
          {searching ? '搜索中…' : `${visible.length} / ${results.length} 个匹配`}
        </span>
      </header>

      {results.length > 0 ? (
        <div className="search-results__filters" role="group" aria-label="检索结果筛选">
          {(
            [
              ['all', '全部'],
              ['file', '文件'],
              ['dir', '文件夹'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`chip${kind === value ? ' chip--active' : ''}`}
              aria-pressed={kind === value}
              onClick={() => setKind(value)}
            >
              {label}
            </button>
          ))}
          <select
            className="timeline-tools__root"
            aria-label="排序方式"
            value={sort}
            onChange={(event) => setSort(event.target.value as SortMode)}
          >
            <option value="relevance">按相关度</option>
            <option value="name">按名称</option>
            <option value="mtime">按修改时间</option>
          </select>
        </div>
      ) : null}

      {error !== null ? (
        <p className="search-results__empty" role="alert">
          {error}
        </p>
      ) : searching ? (
        <div className="skeleton skeleton--compact" role="status" aria-label="正在搜索">
          <div className="skeleton__row" />
          <div className="skeleton__row" />
        </div>
      ) : visible.length === 0 ? (
        <p className="search-results__empty">
          {query.trim() === '' ? '输入关键字搜索已索引的文件' : '没有匹配的文件或文件夹'}
        </p>
      ) : (
        <ul className="search-results__list">
          {visible.map((hit) => (
            <li key={hit.path}>
              <div
                className="entry-row"
                role="button"
                tabIndex={0}
                title={hit.path}
                onDoubleClick={() => onOpen(hit)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onContextMenu(hit, event);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') onOpen(hit);
                }}
              >
                <span className="entry-row__icon" aria-hidden="true">
                  {hit.isDir ? <FolderIcon size={14} /> : <FileIcon size={14} />}
                </span>
                <span className="entry-row__main">
                  <span className="entry-row__name">{hit.name}</span>
                  <span className="entry-row__path">{hit.path}</span>
                </span>
                <span className="entry-row__meta">
                  {hit.isDir ? '文件夹' : formatSize(hit.size)}
                </span>
                {hit.mtime !== null ? (
                  <time className="entry-row__time" dateTime={hit.mtime}>
                    {formatTime(new Date(hit.mtime).getTime())}
                  </time>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
