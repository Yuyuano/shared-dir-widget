/**
 * 便签模式 ↔ 大窗口模式。
 *
 * 窗口尺寸（note 340×430 / large 760×560）、最小尺寸、逐帧过渡与形态持久化
 * 全部交给 Rust 壳的 `set_window_mode`；前端只表达「切到哪个形态、要不要动画」：
 * - 挂载时用 `animate=false` 对齐一次持久化形态，避免启动先亮错尺寸；
 * - 用户切换用 `animate=true`，`prefers-reduced-motion: reduce` 或非 Tauri
 *   预览环境下降级为直接对齐；
 * - 切换后 `resizing` 置真约 260ms，供根节点 `data-resizing` 抑制过渡与命中。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { setWindowMode, type WindowMode } from '../lib/api';

export type { WindowMode };

const MODE_KEY = 'shareddir.widget.mode';

/**
 * 过渡收尾窗口：Rust 侧动画约 180ms，这里多留一点余量。
 * 仅用于抑制过渡/命中，不参与任何尺寸计算。
 */
const RESIZE_SETTLE_MS = 260;

function readMode(): WindowMode {
  try {
    return window.localStorage.getItem(MODE_KEY) === 'note' ? 'note' : 'large';
  } catch {
    return 'large';
  }
}

function persistMode(mode: WindowMode): void {
  try {
    window.localStorage.setItem(MODE_KEY, mode);
  } catch {
    // localStorage 不可用时只在本次会话生效
  }
}

/** 非 Tauri（纯浏览器预览 `pnpm dev`）没有窗口命令，静默跳过。 */
function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const scope = window as unknown as Record<string, unknown>;
  return '__TAURI_INTERNALS__' in scope || '__TAURI__' in scope;
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

export interface WindowModeState {
  mode: WindowMode;
  /** 窗口尺寸过渡进行中：App 用它给 `.app` 加 `data-resizing`。 */
  resizing: boolean;
  setMode: (mode: WindowMode) => void;
  toggleMode: () => void;
}

export function useWindowMode(): WindowModeState {
  const [mode, setModeState] = useState<WindowMode>(readMode);
  const [resizing, setResizing] = useState(false);
  const modeRef = useRef<WindowMode>(mode);
  const alignedRef = useRef(false);
  const settleTimerRef = useRef<number | undefined>(undefined);

  // 启动对齐：只在挂载时执行一次（StrictMode 二次挂载由 ref 拦住），不做动画。
  useEffect(() => {
    if (alignedRef.current) return;
    alignedRef.current = true;
    if (!isTauriRuntime()) return;
    void setWindowMode(modeRef.current, false).catch(() => {
      // 权限缺失 / 窗口已销毁：形态只影响布局，不阻塞 UI
    });
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== undefined) window.clearTimeout(settleTimerRef.current);
    },
    [],
  );

  const setMode = useCallback((next: WindowMode) => {
    if (modeRef.current === next) return;
    modeRef.current = next;
    persistMode(next);
    setModeState(next);
    if (!isTauriRuntime()) return;

    const animate = !prefersReducedMotion();
    void setWindowMode(next, animate).catch(() => {
      // 失败时保持当前布局即可，不做二次重试（避免与 Rust 侧动画互相打断）
    });
    if (!animate) return;

    setResizing(true);
    if (settleTimerRef.current !== undefined) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => setResizing(false), RESIZE_SETTLE_MS);
  }, []);

  const toggleMode = useCallback(() => {
    setMode(modeRef.current === 'note' ? 'large' : 'note');
  }, [setMode]);

  return { mode, resizing, setMode, toggleMode };
}
