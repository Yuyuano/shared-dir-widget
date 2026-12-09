/** 大窗口检索结果：受控只读列表，双击打开、右键操作。 */
import type { MouseEvent } from 'react';
import type { SearchHit } from '../lib/api';
import { formatSize, formatTime } from '../lib/format';
import { FileIcon, FolderIcon } from './icons';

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
  return (
    <section className="search-results" aria-label="文件检索结果">
      <header className="search-results__head">
        <span className="search-results__title">检索结果</span>
        <span className="search-results__meta">
          {searching ? '搜索中…' : `${results.length} 个匹配`}
        </span>
      </header>

      {error !== null ? (
        <p className="search-results__empty" role="alert">
          {error}
        </p>
      ) : searching ? (
        <div className="skeleton skeleton--compact" role="status" aria-label="正在搜索">
          <div className="skeleton__row" />
          <div className="skeleton__row" />
        </div>
      ) : results.length === 0 ? (
        <p className="search-results__empty">
          {query.trim() === '' ? '输入关键字搜索已索引的文件' : '没有匹配的文件或文件夹'}
        </p>
      ) : (
        <ul className="search-results__list">
          {results.map((hit) => (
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
