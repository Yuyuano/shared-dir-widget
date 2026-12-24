/**
 * 挂件主界面：
 * - note 模式：只读小窗，变更流（新条目入场动画）；
 * - large 模式：变更 / 浏览双页签、索引检索、右侧摘要侧栏（状态 / 今日 / 共享 / 最近），设置。
 * 标题栏负责拖拽与窗口动作，事件接入统一交给 useScanEvents。
 * 根节点带 `data-active`（亚克力焦点双态）与 `data-resizing`（尺寸过渡期间抑制交互）。
 */
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { ChangeTimeline } from './components/ChangeTimeline';
import { BackgroundBackdrop } from './components/BackgroundBackdrop';
import { ContextMenu, type ContextMenuState } from './components/ContextMenu';
import { DiagnosticsPanel } from './components/DiagnosticsPanel';
import {
  EMPTY_FILTER,
  TimelineToolbar,
  filterTimeline,
  type TimelineFilter,
} from './components/TimelineToolbar';
import { FileBrowser } from './components/FileBrowser';
import { RecentPanel } from './components/RecentPanel';
import { SearchBar } from './components/SearchBar';
import { SearchResults } from './components/SearchResults';
import { SettingsPanel } from './components/SettingsPanel';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { useFileSearch } from './hooks/useFileSearch';
import { useBackground } from './hooks/useBackground';
import { useScanEvents } from './hooks/useScanEvents';
import { useWindowChrome } from './hooks/useWindowChrome';
import { useWindowFocus } from './hooks/useWindowFocus';
import { useWindowMode } from './hooks/useWindowMode';
import { useNotifications } from './hooks/useNotifications';
import {
  openPath,
  readableError,
  rescanNow,
  setPaused as setPausedCommand,
  type SearchHit,
} from './lib/api';
import { hasVisibleBackdrop } from './lib/background';
import type { ScanConfig } from './lib/events';
import { initialState, reducer } from './lib/reducer';

type LargeTab = 'changes' | 'browse' | 'diagnostics';

interface MenuTarget {
  path: string;
  name: string;
  isDir: boolean;
}

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  // 用 ref 桥接“事件 → 通知”，使监听回调保持稳定（不因 hook 返回值变化而重建）。
  const notifyRef = useRef<(event: import('./lib/events').ScanEvent) => void>(() => {});
  const { config, listening, failure, retry, setConfig } = useScanEvents(
    dispatch,
    (event) => notifyRef.current(event),
  );
  const background = useBackground();
  const seamlessResize = hasVisibleBackdrop(background.settings, background.customImage);
  const chrome = useWindowChrome();
  const { mode, setMode, toggleMode, resizing } = useWindowMode({ seamless: seamlessResize });
  const active = useWindowFocus();
  const notifications = useNotifications({ windowActive: active, paused: state.paused });
  // 通知只依赖最新一次事件：用 ref 桥接，避免把 handleEvent 塞进监听回调造成重订阅。
  notifyRef.current = notifications.handleEvent;
  const search = useFileSearch();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [tab, setTab] = useState<LargeTab>('changes');
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [filter, setFilter] = useState<TimelineFilter>(EMPTY_FILTER);
  /** 右键菜单“忽略此类”暂存的规则，打开设置后由面板消费。 */
  const [pendingExclude, setPendingExclude] = useState<string | null>(null);
  const autoOpenedSettingsRef = useRef(false);
  const roots = config?.roots ?? [];

  // 首次读到「没有根目录」的配置时自动切到大窗口并打开设置
  useEffect(() => {
    if (autoOpenedSettingsRef.current || config === null) return;
    autoOpenedSettingsRef.current = true;
    if (config.roots.length === 0) {
      setMode('large');
      setSettingsOpen(true);
    }
  }, [config, setMode]);

  // 便签模式不承载设置/检索/右键菜单
  useEffect(() => {
    if (mode !== 'note') return;
    setSettingsOpen(false);
    setMenu(null);
    search.clear();
  }, [mode, search.clear]);

  // Ctrl+K 聚焦检索（仅大窗口）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (mode !== 'large') return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mode]);

  const handleRescan = useCallback(async () => {
    setRescanning(true);
    dispatch({ type: 'clear-error' });
    try {
      await rescanNow();
    } catch (error) {
      dispatch({ type: 'set-error', message: readableError(error) });
    } finally {
      setRescanning(false);
    }
  }, []);

  const handleMarkRead = useCallback(() => {
    dispatch({ type: 'mark-read' });
  }, []);

  /**
   * “忽略此类文件”：把规则追加到配置草稿并打开设置，让用户确认后保存。
   * 不在菜单里直接落盘——排除规则会影响索引范围，必须显式确认。
   */
  const handleSuggestExclude = useCallback((pattern: string) => {
    setMode('large');
    setSettingsOpen(true);
    setPendingExclude(pattern);
  }, [setMode]);

  const handleTogglePause = useCallback(async () => {
    const next = !state.paused;
    // 乐观更新：暂停是即时反馈，失败再回滚并提示。
    dispatch({ type: 'set-paused', paused: next });
    dispatch({ type: 'clear-error' });
    try {
      await setPausedCommand(next);
    } catch (error) {
      dispatch({ type: 'set-paused', paused: !next });
      dispatch({ type: 'set-error', message: readableError(error) });
    }
  }, [state.paused]);

  const handleOpenSettings = useCallback(() => {
    setMode('large');
    setSettingsOpen(true);
  }, [setMode]);

  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const handleSaved = useCallback(
    (next: ScanConfig) => {
      setConfig(next);
    },
    [setConfig],
  );

  const handleError = useCallback((message: string) => {
    dispatch({ type: 'set-error', message });
  }, []);

  const showMenu = useCallback((target: MenuTarget, event: MouseEvent) => {
    setMenu({
      path: target.path,
      name: target.name,
      isDir: target.isDir,
      x: event.clientX,
      y: event.clientY,
    });
  }, []);

  const openTarget = useCallback(
    async (path: string): Promise<void> => {
      try {
        await openPath(path, 'open');
      } catch (error) {
        dispatch({ type: 'set-error', message: readableError(error) });
      }
    },
    [],
  );

  const handleOpenPath = useCallback(
    (path: string): void => {
      void openTarget(path);
    },
    [openTarget],
  );

  const handleOpenSearchHit = useCallback(
    (hit: SearchHit): void => {
      handleOpenPath(hit.path);
    },
    [handleOpenPath],
  );

  const handleTab = useCallback(
    (next: LargeTab) => {
      setTab(next);
      search.clear();
    },
    [search.clear],
  );

  const loading = !listening || config === null;
  const rootCount = roots.length;
  const hasQuery = search.query.trim() !== '';

  return (
    <div className="app-frame">
      <div
        className={`app app--${mode}${state.status === 'offline' ? ' app--offline' : ''}`}
        data-active={active ? 'true' : 'false'}
        data-resizing={resizing ? 'true' : 'false'}
        data-seamless-resize={seamlessResize ? 'true' : 'false'}
        data-background={background.settings.choice}
      >
        <BackgroundBackdrop
          choice={background.settings.choice}
          image={background.customImage}
          blur={background.settings.blur}
          transparency={background.settings.transparency}
          dim={background.settings.dim}
          brightness={background.settings.brightness}
          saturation={background.settings.saturation}
          crop={background.crop}
          mode={mode}
        />
        <div className="app__accent" aria-hidden="true" />
        <TitleBar
          status={state.status}
          mode={mode}
          pinned={chrome.pinned}
          onToggleMode={toggleMode}
          onTogglePin={chrome.togglePinned}
          onMinimize={chrome.minimizeToTray}
          onClose={chrome.closeToTray}
        />

        <StatusBar
          status={state.status}
          detail={state.statusDetail}
          unread={state.unread}
          rescanning={rescanning}
          canRescan={state.status !== 'idle'}
          rootCount={rootCount}
          compact={mode === 'note'}
          paused={state.paused}
          onTogglePause={() => void handleTogglePause()}
          onRescan={() => void handleRescan()}
          onMarkRead={handleMarkRead}
          onOpenSettings={handleOpenSettings}
        />

        {state.error !== null ? (
          <div className="error-bar" role="alert">
            <span className="error-bar__text">{state.error}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => dispatch({ type: 'clear-error' })}
            >
              知道了
            </button>
          </div>
        ) : null}

        {!settingsOpen && background.error !== null ? (
          <div className="error-bar" role="alert">
            <span className="error-bar__text">{background.error}</span>
            <button type="button" className="btn btn--sm" onClick={background.clearError}>
              知道了
            </button>
          </div>
        ) : null}

        <div className="app-body">
          <div className="content-column">
            {mode === 'large' ? (
              <div className="toolbar">
                <div className="tabs" role="tablist" aria-label="大窗口视图">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'changes'}
                    className={`tab${tab === 'changes' ? ' tab--active' : ''}`}
                    onClick={() => handleTab('changes')}
                  >
                    变更
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'browse'}
                    className={`tab${tab === 'browse' ? ' tab--active' : ''}`}
                    onClick={() => handleTab('browse')}
                  >
                    浏览
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'diagnostics'}
                    className={`tab${tab === 'diagnostics' ? ' tab--active' : ''}`}
                    onClick={() => handleTab('diagnostics')}
                  >
                    诊断
                  </button>
                </div>
                <SearchBar
                  query={search.query}
                  searching={search.searching}
                  inputRef={searchInputRef}
                  onChange={search.setQuery}
                  onClear={search.clear}
                />
              </div>
            ) : null}

            <main className={`app__main${mode === 'large' ? ' app__main--large' : ''}`}>
              {failure !== null ? (
                <div className="empty" role="alert">
                  <p className="empty__title">监控未能启动</p>
                  <p className="empty__hint">
                    {failure === 'listen'
                      ? '事件监听注册失败，请重试或重启应用。'
                      : failure === 'config'
                        ? '读取配置失败，请检查配置目录权限。'
                        : '启动扫描失败，请检查共享目录是否可访问。'}
                  </p>
                  <button type="button" className="btn btn--primary btn--sm" onClick={retry}>
                    重试启动
                  </button>
                </div>
              ) : loading ? (
                <div className="skeleton" role="status" aria-label="正在连接监控服务">
                  <div className="skeleton__row" />
                  <div className="skeleton__row" />
                  <div className="skeleton__row" />
                </div>
              ) : mode === 'large' && hasQuery ? (
                <SearchResults
                  query={search.query}
                  results={search.results}
                  searching={search.searching}
                  error={search.error}
                  onOpen={handleOpenSearchHit}
                  onContextMenu={(hit, event) =>
                    showMenu({ path: hit.path, name: hit.name, isDir: hit.isDir }, event)
                  }
                />
              ) : mode === 'large' && tab === 'diagnostics' ? (
                <DiagnosticsPanel onError={handleError} />
              ) : mode === 'large' && tab === 'browse' ? (
                <FileBrowser
                  roots={roots}
                  onContextMenu={(entry, event) =>
                    showMenu({ path: entry.path, name: entry.name, isDir: entry.isDir }, event)
                  }
                  onError={handleError}
                />
              ) : (
                <>
                  {mode === 'large' ? (
                    <TimelineToolbar
                      entries={state.timeline}
                      roots={roots}
                      filter={filter}
                      onChange={setFilter}
                    />
                  ) : null}
                  <ChangeTimeline
                    timeline={filterTimeline(state.timeline, mode === 'large' ? filter : EMPTY_FILTER)}
                    hasRoots={rootCount > 0}
                    compact={mode === 'note'}
                    onOpenSettings={handleOpenSettings}
                    onContextMenu={
                      mode === 'large'
                        ? (target, event) => showMenu(target, event)
                        : undefined
                    }
                  />
                </>
              )}
            </main>
          </div>

          {mode === 'large' ? (
            <RecentPanel
              timeline={state.timeline}
              roots={roots}
              status={state.status}
              statusDetail={state.statusDetail}
              unread={state.unread}
              onMarkRead={handleMarkRead}
              onOpen={handleOpenPath}
              onContextMenu={(target, event) => showMenu(target, event)}
            />
          ) : null}
        </div>

        {mode === 'large' ? (
          <footer className="appfooter">
            <span className="appfooter__item">
              {rootCount > 0 ? `${rootCount} 个共享` : '未配置共享'}
            </span>
            <span className="appfooter__dot" aria-hidden="true" />
            <span className="appfooter__item">
              {state.paused
                ? '提醒已暂停'
                : state.status === 'online'
                  ? '持续提醒中'
                  : state.status === 'idle'
                    ? '未在监控'
                    : '处理中'}
            </span>
            <span className="appfooter__spacer" />
            <span className="appfooter__item appfooter__item--muted">
              {chrome.pinned ? '已置顶' : '未置顶'}
            </span>
          </footer>
        ) : null}

        {mode === 'large' && settingsOpen && config !== null ? (
          <div
            className="settings-overlay"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setSettingsOpen(false);
            }}
          >
            <SettingsPanel
              config={config}
              background={background}
              notifications={notifications}
              onClose={handleCloseSettings}
              onSaved={handleSaved}
              onError={handleError}
              onClearedHistory={() => dispatch({ type: 'clear-timeline' })}
              pendingExclude={pendingExclude}
              onConsumePendingExclude={() => setPendingExclude(null)}
            />
          </div>
        ) : null}

        {mode === 'large' && menu !== null ? (
          <ContextMenu
            target={menu}
            onClose={() => setMenu(null)}
            onError={handleError}
            onSuggestExclude={handleSuggestExclude}
          />
        ) : null}
      </div>
    </div>
  );
}
