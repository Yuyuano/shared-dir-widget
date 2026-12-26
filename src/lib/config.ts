/**
 * 设置面板的表单模型与前端校验。
 *
 * 规则必须与 `src-tauri/src/config.rs` 的 `ScanConfig::validate` 保持一致：
 * UNC / 绝对路径、去重、拒绝嵌套、各字段闭区间；前端先拦一遍，后端仍是最终裁决者。
 */
import { DEFAULT_SCAN_CONFIG, type ScanConfig } from './events';

export interface ConfigDraft {
  roots: string[];
  pollFullIntervalSecs: string;
  stabilityChecks: string;
  batchThreshold: string;
  hugeBatchThreshold: string;
  emitWindowMs: string;
  maxEntriesPerRoot: string;
  /** 逗号分隔的非递减秒数序列，例如 `5,10,20,40,60`。 */
  offlineBackoff: string;
  /** 换行或逗号分隔的 glob 排除规则（大小写不敏感）。 */
  excludePatterns: string;
}

export type NumericField =
  | 'pollFullIntervalSecs'
  | 'stabilityChecks'
  | 'batchThreshold'
  | 'hugeBatchThreshold'
  | 'emitWindowMs'
  | 'maxEntriesPerRoot';

export type TextField = NumericField | 'offlineBackoff' | 'excludePatterns';

/** 与 Rust `exclude::MAX_PATTERN_LEN` / `MAX_PATTERNS` 保持一致。 */
export const MAX_EXCLUDE_PATTERNS = 64;
export const MAX_EXCLUDE_PATTERN_LENGTH = 200;

export type ConfigErrors = Partial<Record<keyof ConfigDraft, string>>;

export function draftFromConfig(config: ScanConfig): ConfigDraft {
  return {
    roots: config.roots.length > 0 ? [...config.roots] : [''],
    pollFullIntervalSecs: String(config.pollFullIntervalSecs),
    stabilityChecks: String(config.stabilityChecks),
    batchThreshold: String(config.batchThreshold),
    hugeBatchThreshold: String(config.hugeBatchThreshold),
    emitWindowMs: String(config.emitWindowMs),
    maxEntriesPerRoot: String(config.maxEntriesPerRoot),
    offlineBackoff: config.offlineBackoff.join(','),
    excludePatterns: config.excludePatterns.join(String.fromCharCode(10)),
  };
}

/** 与 Rust `pathutil::normalize_root` 对齐的展示形式规范化。 */
export function normalizeRootInput(input: string): string {
  let text = input.trim().replace(/\//g, '\\');
  if (text.startsWith('\\\\?\\UNC\\')) {
    text = `\\\\${text.slice('\\\\?\\UNC\\'.length)}`;
  } else if (text.startsWith('\\\\?\\')) {
    text = text.slice('\\\\?\\'.length);
  }
  while (text.length > 3 && text.endsWith('\\')) {
    text = text.slice(0, -1);
  }
  if (text.endsWith(':')) text += '\\';
  return text;
}

export function isAbsoluteWindowsPath(text: string): boolean {
  if (text === '') return false;
  if (/^[A-Za-z]:\\/.test(text)) return true;
  // \\server\share —— 至少包含服务器与共享名两段
  return /^\\\\[^\\]+\\[^\\]+/.test(text);
}

/** 大小写不敏感地判断 `child` 是否位于 `parent` 之下（含自身）。 */
export function isNestedRoot(parent: string, child: string): boolean {
  const normalizedParent = parent.toLowerCase();
  const normalizedChild = child.toLowerCase();
  if (normalizedParent === normalizedChild) return false;
  const prefix = normalizedParent.endsWith('\\') ? normalizedParent : `${normalizedParent}\\`;
  return normalizedChild.startsWith(prefix);
}

export interface ValidationResult {
  ok: boolean;
  errors: ConfigErrors;
  config?: ScanConfig;
}

function readInteger(
  raw: string,
  min: number,
  max: number,
  message: string,
): { value: number | null; error: string | null } {
  const text = raw.trim();
  if (text === '') return { value: null, error: message };
  const value = Number(text);
  if (!Number.isInteger(value)) return { value: null, error: message };
  if (value < min || value > max) return { value: null, error: message };
  return { value, error: null };
}

function parseBackoff(raw: string): { values: number[]; error: string | null } {
  const text = raw.trim();
  if (text === '') return { values: [], error: '离线退避序列不能为空' };
  const parts = text.split(/[,，\s]+/).filter((part) => part !== '');
  const values: number[] = [];
  for (const part of parts) {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 1 || value > 3_600) {
      return { values: [], error: '退避间隔需为 1–3600 的整数（秒）' };
    }
    values.push(value);
  }
  if (values.length === 0) return { values: [], error: '离线退避序列不能为空' };
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1];
    const current = values[index];
    if (previous !== undefined && current !== undefined && current < previous) {
      return { values: [], error: '退避间隔必须非递减（例如 5,10,20,40,60）' };
    }
  }
  return { values, error: null };
}

/**
 * 按换行 / 逗号拆分排除规则输入，但不在字符类 `[...]` 内拆分
 * （例如 `[a,b].tmp` 是一条规则，不能被逗号切开）。
 */
function splitExcludeInput(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let classDepth = 0;
  for (const ch of raw) {
    if (ch === '[') {
      classDepth += 1;
    } else if (ch === ']' && classDepth > 0) {
      classDepth -= 1;
    }
    if (classDepth === 0 && (ch === '\n' || ch === '\r' || ch === ',' || ch === '，')) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * 解析排除规则：按换行 / 逗号拆分，去空、去重（大小写不敏感）。
 *
 * 只做“明显非法”的静态检查（长度、条数、未闭合的字符类）；真正的 glob 编译在
 * Rust 侧，后端校验才是最终裁决者。
 */
function parseExcludePatterns(raw: string): { values: string[]; error: string | null } {
  const parts = splitExcludeInput(raw);
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of parts) {
    if (Array.from(part).length > MAX_EXCLUDE_PATTERN_LENGTH) {
      return {
        values: [],
        error: `规则过长（上限 ${MAX_EXCLUDE_PATTERN_LENGTH} 个字符）：${part.slice(0, 20)}…`,
      };
    }
    if (part.includes('[') && !part.includes(']')) {
      return { values: [], error: `字符类缺少 “]”：${part}` };
    }
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(part);
  }
  if (values.length > MAX_EXCLUDE_PATTERNS) {
    return { values: [], error: `最多 ${MAX_EXCLUDE_PATTERNS} 条规则` };
  }
  return { values, error: null };
}

export function validateDraft(draft: ConfigDraft): ValidationResult {
  const errors: ConfigErrors = {};

  // 1. 根目录：去空白、规范化、去重、拒绝相对路径与嵌套
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const raw of draft.roots) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const normalized = normalizeRootInput(trimmed);
    if (normalized.startsWith('\\\\.\\')) {
      errors.roots = `“${trimmed}” 是设备路径，请填写共享目录，例如 \\\\server\\share`;
      break;
    }
    if (!isAbsoluteWindowsPath(normalized)) {
      errors.roots = `“${trimmed}” 不是绝对路径，请使用 UNC 形式，例如 \\\\server\\share`;
      break;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(normalized);
  }
  if (errors.roots === undefined) {
    if (roots.length === 0) {
      errors.roots = '至少需要添加一个共享根目录';
    } else {
      for (const parent of roots) {
        for (const child of roots) {
          if (isNestedRoot(parent, child)) {
            errors.roots = `根目录 “${child}” 嵌套在 “${parent}” 内，会产生重复事件，请只保留一个`;
            break;
          }
        }
        if (errors.roots !== undefined) break;
      }
    }
  }

  // 2. 数值字段
  const poll = readInteger(
    draft.pollFullIntervalSecs,
    30,
    86_400,
    '全量校验周期需为 30–86400 的整数（秒）',
  );
  if (poll.error !== null) errors.pollFullIntervalSecs = poll.error;

  const stability = readInteger(
    draft.stabilityChecks,
    1,
    10,
    '稳定性次数需为 1–10 的整数',
  );
  if (stability.error !== null) errors.stabilityChecks = stability.error;

  const batch = readInteger(
    draft.batchThreshold,
    20,
    100_000,
    '批量阈值需为 20–100000 的整数',
  );
  if (batch.error !== null) errors.batchThreshold = batch.error;

  const huge = readInteger(
    draft.hugeBatchThreshold,
    1,
    5_000_000,
    '超大写入阈值需为 1–5000000 的整数',
  );
  if (huge.error !== null) {
    errors.hugeBatchThreshold = huge.error;
  } else if (batch.value !== null && huge.value !== null && huge.value < batch.value) {
    errors.hugeBatchThreshold = '超大写入阈值必须不小于批量阈值';
  }

  const emitWindow = readInteger(draft.emitWindowMs, 100, 5_000, '聚合窗口需为 100–5000 的整数（毫秒）');
  if (emitWindow.error !== null) errors.emitWindowMs = emitWindow.error;

  const maxEntries = readInteger(
    draft.maxEntriesPerRoot,
    1_000,
    5_000_000,
    '单根条目上限需为 1000–5000000 的整数',
  );
  if (maxEntries.error !== null) errors.maxEntriesPerRoot = maxEntries.error;

  const backoff = parseBackoff(draft.offlineBackoff);
  if (backoff.error !== null) errors.offlineBackoff = backoff.error;

  const excludes = parseExcludePatterns(draft.excludePatterns);
  if (excludes.error !== null) errors.excludePatterns = excludes.error;

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  const config: ScanConfig = {
    schemaVersion: DEFAULT_SCAN_CONFIG.schemaVersion,
    roots,
    pollFullIntervalSecs: poll.value ?? DEFAULT_SCAN_CONFIG.pollFullIntervalSecs,
    stabilityChecks: stability.value ?? DEFAULT_SCAN_CONFIG.stabilityChecks,
    offlineBackoff: backoff.values.length > 0 ? backoff.values : DEFAULT_SCAN_CONFIG.offlineBackoff,
    batchThreshold: batch.value ?? DEFAULT_SCAN_CONFIG.batchThreshold,
    hugeBatchThreshold: huge.value ?? DEFAULT_SCAN_CONFIG.hugeBatchThreshold,
    emitWindowMs: emitWindow.value ?? DEFAULT_SCAN_CONFIG.emitWindowMs,
    maxEntriesPerRoot: maxEntries.value ?? DEFAULT_SCAN_CONFIG.maxEntriesPerRoot,
    excludePatterns: excludes.values,
  };
  return { ok: true, errors: {}, config };
}

export function sameRootSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].map((root) => normalizeRootInput(root).toLowerCase()).sort();
  const right = [...b].map((root) => normalizeRootInput(root).toLowerCase()).sort();
  return left.every((root, index) => root === right[index]);
}

/**
 * 哪些字段变更需要重启 watcher（见 docs/agent-guides/tauri-shell.md §3）：
 * `roots` 与 `maxEntriesPerRoot` 影响建树，其余阈值可热更新。
 */
export function requiresRestart(previous: ScanConfig | null, next: ScanConfig): boolean {
  if (previous === null) return true;
  if (previous.maxEntriesPerRoot !== next.maxEntriesPerRoot) return true;
  return !sameRootSet(previous.roots, next.roots);
}
