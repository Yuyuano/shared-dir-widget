/**
 * 便签式变更流：按接收时间倒序、按日期分组，单行高密度展示。
 * 500 条硬上限由 reducer 保证，这里再截断一次并只渲染有界 DOM。
 *
 * 新条目入场动画（这是「变更提示」的核心反馈，不是排行榜）：
 * - 首次渲染只登记 id，不播动画（避免刷新时整屏闪烁）；
 * - 之后每次时间线变化，把未登记的条目判定为「新到」，打一帧 `change--enter`，
 *   `animationend` 后移除；
 * - 同一次变化新增超过 `ENTER_ANIMATION_LIMIT` 条时整批不播，避免大拷贝抖动；
 * - 记忆集合随时间线裁剪，保证有界。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import {
  copyText,
  formatClock,
  formatCount,
  formatDay,
  formatSize,
  relativePath,
  sameDay,
} from '../lib/format';
import { TIMELINE_LIMIT, type TimelineEntry } from '../lib/reducer';
import { BatchCard } from './BatchCard';
import { RecoveryDivider } from './RecoveryDivider';
import {
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  RemoveIcon,
} from './icons';

const KIND_META = {
  added: { label: '新增', Icon: PlusIcon, tone: 'added' },
  modified: { label: '修改', Icon: PencilIcon, tone: 'modified' },
  removed: { label: '删除', Icon: RemoveIcon, tone: 'removed' },
  moved: { label: '移动', Icon: ArrowRightIcon, tone: 'moved' },
} as const;

/** 单次渲染新增超过这个数量就不播逐条动画（大拷贝防抖）。 */
const ENTER_ANIMATION_LIMIT = 8;

/** 兜底清理入场标记：`prefers-reduced-motion` 下 animationend 不会触发。 */
const ENTER_SETTLE_MS = 760;

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

function kindMeta(kind: TimelineEntry['kind']) {
  return kind === 'added' || kind === 'modified' || kind === 'removed' || kind === 'moved'
    ? KIND_META[kind]
    : null;
}

const ChangeRow = memo(function ChangeRow({
  entry,
  entering,
  onEnterEnd,
  onContextMenu,
}: {
  entry: TimelineEntry;
  entering: boolean;
  onEnterEnd: (id: string) => void;
  onContextMenu?: (target: { path: string; name: string; isDir: boolean }, event: MouseEvent) => void;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const meta = kindMeta(entry.kind);
  if (meta === null) return null;
  const { Icon } = meta;

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(entry.path);
    setCopyState(ok ? 'ok' : 'fail');
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopyState('idle'), 1500);
  };

  const copyLabel = copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制路径';
  const name = entry.name !== '' ? entry.name : entry.path;
  const kindDetail = entry.isDir ? '文件夹' : formatSize(entry.size);

  return (
    <article
      className={`change change--${meta.tone}${entering ? ' change--enter' : ''}`}
      title={entry.path}
      onAnimationEnd={
        entering
          ? () => {
              onEnterEnd(entry.id);
            }
          : undefined
      }
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event) => {
              event.preventDefault();
              onContextMenu({ path: entry.path, name, isDir: entry.isDir }, event);
            }
      }
    >
      <span className="change__glyph" aria-hidden="true">
        <Icon size={13} />
      </span>
      <div className="change__main">
        <div className="change__line">
          <span className="change__name">{name}</span>
          <span className="change__time">{formatClock(entry.receivedAt)}</span>
        </div>
        <div className="change__sub">
          <span className="change__kind">{meta.label}</span>
          {entry.isDir ? <FolderIcon size={11} /> : <FileIcon size={11} />}
          <span className="change__path">{relativePath(entry.path, entry.root)}</span>
          <span className="change__size">{kindDetail}</span>
        </div>
      </div>
      <button
        type="button"
        className={`change__copy${copyState === 'ok' ? ' is-ok' : ''}`}
        onClick={() => {
          void handleCopy();
        }}
        aria-label={`复制路径：${entry.path}`}
        title={copyLabel}
      >
        {copyState === 'ok' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      </button>
    </article>
  );
});

export interface ChangeTimelineProps {
  timeline: TimelineEntry[];
  /** 是否已配置根目录，用于区分空状态文案。 */
  hasRoots: boolean;
  /** 便签只读模式：隐藏复制等操作，减少视觉噪声。 */
  compact?: boolean;
  onOpenSettings?: () => void;
  onContextMenu?: (target: { path: string; name: string; isDir: boolean }, event: MouseEvent) => void;
}

export function ChangeTimeline({
  timeline,
  hasRoots,
  compact = false,
  onOpenSettings,
  onContextMenu,
}: ChangeTimelineProps) {
  // 已见过的条目 id：只用于判定「哪些是新到的」，不参与渲染
  const seenRef = useRef<Set<string>>(new Set());
  const primedRef = useRef(false);
  const [entering, setEntering] = useState<ReadonlySet<string>>(EMPTY_IDS);

  // 用 layout effect：状态更新在浏览器绘制前完成，新行首帧就是动画起点，不会闪一下再动
  useLayoutEffect(() => {
    const ids = new Set<string>();
    const fresh: string[] = [];
    for (const entry of timeline) {
      ids.add(entry.id);
      if (!seenRef.current.has(entry.id)) fresh.push(entry.id);
    }
    // 随时间线裁剪记忆集合，避免无界增长
    for (const id of seenRef.current) {
      if (!ids.has(id)) seenRef.current.delete(id);
    }
    for (const id of ids) seenRef.current.add(id);

    if (!primedRef.current) {
      primedRef.current = true;
      return;
    }
    if (fresh.length === 0) return;
    if (fresh.length > ENTER_ANIMATION_LIMIT) {
      // 大拷贝：整批不播动画，避免列表抖动
      setEntering((current) => (current.size === 0 ? current : EMPTY_IDS));
      return;
    }
    setEntering(new Set(fresh));
  }, [timeline]);

  const handleEnterEnd = useCallback((id: string) => {
    setEntering((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }, []);

  // 兜底：reduced-motion 或动画被系统取消时，仍然清掉标记
  useEffect(() => {
    if (entering.size === 0) return;
    const timer = window.setTimeout(() => setEntering(EMPTY_IDS), ENTER_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [entering]);

  if (timeline.length === 0) {
    return (
      <div className="empty" role="status">
        <span className="empty__glyph" aria-hidden="true">
          <FolderIcon size={26} />
        </span>
        <p className="empty__title">{hasRoots ? '暂无变更' : '尚未配置共享目录'}</p>
        <p className="empty__hint">
          {hasRoots
            ? '新增、修改、删除、移动会实时出现在这里。'
            : '添加一个共享路径，例如 \\\\server\\share，开始持续提醒。'}
        </p>
        {!hasRoots && onOpenSettings !== undefined ? (
          <button type="button" className="btn btn--primary btn--sm" onClick={onOpenSettings}>
            添加共享目录
          </button>
        ) : null}
      </div>
    );
  }

  const items = timeline.slice(0, TIMELINE_LIMIT);

  return (
    <div className={`timeline-wrap${compact ? ' timeline-wrap--compact' : ''}`}>
      <ol className="timeline" aria-label="变更时间线">
        {items.map((entry, index) => {
          const previous = index > 0 ? items[index - 1] : undefined;
          const showDay = previous === undefined || !sameDay(previous.receivedAt, entry.receivedAt);
          const dayCount = showDay
            ? items.filter((candidate) => sameDay(candidate.receivedAt, entry.receivedAt)).length
            : 0;
          return (
            <li key={entry.id} className="timeline__item">
              {showDay ? (
                <h3 className="timeline__day">
                  <span>{formatDay(entry.receivedAt)}</span>
                  <span className="timeline__day-count">{formatCount(dayCount)} 条</span>
                </h3>
              ) : null}
              {entry.kind === 'recovered' ? (
                <RecoveryDivider
                  root={entry.root}
                  missedCount={entry.missedCount ?? 0}
                  receivedAt={entry.receivedAt}
                />
              ) : entry.kind === 'batch' && entry.batch !== undefined ? (
                <BatchCard batch={entry.batch} receivedAt={entry.receivedAt} />
              ) : (
                <ChangeRow
                  entry={entry}
                  entering={entering.has(entry.id)}
                  onEnterEnd={handleEnterEnd}
                  onContextMenu={onContextMenu}
                />
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
