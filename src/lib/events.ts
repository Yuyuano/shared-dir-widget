/**
 * `scan://event` 前端契约。
 *
 * 字段与 `src-tauri/src/model.rs` 中的 `FileDto` / `ScanEvent` 一一对应：
 * Rust 侧使用 `#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]`，
 * 因此事件对象形如 `{ type: "added", root, files }`、`{ type: "recovered", root, missedCount }`。
 *
 * 契约只做加法演进：新增字段必须可选；破坏性变更需同步升级后端、本文档与 docs/architecture.md §6。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

/** 单个文件 / 目录快照；目录与删除样本的 size 为 null。 */
export interface FileDto {
  /** 规范化后的展示路径（UNC 或绝对路径）。 */
  path: string;
  /** 展示名，保留真实大小写。 */
  name: string;
  isDir: boolean;
  size: number | null;
  /** RFC3339（UTC），未知为 null。 */
  mtime: string | null;
}

export type ScanState = 'online' | 'offline' | 'indexing' | 'idle';

export type ScanEvent =
  | { type: 'added'; root: string; files: FileDto[] }
  | { type: 'modified'; root: string; files: FileDto[] }
  | {
      type: 'removed';
      root: string;
      paths: string[];
      /** 与 `paths` 一一对应；旧后端不发送该可选字段。 */
      isDir?: boolean[];
    }
  | { type: 'moved'; root: string; from: string; to: string; isDir: boolean }
  | { type: 'batch'; root: string; count: number; sample: FileDto[]; huge?: boolean }
  | { type: 'status'; state: ScanState; detail?: string }
  | { type: 'recovered'; root: string; missedCount: number };

/** Rust 侧 `AppHandle::emit("scan://event", ...)` 使用的固定事件名。 */
export const SCAN_EVENT_NAME = 'scan://event';

export const SCAN_STATES: readonly ScanState[] = ['online', 'offline', 'indexing', 'idle'];

/** 与 `src-tauri/src/config.rs` 的 `ScanConfig` 对齐（serde camelCase）。 */
export interface ScanConfig {
  schemaVersion: number;
  /** 规范化后的 UNC / 绝对路径。 */
  roots: string[];
  pollFullIntervalSecs: number;
  stabilityChecks: number;
  offlineBackoff: number[];
  batchThreshold: number;
  hugeBatchThreshold: number;
  emitWindowMs: number;
  maxEntriesPerRoot: number;
  /** 全局排除规则（glob，大小写不敏感）；命中条目既不进索引也不发事件。 */
  excludePatterns: string[];
}

/** 与 Rust 端默认值保持一致（docs/architecture.md §7）。 */
export const DEFAULT_SCAN_CONFIG: ScanConfig = {
  schemaVersion: 1,
  roots: [],
  pollFullIntervalSecs: 300,
  stabilityChecks: 2,
  offlineBackoff: [5, 10, 20, 40, 60],
  batchThreshold: 200,
  hugeBatchThreshold: 200_000,
  emitWindowMs: 500,
  maxEntriesPerRoot: 500_000,
  excludePatterns: [],
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isScanState(value: unknown): value is ScanState {
  return typeof value === 'string' && (SCAN_STATES as readonly string[]).includes(value);
}

export function isFileDto(value: unknown): value is FileDto {
  if (!isObject(value)) return false;
  return (
    typeof value.path === 'string' &&
    typeof value.name === 'string' &&
    typeof value.isDir === 'boolean' &&
    (value.size === null || typeof value.size === 'number') &&
    (value.mtime === null || typeof value.mtime === 'string')
  );
}

function isFileDtoArray(value: unknown): value is FileDto[] {
  return Array.isArray(value) && value.every(isFileDto);
}

/** 严格的运行期校验：只认可契约内的事件与字段类型。 */
export function isScanEvent(value: unknown): value is ScanEvent {
  if (!isObject(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'added':
    case 'modified':
      return typeof value.root === 'string' && isFileDtoArray(value.files);
    case 'removed':
      return (
        typeof value.root === 'string' &&
        Array.isArray(value.paths) &&
        value.paths.every((path) => typeof path === 'string') &&
        (value.isDir === undefined ||
          (Array.isArray(value.isDir) && value.isDir.every((flag) => typeof flag === 'boolean')))
      );
    case 'moved':
      return (
        typeof value.root === 'string' &&
        typeof value.from === 'string' &&
        typeof value.to === 'string' &&
        typeof value.isDir === 'boolean'
      );
    case 'batch':
      return (
        typeof value.root === 'string' &&
        typeof value.count === 'number' &&
        isFileDtoArray(value.sample) &&
        (value.huge === undefined || typeof value.huge === 'boolean')
      );
    case 'status':
      return isScanState(value.state) && (value.detail === undefined || typeof value.detail === 'string');
    case 'recovered':
      return typeof value.root === 'string' && typeof value.missedCount === 'number';
    default:
      return false;
  }
}

/**
 * 订阅 `scan://event`，返回解绑函数。
 *
 * 只转发「带字符串 type 的对象」：未知 `type` 也交给 reducer —— 由 reducer 统一忽略并计数
 * （见 docs/agent-guides/frontend-ui.md §3），这样监听器本身永远不会因异常负载而失效。
 */
export async function listenScanEvents(handler: (event: ScanEvent) => void): Promise<UnlistenFn> {
  const unlisten = await listen<unknown>(SCAN_EVENT_NAME, (event) => {
    const payload: unknown = event.payload;
    if (isObject(payload) && typeof payload.type === 'string') {
      handler(payload as ScanEvent);
      return;
    }
    // 契约外负载（非对象 / 缺少 type）不进入状态，避免污染时间线
  });
  return unlisten;
}
