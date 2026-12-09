/** 无边框便签的标题栏：拖拽区 + 置顶 / 最小化到托盘 / 关闭到托盘。 */
import type { ScanState } from '../lib/events';
import type { WindowMode } from '../hooks/useWindowMode';
import { ActivityIcon, CloseIcon, CollapseIcon, ExpandIcon, MinusIcon, PinIcon } from './icons';

const STATE_LABEL: Record<ScanState, string> = {
  online: '在线',
  offline: '离线',
  indexing: '索引中',
  idle: '空闲',
};

export interface TitleBarProps {
  status: ScanState;
  mode: WindowMode;
  pinned: boolean;
  onToggleMode: () => void;
  onTogglePin: () => void;
  onMinimize: () => void;
  onClose: () => void;
}

export function TitleBar({
  status,
  mode,
  pinned,
  onToggleMode,
  onTogglePin,
  onMinimize,
  onClose,
}: TitleBarProps) {
  const modeLabel = mode === 'note' ? '展开大窗口' : '收起为便签';
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar__brand" data-tauri-drag-region>
        <span className="titlebar__mark" aria-hidden="true">
          <ActivityIcon size={14} />
        </span>
        <span className="titlebar__name">文件动态</span>
        <span
          className={`titlebar__status-dot titlebar__status-dot--${status}`}
          title={`监控${STATE_LABEL[status]}`}
          aria-label={`监控${STATE_LABEL[status]}`}
        />
      </div>

      <div className="titlebar__actions">
        <button
          type="button"
          className="win-btn"
          onClick={onToggleMode}
          aria-label={modeLabel}
          title={modeLabel}
        >
          {mode === 'note' ? <ExpandIcon size={14} /> : <CollapseIcon size={14} />}
        </button>
        <button
          type="button"
          className={`win-btn${pinned ? ' win-btn--active' : ''}`}
          onClick={onTogglePin}
          aria-label={pinned ? '取消置顶' : '置顶窗口'}
          aria-pressed={pinned}
          title={pinned ? '取消置顶' : '置顶窗口'}
        >
          <PinIcon size={14} filled={pinned} />
        </button>
        <button
          type="button"
          className="win-btn"
          onClick={onMinimize}
          aria-label="最小化到托盘"
          title="最小化到托盘"
        >
          <MinusIcon size={14} />
        </button>
        <button
          type="button"
          className="win-btn win-btn--close"
          onClick={onClose}
          aria-label="关闭到托盘"
          title="关闭到托盘"
        >
          <CloseIcon size={14} />
        </button>
      </div>
    </header>
  );
}
