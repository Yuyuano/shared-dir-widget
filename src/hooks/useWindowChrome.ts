/**
 * 挂件窗口行为：置顶开关、最小化到托盘、关闭到托盘。
 *
 * 窗口本身 `skipTaskbar: true`，不占任务栏按钮；系统托盘图标常驻。关闭按钮
 * 只是 `window.close()`，Rust 侧的 CloseRequested 会阻止销毁并隐藏窗口。
 * 置顶状态持久化在 localStorage，默认开启（便签需要时刻可见）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';

const PIN_KEY = 'shareddir.widget.pinned';

function readPinned(): boolean {
  try {
    return window.localStorage.getItem(PIN_KEY) !== '0';
  } catch {
    return true;
  }
}

function currentWindow() {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export interface WindowChrome {
  pinned: boolean;
  togglePinned: () => void;
  minimizeToTray: () => void;
  closeToTray: () => void;
}

export function useWindowChrome(): WindowChrome {
  const [pinned, setPinned] = useState(readPinned);
  const appWindow = useMemo(currentWindow, []);

  useEffect(() => {
    if (appWindow === null) return;
    void appWindow.setAlwaysOnTop(pinned).catch(() => {
      // 浏览器预览或权限缺失时忽略；按钮仍保持可点击。
    });
  }, [appWindow, pinned]);

  const togglePinned = useCallback(() => {
    setPinned((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(PIN_KEY, next ? '1' : '0');
      } catch {
        // localStorage 不可用时只在本次会话生效
      }
      return next;
    });
  }, []);

  const minimizeToTray = useCallback(() => {
    if (appWindow === null) return;
    void appWindow.hide().catch(() => {});
  }, [appWindow]);

  const closeToTray = useCallback(() => {
    if (appWindow === null) return;
    void appWindow.close().catch(() => {});
  }, [appWindow]);

  return { pinned, togglePinned, minimizeToTray, closeToTray };
}
