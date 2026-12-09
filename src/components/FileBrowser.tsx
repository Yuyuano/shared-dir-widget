/** 大窗口文件浏览：浏览已配置共享根内的真实目录，支持后退、刷新、双击打开。 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { browseDir, openPath, readableError, type BrowseEntry, type BrowseListing } from '../lib/api';
import { formatSize } from '../lib/format';
import { ChevronRightIcon, FileIcon, FolderIcon, RefreshIcon } from './icons';

export interface FileBrowserProps {
  roots: string[];
  onContextMenu: (entry: BrowseEntry, event: MouseEvent) => void;
  onError: (message: string) => void;
}

function isUnder(path: string, root: string): boolean {
  const foldedPath = path.replace(/[\\/]+$/, '').toLowerCase();
  const foldedRoot = root.replace(/[\\/]+$/, '').toLowerCase();
  return foldedPath === foldedRoot || foldedPath.startsWith(`${foldedRoot}\\`);
}

function rootLabel(root: string): string {
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('\\') || root;
}

export function FileBrowser({ roots, onContextMenu, onError }: FileBrowserProps) {
  const [path, setPath] = useState<string>(() => roots[0] ?? '');
  const [listing, setListing] = useState<BrowseListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const rootsKey = roots.join('\u0000');

  useEffect(() => {
    if (roots.length === 0) {
      setPath('');
      setListing(null);
      return;
    }
    if (path === '' || !roots.some((root) => isUnder(path, root))) {
      setPath(roots[0] ?? '');
    }
    // roots 内容变化时重新校验当前路径
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey]);

  const load = useCallback(
    async (target: string) => {
      if (target === '') return;
      const request = requestSeq.current + 1;
      requestSeq.current = request;
      setLoading(true);
      try {
        const data = await browseDir(target);
        if (requestSeq.current !== request) return;
        setListing(data);
        setError(null);
      } catch (browseError) {
        if (requestSeq.current !== request) return;
        setListing(null);
        setError(readableError(browseError));
      } finally {
        if (requestSeq.current === request) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (path !== '') void load(path);
  }, [load, path]);

  const activeRoot = useMemo(
    () => roots.find((root) => isUnder(path, root)) ?? roots[0] ?? '',
    [path, roots],
  );

  const segments = useMemo(() => {
    if (activeRoot === '' || path === '') return [];
    if (path.toLowerCase() === activeRoot.toLowerCase()) return [];
    return path
      .slice(activeRoot.length)
      .split(/[\\/]/)
      .filter((segment) => segment !== '');
  }, [activeRoot, path]);

  const navigateSegment = (index: number): void => {
    const suffix = segments.slice(0, index + 1).join('\\');
    setPath(`${activeRoot}\\${suffix}`);
  };

  const openEntry = async (entry: BrowseEntry): Promise<void> => {
    try {
      await openPath(entry.path, entry.isDir ? 'reveal' : 'open');
    } catch (openError) {
      onError(readableError(openError));
    }
  };

  return (
    <section className="browser" aria-label="文件浏览">
      <div className="browser__toolbar">
        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            if (listing?.parent != null) setPath(listing.parent);
          }}
          disabled={listing?.parent == null}
          aria-label="上一级"
          title="上一级"
        >
          <ChevronRightIcon size={14} className="browser__up" />
        </button>
        <nav className="breadcrumb" aria-label="当前路径">
          <button
            type="button"
            className="breadcrumb__crumb"
            title={roots.length > 1 ? '点击切换共享根目录' : activeRoot}
            aria-label={roots.length > 1 ? '切换共享根目录' : '当前共享根目录'}
            onClick={() => {
              if (roots.length <= 1) return;
              const index = roots.indexOf(activeRoot);
              setPath(roots[(index + 1) % roots.length] ?? roots[0] ?? '');
            }}
          >
            {rootLabel(activeRoot)}
            {roots.length > 1 ? ' ↻' : ''}
          </button>
          {segments.map((segment, index) => (
            <span className="breadcrumb__group" key={`${segment}-${index}`}>
              <ChevronRightIcon size={10} />
              <button
                type="button"
                className="breadcrumb__crumb"
                onClick={() => navigateSegment(index)}
              >
                {segment}
              </button>
            </span>
          ))}
        </nav>
        <button
          type="button"
          className={`icon-btn${loading ? ' is-spinning' : ''}`}
          onClick={() => void load(path)}
          disabled={loading}
          aria-label="刷新目录"
          title="刷新"
        >
          <RefreshIcon size={14} />
        </button>
      </div>

      {error !== null ? (
        <p className="browser__empty" role="alert">
          {error}
        </p>
      ) : loading && listing === null ? (
        <div className="skeleton skeleton--compact" role="status" aria-label="正在读取目录">
          <div className="skeleton__row" />
          <div className="skeleton__row" />
        </div>
      ) : listing === null || listing.entries.length === 0 ? (
        <p className="browser__empty">空目录</p>
      ) : (
        <ul className="browser__list">
          {listing.entries.map((entry) => (
            <li key={entry.path}>
              <div
                className={`entry-row${entry.isDir ? ' entry-row--dir' : ''}`}
                role="button"
                tabIndex={0}
                title={entry.path}
                onClick={() => {
                  if (entry.isDir) setPath(entry.path);
                }}
                onDoubleClick={() => {
                  if (!entry.isDir) void openEntry(entry);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onContextMenu(entry, event);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    if (entry.isDir) setPath(entry.path);
                    else void openEntry(entry);
                  }
                }}
              >
                <span className="entry-row__icon" aria-hidden="true">
                  {entry.isDir ? <FolderIcon size={14} /> : <FileIcon size={14} />}
                </span>
                <span className="entry-row__main">
                  <span className="entry-row__name">{entry.name}</span>
                </span>
                <span className="entry-row__meta">
                  {entry.isDir ? '文件夹' : formatSize(entry.size)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {listing?.truncated === true ? (
        <p className="browser__note">目录较大，仅显示前 500 项</p>
      ) : null}
    </section>
  );
}
