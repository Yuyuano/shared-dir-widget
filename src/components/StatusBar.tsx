/** 紧凑状态条：状态、detail、未读与两个图标动作；离线横幅常驻。 */
import { memo } from 'react';
import type { ScanState } from '../lib/events';
import { OfflineBanner } from './OfflineBanner';
import { PauseIcon, PlayIcon, RefreshIcon, SettingsIcon } from './icons';

const STATUS_LABEL: Record<ScanState, string> = {
  online: '在线',
  offline: '离线',
  indexing: '索引中',
  idle: '空闲',
};

export interface StatusBarProps {
  status: ScanState;
  detail: string | null;
  unread: number;
  rescanning: boolean;
  canRescan: boolean;
  rootCount?: number;
  compact?: boolean;
  /** 是否处于暂停状态（暂停时按钮显示“恢复”，状态点走 idle 样式）。 */
  paused?: boolean;
  onTogglePause?: () => void;
  onRescan: () => void;
  onMarkRead: () => void;
  onOpenSettings: () => void;
}

export const StatusBar = memo(function StatusBar({
  status,
  detail,
  unread,
  rescanning,
  canRescan,
  rootCount,
  compact = false,
  paused = false,
  onTogglePause,
  onRescan,
  onMarkRead,
  onOpenSettings,
}: StatusBarProps) {
  const unreadText = unread > 99 ? '99+' : String(unread);
  const effectiveStatus = paused ? 'idle' : status;
  return (
    <section className="statusbar" aria-label="监控状态">
      <div className="statusbar__row">
        <span
          className={`statusbar__dot statusbar__dot--${effectiveStatus}`}
          aria-hidden="true"
        />
        <span className="statusbar__label" role="status" aria-live="polite">
          {paused ? '已暂停' : STATUS_LABEL[status]}
        </span>
        {detail !== null && detail.trim() !== '' ? (
          <span className="statusbar__detail" title={detail}>
            {detail}
          </span>
        ) : rootCount !== undefined && rootCount > 0 ? (
          <span className="statusbar__roots">{rootCount} 个共享</span>
        ) : null}
        <span className="statusbar__spacer" />
        {unread > 0 ? (
          <button
            type="button"
            className="unread-chip"
            onClick={onMarkRead}
            aria-label={`${unread} 条未读变更，点击标记为已读`}
            title="标记为已读"
          >
            <span className="unread-chip__count">{unreadText}</span>
            <span className="unread-chip__label">未读</span>
          </button>
        ) : null}
        {compact ? null : (
          <>
            {onTogglePause !== undefined ? (
              <button
                type="button"
                className={`icon-btn${paused ? ' is-active' : ''}`}
                onClick={onTogglePause}
                aria-label={paused ? '恢复提醒' : '暂停提醒'}
                aria-pressed={paused}
                title={paused ? '恢复提醒' : '暂停提醒'}
              >
                {paused ? <PlayIcon size={14} /> : <PauseIcon size={14} />}
              </button>
            ) : null}
            <button
              type="button"
              className={`icon-btn${rescanning ? ' is-spinning' : ''}`}
              onClick={onRescan}
              disabled={rescanning || !canRescan}
              aria-label="立即校验"
              title={rescanning ? '校验中…' : '立即校验'}
            >
              <RefreshIcon size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenSettings}
              aria-label="打开设置"
              title="设置"
            >
              <SettingsIcon size={14} />
            </button>
          </>
        )}
      </div>
      {status === 'offline' ? <OfflineBanner detail={detail} /> : null}
    </section>
  );
});
