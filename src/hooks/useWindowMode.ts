/**
 * 便签模式 ↔ 大窗口模式。
 *
 * 窗口尺寸（note 340×430 / large 760×560）、最小尺寸、夹回工作区与形态持久化
 * 由 Rust 壳负责；200ms 过渡的逐帧推进由前端 requestAnimationFrame 驱动：
 * - 切换时先让 React 完成新形态的首帧绘制（两次 rAF），再调用 `set_window_mode`
 *   拿过渡令牌，避免首帧重绘（大窗 UI / 自定义背景图层）阻塞时原生窗口已经放大、
 *   画面停在旧尺寸露出灰底；
 * - 之后每帧等上一帧绘制完成再调用 `step_window_mode(token, progress)`，
 *   窗口尺寸跟随 WebView 绘制节奏推进，不会跑在画面前面；
 * - 挂载时用 `animate=false` 对齐一次持久化形态，避免启动先亮错尺寸；
 * - `prefers-reduced-motion: reduce` 或非 Tauri 预览环境下降级为直接对齐；
 * - 切换后 `resizing` 置真直到过渡结束，供根节点 `data-resizing` 抑制过渡与命中。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { setWindowMode, stepWindowMode, type WindowMode } from '../lib/api';

export type { WindowMode };

const MODE_KEY = 'shareddir.widget.mode';

/** 过渡时长（毫秒），与 Rust 侧文档约定保持一致；进度由前端按帧推进。 */
const RESIZE_ANIM_MS = 200;

/** 切换后等待新形态完成首帧绘制再开始改窗口尺寸的帧数（double rAF）。 */
const PRE_PAINT_FRAMES = 2;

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

/** 请求下一帧；测试环境没有 rAF 时退回 16ms 定时器。 */
function requestFrame(callback: () => void): number {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(callback);
  }
  return window.setTimeout(callback, 16);
}

function cancelFrame(handle: number): void {
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(handle);
  } else {
    window.clearTimeout(handle);
  }
}

export interface WindowModeState {
  mode: WindowMode;
  /** 窗口尺寸过渡进行中：App 用它给 `.app` 加 `data-resizing`。 */
  resizing: boolean;
  setMode: (mode: WindowMode) => void;
  toggleMode: () => void;
}

export interface WindowModeOptions {
  /**
   * 是否渲染了自定义 / 预设背景层。为 true 时过渡期间由 Rust 临时清除系统亚克力背板，
   * WebView 尚未绘制到的窗口区域会透明露出桌面而不是灰色空白带。
   */
  seamless?: boolean;
}

export function useWindowMode(options: WindowModeOptions = {}): WindowModeState {
  const [mode, setModeState] = useState<WindowMode>(readMode);
  const [resizing, setResizing] = useState(false);
  const modeRef = useRef<WindowMode>(mode);
  const alignedRef = useRef(false);
  const seamlessRef = useRef(options.seamless === true);
  seamlessRef.current = options.seamless === true;
  /** 每次切换自增，异步等待 / 旧帧循环发现编号不一致就立刻停下。 */
  const runRef = useRef(0);
  const frameRef = useRef<number | undefined>(undefined);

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
      runRef.current += 1;
      if (frameRef.current !== undefined) {
        cancelFrame(frameRef.current);
        frameRef.current = undefined;
      }
    },
    [],
  );

  const setMode = useCallback((next: WindowMode) => {
    if (modeRef.current === next) return;
    modeRef.current = next;
    persistMode(next);
    setModeState(next);

    const run = runRef.current + 1;
    runRef.current = run;
    if (frameRef.current !== undefined) {
      cancelFrame(frameRef.current);
      frameRef.current = undefined;
    }
    if (!isTauriRuntime()) return;

    const animate = !prefersReducedMotion();
    if (!animate) {
      setResizing(false);
      void setWindowMode(next, false).catch(() => {
        // 失败时保持当前布局即可，不做二次重试
      });
      return;
    }

    setResizing(true);

    // 先等新形态完成首帧绘制，再让 Rust 开始记录过渡起点；否则首帧重绘的阻塞
    // 期间窗口已经按旧节奏放大，WebView 画面会停在旧尺寸。
    const beginAnimation = (): void => {
      if (runRef.current !== run) return;
      void (async () => {
        let token: number;
        try {
          token = await setWindowMode(next, true, seamlessRef.current);
        } catch {
          // 开始过渡就失败：直接按目标形态落位，保证尺寸与背板状态一致。
          if (runRef.current === run) {
            setResizing(false);
            void setWindowMode(next, false).catch(() => {});
          }
          return;
        }
        if (runRef.current !== run) return;
        if (!token) {
          setResizing(false);
          return;
        }

        const started = performance.now();
        /** 中间步骤失败时立刻落位：否则窗口会停在中间尺寸、背板仍被清除。 */
        const abortToFinal = (): void => {
          frameRef.current = undefined;
          setResizing(false);
          void setWindowMode(next, false).catch(() => {
            // 落位也失败（窗口已销毁等）时没有更多可做的：保持当前布局。
          });
        };
        const tick = async (): Promise<void> => {
          if (runRef.current !== run) return;
          const progress = Math.min(1, (performance.now() - started) / RESIZE_ANIM_MS);
          try {
            await stepWindowMode(token, progress);
          } catch {
            if (runRef.current === run) abortToFinal();
            return;
          }
          if (runRef.current !== run) return;
          if (progress >= 1) {
            frameRef.current = undefined;
            setResizing(false);
            return;
          }
          frameRef.current = requestFrame(() => {
            void tick();
          });
        };
        frameRef.current = requestFrame(() => {
          void tick();
        });
      })();
    };

    // 当前这次 rAF 回调发生在旧首帧绘制前；再等一帧（PRE_PAINT_FRAMES=2 即 double rAF）
    // 才在首帧绘制完成后开始推进窗口尺寸。
    let framesToWait = PRE_PAINT_FRAMES;
    const waitForPaint = (): void => {
      if (runRef.current !== run) return;
      framesToWait -= 1;
      if (framesToWait > 0) {
        frameRef.current = requestFrame(waitForPaint);
        return;
      }
      beginAnimation();
    };
    frameRef.current = requestFrame(waitForPaint);
  }, []);

  const toggleMode = useCallback(() => {
    setMode(modeRef.current === 'note' ? 'large' : 'note');
  }, [setMode]);

  return { mode, resizing, setMode, toggleMode };
}
