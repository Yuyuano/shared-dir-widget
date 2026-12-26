/**
 * Tauri 命令封装。
 *
 * 命令签名见 docs/architecture.md §6 与 docs/agent-guides/tauri-shell.md §3：
 * - `start_scan(roots, config)`、`stop_scan()`、`get_status()`、`get_config()`
 * - `get_recent_changes(limit)`、`rescan_now(root)`、`update_config(config)`
 * - `search_files(query, limit)`、`browse_dir(path)`、`open_path(path, action)`
 * - `set_window_mode(mode, animate)`：窗口尺寸与过渡由 Rust 负责
 *
 * Tauri v2 默认把命令参数名转换为 camelCase，因此这里统一使用 camelCase 参数键。
 * 所有异常都会被归一为可直接展示的 `CommandError.message`，UI 不得把原始对象拼进 DOM。
 */
import { invoke } from '@tauri-apps/api/core';
import type { ScanConfig, ScanState } from './events';

/** 根的信号来源：实时通知，或通知不可用后的降级轮询。 */
export type SignalMode = 'notify' | 'pollOnly';

/** `get_status` 返回的单根状态（Rust `RootStatus`）。 */
export interface RootStatus {
  root: string;
  state: ScanState;
  detail: string | null;
  totalEntries: number;
  pending: number;
  lastFullScanAt: string | null;
  nextRetrySecs: number | null;
  /** 当前信号来源；`pollOnly` 表示只能靠定时全量校验，不承诺实时。 */
  signalMode: SignalMode;
  degradedCount: number;
  skippedDeletes: number;
  readdirFailures: number;
  untrustedCount: number;
  lastScanMs: number | null;
  pendingDropped: number;
}

/** `get_status` 返回快照（Rust `ScanStatus`），`state` 为 null 时按 idle 处理。 */
export interface ScanStatus {
  state: ScanState | null;
  roots: RootStatus[];
  totalEntries: number;
  pendingCount: number;
  detail: string | null;
  /** 用户是否暂停了监控。 */
  paused: boolean;
  /** 变更历史写入 / 清理失败时的最近错误（正常为 null）。 */
  historyError: string | null;
}

/** `probe_roots` 的单项结果。 */
export interface RootProbe {
  root: string;
  ok: boolean;
  isDir: boolean;
  detail: string;
}

/** `get_recent_changes` 环形缓冲条目（Rust `ChangeDto`）。 */
export interface ChangeDto {
  kind: string;
  root: string;
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: string | null;
  at: string;
}

export class CommandError extends Error {
  readonly command: string;

  constructor(command: string, message: string) {
    super(message);
    this.name = 'CommandError';
    this.command = command;
  }
}

/** 后端错误 → 用户可读文案；映射不了时保留原始信息（去堆栈、限长）。 */
const ERROR_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/scan is not running/i, '监控未运行，请先开始监控'],
  [/at least one root is required|at least one root/i, '至少需要配置一个共享根目录'],
  [/nested/i, '根目录存在嵌套，请去掉被包含的路径'],
  [/not an absolute path/i, '路径必须是绝对路径，例如 \\\\server\\share'],
  [/must use display form|long path prefix/i, '路径不要带 \\\\?\\ 长路径前缀'],
  [/invalid configuration/i, '配置校验失败'],
  [/access is denied|permission denied/i, '没有访问权限'],
  [/timed out|timeout/i, '操作超时，请稍后重试'],
];

function rawMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    for (const key of ['message', 'error', 'detail']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '') return value;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  if (error === null || error === undefined) return '';
  return String(error);
}

/** 把任意错误归一为可读字符串（UI 展示前必须先过这里）。 */
export function readableError(error: unknown): string {
  const message = rawMessage(error).trim();
  if (message === '') return '未知错误';
  for (const [pattern, hint] of ERROR_HINTS) {
    if (pattern.test(message)) return hint;
  }
  const firstLines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, 3)
    .join(' ');
  const cleaned = firstLines === '' ? message : firstLines;
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}…` : cleaned;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw new CommandError(command, readableError(error));
  }
}

/** 读取当前生效配置（含默认值补齐）。 */
export function getConfig(): Promise<ScanConfig> {
  return call<ScanConfig>('get_config');
}

/** 启动扫描；成功只代表「已启动」，根可达性通过 status 事件表达。 */
export function startScan(roots: string[], config: ScanConfig): Promise<void> {
  return call<void>('start_scan', { roots, config });
}

/** 停止扫描（幂等）。 */
export function stopScan(): Promise<void> {
  return call<void>('stop_scan');
}

/** 读取聚合状态快照。 */
export function getStatus(): Promise<ScanStatus> {
  return call<ScanStatus>('get_status');
}

/** 读取最近已确认变更；后端会把 limit 钳制到 1..=1000。 */
export function getRecentChanges(limit = 200): Promise<ChangeDto[]> {
  const clamped = Math.min(1000, Math.max(1, Math.trunc(limit)));
  return call<ChangeDto[]>('get_recent_changes', { limit: clamped });
}

/** 立即校验；`root` 为 null 时触发全部根。 */
export function rescanNow(root: string | null = null): Promise<void> {
  return call<void>('rescan_now', { root });
}

/** 保存配置；返回成功后热更新生效，roots / maxEntriesPerRoot 需调用方重启监控。 */
export function updateConfig(config: ScanConfig): Promise<void> {
  return call<void>('update_config', { config });
}

/** 内存索引中的一条检索命中（不读取文件内容）。 */
export interface SearchHit {
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: string | null;
  root: string;
}

/** 目录浏览的一条直接子项。 */
export interface BrowseEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: string | null;
}

export interface BrowseListing {
  path: string;
  parent: string | null;
  entries: BrowseEntry[];
  truncated: boolean;
}

/** 搜索当前已建立的索引；query 为空时后端返回空数组。 */
export function searchFiles(query: string, limit = 50): Promise<SearchHit[]> {
  const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
  return call<SearchHit[]>('search_files', { query, limit: clamped });
}

/** 浏览一个位于已配置根目录内的真实目录。 */
export function browseDir(path: string): Promise<BrowseListing> {
  return call<BrowseListing>('browse_dir', { path });
}

/** 读取持久化的历史变更（旧的在先）；引擎未启动时也可用。 */
export function getHistory(limit = 500): Promise<ChangeDto[]> {
  const clamped = Math.min(500, Math.max(1, Math.trunc(limit)));
  return call<ChangeDto[]>('get_history', { limit: clamped });
}

/** 清空磁盘上的变更历史。 */
export function clearHistory(): Promise<void> {
  return call<void>('clear_history');
}

/** 暂停 / 恢复监控。暂停时不做增量补扫与定时校验，索引保持不变。 */
export function setPaused(paused: boolean): Promise<void> {
  return call<void>('set_paused', { paused });
}

/** 预检一批根目录是否可达（在后端阻塞线程执行，不占用 UI 线程）。 */
export function probeRoots(roots: string[]): Promise<RootProbe[]> {
  return call<RootProbe[]>('probe_roots', { roots });
}

/** 导出当前配置为可分享的 JSON 文本。 */
export function exportConfig(): Promise<string> {
  return call<string>('export_config');
}

/** 导入配置文本，校验并落盘；返回新配置。 */
export function importConfig(payload: string): Promise<ScanConfig> {
  return call<ScanConfig>('import_config', { payload });
}

/** 读取开机自启状态。 */
export function getAutostart(): Promise<boolean> {
  return call<boolean>('get_autostart');
}

/** 设置开机自启。 */
export function setAutostart(enabled: boolean): Promise<void> {
  return call<void>('set_autostart', { enabled });
}

/** 在资源管理器中显示，或用系统关联程序打开/运行。 */
export function openPath(path: string, action: 'open' | 'run' | 'reveal'): Promise<void> {
  return call<void>('open_path', { path, action });
}

/**
 * 窗口形态：`note` 只读便签 / `large` 主界面。
 *
 * 尺寸（note 340×430、large 760×560）、最小尺寸、逐帧过渡与持久化全部由 Rust 壳负责，
 * 前端只表达「切到哪个形态、要不要动画」，不关心物理像素。
 */
export type WindowMode = 'note' | 'large';

/**
 * 切换窗口形态。
 *
 * `animate=false` 用于启动阶段对齐持久化形态与 `prefers-reduced-motion`，Rust 直接落位并返回 0；
 * `animate=true` 时 Rust 放宽 min_size 并返回过渡令牌，由前端逐帧调用 `stepWindowMode` 推进。
 * `seamless=true` 表示当前渲染了自定义 / 预设背景：过渡期间 Rust 临时清除系统亚克力背板，
 * 使 WebView 尚未绘制到的区域透明露出桌面，避免出现灰色空白带。
 */
export function setWindowMode(
  mode: WindowMode,
  animate: boolean,
  seamless = false,
): Promise<number> {
  return call<number>('set_window_mode', { mode, animate, seamless });
}

/**
 * 推进一帧模式过渡：`progress` 为 0–1 的线性进度，Rust 侧按 ease-out-cubic 计算尺寸与位置。
 * 前端用 requestAnimationFrame 驱动，保证窗口尺寸跟随 WebView 绘制节奏而不是抢跑。
 */
export function stepWindowMode(token: number, progress: number): Promise<void> {
  return call<void>('step_window_mode', { token, progress });
}

export const api = {
  getConfig,
  startScan,
  stopScan,
  getStatus,
  getRecentChanges,
  rescanNow,
  updateConfig,
  searchFiles,
  browseDir,
  openPath,
  getHistory,
  clearHistory,
  setPaused,
  probeRoots,
  exportConfig,
  importConfig,
  getAutostart,
  setAutostart,
  setWindowMode,
  stepWindowMode,
} as const;
