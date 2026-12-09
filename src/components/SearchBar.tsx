/** 大窗口顶部检索框：Ctrl+K 聚焦、Esc 清空、180ms 防抖由 hook 负责。 */
import type { RefObject } from 'react';
import { CloseIcon, SearchIcon } from './icons';

export interface SearchBarProps {
  query: string;
  searching: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (value: string) => void;
  onClear: () => void;
}

export function SearchBar({ query, searching, inputRef, onChange, onClear }: SearchBarProps) {
  return (
    <div className={`searchbar${searching ? ' is-searching' : ''}`} role="search">
      <SearchIcon size={14} />
      <input
        ref={inputRef}
        className="searchbar__input"
        type="search"
        value={query}
        placeholder="搜索已索引的文件 / 文件夹…"
        spellCheck={false}
        autoComplete="off"
        aria-label="搜索已索引的文件或文件夹"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClear();
          }
        }}
      />
      {query !== '' ? (
        <button type="button" className="searchbar__clear" onClick={onClear} aria-label="清空搜索">
          <CloseIcon size={12} />
        </button>
      ) : (
        <kbd className="searchbar__kbd">Ctrl K</kbd>
      )}
    </div>
  );
}
