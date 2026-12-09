/**
 * 大窗口右侧摘要栏：状态 / 今日统计 / 共享目录 / 最近变更。
 *
 * 纯展示组件：不调用任何 invoke，也不做变更判定，数据全部由 App 传入。
 * - 「状态」只表达全局状态与 detail：后端没有 per-root 状态，不伪造单根状态；
 * - 「今日」只统计 receivedAt 落在今天的四类变更；
 * - 「最近变更」取时间线前 5 条真实变更（batch / recovered 汇总条目只出现在主列表）；
 * - 行点击打开、右键菜单的契约与 ChangeTimeline 保持一致。
 */
import type { MouseEvent } from 'react';
import type { ScanState } from '../lib/events';
import { formatClock, relativePath, sameDay } from '../lib/format';
import type { TimelineEntry } from '../lib/reducer';
import { ArrowRightIcon, PencilIcon, PlusIcon, RemoveIcon } from './icons';

const STATUS_LABEL: Record<ScanState, string> = {
  online: '在线',
  offline: '离线',
  indexing: '索引中',
  idle: '空闲',
};

const KIND_META = {
  added: { label: '新增', Icon: PlusIcon },
  modified: { label: '修改', Icon: PencilIcon },
  removed: { label: '删除', Icon: RemoveIcon },
  moved: { label: '移动', Icon: ArrowRightIcon },
} as const;

const TODAY_KINDS = ['added', 'modified', 'removed', 'moved'] as const;
type ChangeKind = (typeof TODAY_KINDS)[number];

/** 最近变更最多展示 5 条，避免侧栏与主列表重复堆积。 */
const RECENT_LIMIT = 5;

export interface RecentPanelTarget {
  path: string;
  name: string;
  isDir: boolean;
}

function isChangeKind(kind: TimelineEntry['kind']): kind is ChangeKind {
  return (TODAY_KINDS as readonly string[]).includes(kind);
}

export interface RecentPanelProps {
  timeline: TimelineEntry[];
  roots: string[];
  status: ScanState;
  statusDetail: string | null;
  unread: number;
  onMarkRead: () => void;
  onOpen: (path: string) => void;
  onContextMenu: (target: RecentPanelTarget, event: MouseEvent) => void;
}

export function RecentPanel({
  timeline,
  roots,
  status,
  statusDetail,
  unread,
  onMarkRead,
  onOpen,
  onContextMenu,
}: RecentPanelProps) {
  const now = Date.now();
  const todayCounts: Record<ChangeKind, number> = { added: 0, modified: 0, removed: 0, moved: 0 };
  const recent: TimelineEntry[] = [];
  for (const entry of timeline) {
    if (!isChangeKind(entry.kind)) continue;
    if (recent.length < RECENT_LIMIT) recent.push(entry);
    if (sameDay(entry.receivedAt, now)) todayCounts[entry.kind] += 1;
  }

  const detail = statusDetail !== null && statusDetail.trim() !== '' ? statusDetail : null;
  const unreadText = unread > 99 ? '99+' : String(unread);

  return (
    <aside className="recent-panel" aria-label="变更概览">
      <section className="recent-panel__section">
        <h3 className="recent-panel__title">状态</h3>
        <div className="recent-panel__status">
          <span className={`statusbar__dot statusbar__dot--${status}`} aria-hidden="true" />
          <span className="recent-panel__status-label">{STATUS_LABEL[status]}</span>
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
        </div>
        {detail === null ? null : (
          <p className="recent-panel__detail" title={detail}>
            {detail}
          </p>
        )}
      </section>

      <section className="recent-panel__section">
        <h3 className="recent-panel__title">今日</h3>
        <div className="recent-panel__stats">
          {TODAY_KINDS.map((kind) => (
            <span key={kind} className={`recent-panel__stat recent-panel__stat--${kind}`}>
              <span className="recent-panel__stat-label">{KIND_META[kind].label}</span>
              <span className="recent-panel__stat-count">{todayCounts[kind]}</span>
            </span>
          ))}
        </div>
      </section>

      <section className="recent-panel__section">
        <h3 className="recent-panel__title">
          共享目录
          {roots.length > 0 ? (
            <span className="recent-panel__title-note">{roots.length}</span>
          ) : null}
        </h3>
        {roots.length === 0 ? (
          <p className="recent-panel__empty">未配置共享</p>
        ) : (
          <ul className="recent-panel__roots">
            {roots.map((root) => (
              <li key={root} className="recent-panel__root" title={root}>
                {root}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="recent-panel__section">
        <h3 className="recent-panel__title">最近变更</h3>
        {recent.length === 0 ? (
          <p className="recent-panel__empty">暂无变更</p>
        ) : (
          <ul className="recent-panel__rows">
            {recent.map((entry) => {
              const kind = entry.kind as ChangeKind;
              const meta = KIND_META[kind];
              const Icon = meta.Icon;
              const name = entry.name !== '' ? entry.name : entry.path;
              return (
                <li key={entry.id} className="recent-panel__row-item">
                  <button
                    type="button"
                    className="recent-panel__row"
                    onClick={() => onOpen(entry.path)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      onContextMenu({ path: entry.path, name, isDir: entry.isDir }, event);
                    }}
                    aria-label={`打开 ${entry.path}`}
                    title={`${entry.path} · ${meta.label}`}
                  >
                    <span
                      className={`recent-panel__glyph recent-panel__glyph--${kind}`}
                      aria-hidden="true"
                    >
                      <Icon size={11} />
                    </span>
                    <span className="recent-panel__row-main">
                      <span className="recent-panel__row-name">{name}</span>
                      <span className="recent-panel__row-path">
                        {relativePath(entry.path, entry.root)}
                      </span>
                    </span>
                    <span className="recent-panel__row-time">{formatClock(entry.receivedAt)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </aside>
  );
}
