/** 时间 / 大小 / 路径格式化与剪贴板复制（全部为纯函数或浏览器内置能力）。 */

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'] as const;

export function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 紧凑行使用 HH:mm，避免秒级信息挤占文件名空间。 */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '--:--';
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function sameDay(a: number, b: number): boolean {
  return startOfDay(new Date(a)) === startOfDay(new Date(b));
}

export function formatDay(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '未知日期';
  const diffDays = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function formatSize(size: number | null): string {
  if (size === null || !Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${Math.trunc(size)} B`;
  let value = size / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = BYTE_UNITS[unitIndex] ?? 'TB';
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export function formatCount(count: number): string {
  if (!Number.isFinite(count)) return '0';
  return Math.max(0, Math.trunc(count)).toLocaleString('zh-CN');
}

/** 从完整路径取展示名（兼容 `\` 与 `/`）。 */
export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** 把完整路径转成相对根的展示路径；不在根内时原样返回（大小写不敏感）。 */
export function relativePath(path: string, root: string): string {
  if (root !== '' && path.toLowerCase().startsWith(root.toLowerCase())) {
    const rest = path.slice(root.length).replace(/^[\\/]+/, '');
    return rest === '' ? path : rest;
  }
  return path;
}

/**
 * 复制文本到剪贴板。优先 Clipboard API，失败时退回隐藏 textarea（Tauri WebView 兼容）。
 * 不引入 shell 插件，也不发起任何网络请求。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 权限被拒 / 非安全上下文：走下面的兜底
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}
