/**
 * `scan://event` 的纯函数归约。
 *
 * 设计约束（docs/agent-guides/frontend-ui.md §2–§3、emit-and-events.md §6）：
 * - 时间线倒序、硬上限 500 条，超出丢弃最旧条目；
 * - 未知 / 畸形事件只忽略并计数，绝不抛异常，避免监听器失效；
 * - `recovered` 插入分隔条目，并把同根后续补报归入同一分组，直到 `status: online`；
 * - 事件只追加展示，不反向修改后端状态。
 */
import type { FileDto, ScanEvent, ScanState } from './events';
import type { ChangeDto } from './api';

/** 时间线硬上限：DOM 数量与内存都必须有界。 */
export const TIMELINE_LIMIT = 500;

export type TimelineKind = 'added' | 'modified' | 'removed' | 'moved' | 'batch' | 'recovered';

export interface BatchSummary {
  count: number;
  sample: FileDto[];
  huge: boolean;
}

export interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  root: string;
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: string | null;
  /** 本地接收时间（毫秒），用于倒序展示与日期分组；不依赖后端时间戳。 */
  receivedAt: number;
  /** 离线恢复分组 id：由 recovered 事件创建，直到同根 status: online 关闭。 */
  group?: string;
  /** 仅 `batch` 条目携带。 */
  batch?: BatchSummary;
  /** 仅 `moved` 条目携带。 */
  from?: string;
  /** 仅 `recovered` 分隔条目携带。 */
  missedCount?: number;
}

export interface RecoveryMarker {
  root: string;
  missedCount: number;
}

export interface UiState {
  status: ScanState;
  statusDetail: string | null;
  timeline: TimelineEntry[];
  /** 最近一次 recovered 标记（供状态条 / 测试观察）。 */
  recovery: RecoveryMarker | null;
  /** 折叠后的根路径 -> 当前恢复分组 id。 */
  activeGroups: Record<string, string>;
  unread: number;
  error: string | null;
  unknownEventCount: number;
  /** 条目 id 生成器，保证 key 稳定且可预测。 */
  seq: number;
  /** 是否已暂停（由后端状态同步）。 */
  paused: boolean;
}

export const initialState: UiState = {
  status: 'idle',
  statusDetail: null,
  timeline: [],
  recovery: null,
  activeGroups: {},
  unread: 0,
  error: null,
  unknownEventCount: 0,
  seq: 0,
  paused: false,
};

export type UiAction =
  | { type: 'scan-event'; event: ScanEvent; receivedAt?: number }
  | { type: 'restore-history'; changes: ChangeDto[] }
  | { type: 'set-paused'; paused: boolean }
  | { type: 'clear-timeline' }
  | { type: 'mark-read' }
  | { type: 'set-error'; message: string }
  | { type: 'clear-error' }
  | { type: 'reset' };

type EntryDraft = Omit<TimelineEntry, 'id' | 'receivedAt'>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function foldRoot(root: string): string {
  return root.replace(/[\\/]+$/, '').toLowerCase();
}

function normalizeState(value: unknown): ScanState | null {
  switch (value) {
    case 'online':
    case 'offline':
    case 'indexing':
    case 'idle':
      return value;
    default:
      return null;
  }
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function isFileDtoLike(value: unknown): value is FileDto {
  if (!isObject(value)) return false;
  return (
    typeof value.path === 'string' &&
    typeof value.name === 'string' &&
    typeof value.isDir === 'boolean' &&
    (value.size === null || typeof value.size === 'number') &&
    (value.mtime === null || typeof value.mtime === 'string')
  );
}

function markUnknown(state: UiState): UiState {
  return { ...state, unknownEventCount: state.unknownEventCount + 1 };
}

/** 把草稿条目插到时间线头部（倒序），并按上限裁剪。 */
function prependEntries(
  state: UiState,
  drafts: EntryDraft[],
  receivedAt: number,
): { state: UiState; entries: TimelineEntry[] } {
  let seq = state.seq;
  const entries: TimelineEntry[] = drafts.map((draft) => {
    const id = `${draft.kind}-${seq}`;
    seq += 1;
    return { ...draft, id, receivedAt };
  });
  return {
    state: {
      ...state,
      seq,
      timeline: [...entries, ...state.timeline].slice(0, TIMELINE_LIMIT),
    },
    entries,
  };
}

function groupTag(state: UiState, root: string): { group?: string } {
  const group = state.activeGroups[foldRoot(root)];
  return group === undefined ? {} : { group };
}

function reduceStatus(state: UiState, event: Extract<ScanEvent, { type: 'status' }>): UiState {
  const status = normalizeState(event.state);
  if (status === null) return markUnknown(state);
  const detail = typeof event.detail === 'string' && event.detail.trim() !== '' ? event.detail : null;
  const next: UiState = { ...state, status, statusDetail: detail };
  if (status === 'online' || status === 'idle') {
    // 恢复补报结束：关闭同根分组，之后的新事件不再带“恢复补报”标记
    return { ...next, activeGroups: {} };
  }
  return next;
}

function reduceRecovered(
  state: UiState,
  event: Extract<ScanEvent, { type: 'recovered' }>,
  receivedAt: number,
): UiState {
  const root = asString(event.root);
  if (root === '') return markUnknown(state);
  const missedCount = Math.max(0, Math.trunc(typeof event.missedCount === 'number' ? event.missedCount : 0));
  const draft: EntryDraft = {
    kind: 'recovered',
    root,
    path: root,
    name: root,
    isDir: true,
    size: null,
    mtime: null,
    missedCount,
  };
  const { state: next, entries } = prependEntries(state, [draft], receivedAt);
  const entry = entries[0];
  if (entry === undefined) return next;
  return {
    ...next,
    recovery: { root, missedCount },
    activeGroups: { ...next.activeGroups, [foldRoot(root)]: entry.id },
  };
}

function reduceFiles(
  state: UiState,
  event: Extract<ScanEvent, { type: 'added' | 'modified' }>,
  receivedAt: number,
): UiState {
  if (!Array.isArray(event.files)) return markUnknown(state);
  const root = asString(event.root);
  const tag = groupTag(state, root);
  const drafts: EntryDraft[] = [];
  for (const file of event.files) {
    if (!isFileDtoLike(file)) continue;
    const name = file.name !== '' ? file.name : basename(file.path);
    drafts.push({
      kind: event.type,
      root,
      path: file.path,
      name,
      isDir: file.isDir,
      size: typeof file.size === 'number' ? file.size : null,
      mtime: typeof file.mtime === 'string' ? file.mtime : null,
      ...tag,
    });
  }
  if (drafts.length === 0) return state;
  const { state: next } = prependEntries(state, drafts, receivedAt);
  return { ...next, unread: next.unread + drafts.length };
}

function reduceRemoved(
  state: UiState,
  event: Extract<ScanEvent, { type: 'removed' }>,
  receivedAt: number,
): UiState {
  if (!Array.isArray(event.paths)) return markUnknown(state);
  const root = asString(event.root);
  const tag = groupTag(state, root);
  const drafts: EntryDraft[] = [];
  const dirFlags = Array.isArray(event.isDir) ? event.isDir : [];
  event.paths.forEach((rawPath, index) => {
    const path = asString(rawPath);
    if (path === '') return;
    drafts.push({
      kind: 'removed',
      root,
      path,
      name: basename(path),
      // 后端可能不发 isDir（旧契约）；缺失时按文件展示，避免臆造目录。
      isDir: dirFlags[index] === true,
      size: null,
      mtime: null,
      ...tag,
    });
  });
  if (drafts.length === 0) return state;
  const { state: next } = prependEntries(state, drafts, receivedAt);
  return { ...next, unread: next.unread + drafts.length };
}

function reduceMoved(
  state: UiState,
  event: Extract<ScanEvent, { type: 'moved' }>,
  receivedAt: number,
): UiState {
  const root = asString(event.root);
  const to = asString(event.to);
  const from = asString(event.from);
  if (to === '') return markUnknown(state);
  const draft: EntryDraft = {
    kind: 'moved',
    root,
    path: to,
    name: basename(to),
    isDir: event.isDir === true,
    size: null,
    mtime: null,
    from,
    ...groupTag(state, root),
  };
  const { state: next } = prependEntries(state, [draft], receivedAt);
  return { ...next, unread: next.unread + 1 };
}

function reduceBatch(
  state: UiState,
  event: Extract<ScanEvent, { type: 'batch' }>,
  receivedAt: number,
): UiState {
  if (!Array.isArray(event.sample) || typeof event.count !== 'number') return markUnknown(state);
  const root = asString(event.root);
  const count = Math.max(0, Math.trunc(event.count));
  const sample = event.sample.filter(isFileDtoLike).slice(0, 20);
  const draft: EntryDraft = {
    kind: 'batch',
    root,
    path: root,
    name: `${count} 项变更`,
    isDir: false,
    size: null,
    mtime: null,
    batch: { count, sample, huge: event.huge === true },
    ...groupTag(state, root),
  };
  const { state: next } = prependEntries(state, [draft], receivedAt);
  return { ...next, unread: next.unread + 1 };
}

function reduceScanEvent(state: UiState, event: ScanEvent, receivedAt: number): UiState {
  if (!isObject(event)) return markUnknown(state);
  switch (event.type) {
    case 'status':
      return reduceStatus(state, event);
    case 'recovered':
      return reduceRecovered(state, event, receivedAt);
    case 'added':
    case 'modified':
      return reduceFiles(state, event, receivedAt);
    case 'removed':
      return reduceRemoved(state, event, receivedAt);
    case 'moved':
      return reduceMoved(state, event, receivedAt);
    case 'batch':
      return reduceBatch(state, event, receivedAt);
    default:
      return markUnknown(state);
  }
}

/**
 * 把持久化的历史（旧的在先）恢复进时间线。
 *
 * `ChangeDto` 与 `TimelineEntry` 形状不同，这里做一次显式映射；任何字段缺失都按
 * 空值处理，绝不抛异常（历史文件可能是旧版本写的）。
 */
function restoreHistory(state: UiState, changes: ChangeDto[]): UiState {
  if (changes.length === 0) return state;
  const drafts: EntryDraft[] = [];
  const times: number[] = [];
  for (const change of changes) {
    if (!isObject(change) || typeof change.path !== 'string' || change.path === '') continue;
    const kind = change.kind;
    if (kind !== 'added' && kind !== 'modified' && kind !== 'removed' && kind !== 'moved') continue;
    const at = typeof change.at === 'string' ? Date.parse(change.at) : Number.NaN;
    times.push(Number.isFinite(at) ? at : Date.now());
    drafts.push({
      kind,
      root: asString(change.root),
      path: change.path,
      name: asString(change.name) !== '' ? asString(change.name) : basename(change.path),
      isDir: change.isDir === true,
      size: typeof change.size === 'number' ? change.size : null,
      mtime: typeof change.mtime === 'string' ? change.mtime : null,
    });
  }
  if (drafts.length === 0) return state;

  // 旧的在前 → 依次插到头部，最终最新的在最前；receivedAt 用记录里的时间。
  let seq = state.seq;
  const restored: TimelineEntry[] = [];
  for (let index = drafts.length - 1; index >= 0; index -= 1) {
    const draft = drafts[index];
    const receivedAt = times[index] ?? Date.now();
    seq += 1;
    restored.push({ ...draft, id: `${draft.kind}-${seq}`, receivedAt });
  }
  return {
    ...state,
    seq,
    timeline: [...restored, ...state.timeline].slice(0, TIMELINE_LIMIT),
  };
}

export function reducer(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case 'scan-event':
      return reduceScanEvent(state, action.event, action.receivedAt ?? Date.now());
    case 'restore-history':
      return restoreHistory(state, action.changes);
    case 'set-paused':
      return state.paused === action.paused ? state : { ...state, paused: action.paused };
    case 'clear-timeline':
      return { ...state, timeline: [], unread: 0, recovery: null, activeGroups: {} };
    case 'mark-read':
      return state.unread === 0 ? state : { ...state, unread: 0 };
    case 'set-error': {
      const message = action.message.trim();
      return { ...state, error: message === '' ? null : message };
    }
    case 'clear-error':
      return state.error === null ? state : { ...state, error: null };
    case 'reset':
      return initialState;
    default:
      return state;
  }
}
