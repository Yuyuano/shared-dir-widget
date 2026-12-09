/**
 * 事件接入 + 启动编排。
 *
 * 关键顺序（docs/agent-guides/frontend-ui.md §3、emit-and-events.md §8）：
 * 1. 先注册 `scan://event` 监听；
 * 2. 再 `get_config`；
 * 3. 最后 `start_scan`，避免漏掉启动期的 indexing / online。
 *
 * React StrictMode 会二次挂载 effect：用 ref 保证 `start_scan` 只调用一次，
 * cleanup 负责解绑监听；第二次挂载会重建监听并用 `get_status` 对齐当前状态。
 */
import { useEffect, useRef, useState, type Dispatch } from 'react';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { getConfig, getStatus, readableError, startScan } from '../lib/api';
import { listenScanEvents, type ScanConfig } from '../lib/events';
import type { UiAction } from '../lib/reducer';

export interface UseScanEventsResult {
  /** 启动时读取到的持久化配置；设置保存后由 App 更新。 */
  config: ScanConfig | null;
  /** 事件监听是否已成功注册。 */
  listening: boolean;
  setConfig: (config: ScanConfig | null) => void;
}

export function useScanEvents(dispatch: Dispatch<UiAction>): UseScanEventsResult {
  const [config, setConfig] = useState<ScanConfig | null>(null);
  const [listening, setListening] = useState(false);
  const startedRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    const bootstrap = async (): Promise<void> => {
      try {
        unlisten = await listenScanEvents((event) => {
          if (!disposed) dispatch({ type: 'scan-event', event });
        });
      } catch (error) {
        if (!disposed) dispatch({ type: 'set-error', message: readableError(error) });
        return;
      }
      if (disposed) {
        unlisten();
        return;
      }
      setListening(true);

      try {
        const loaded = await getConfig();
        if (disposed) return;
        setConfig(loaded);

        if (startedRef.current) {
          // StrictMode 二次挂载：监听已重建，只同步一次状态，绝不能重复 start_scan
          const status = await getStatus();
          if (!disposed) {
            dispatch({
              type: 'scan-event',
              event: {
                type: 'status',
                state: status.state ?? 'idle',
                ...(status.detail === null ? {} : { detail: status.detail }),
              },
            });
          }
          return;
        }

        startedRef.current = true;
        if (loaded.roots.length > 0) {
          // 后端会在建树前再发一次 indexing；这里先乐观更新，避免启动到首个
          // 事件之间状态停留在 idle。
          dispatch({
            type: 'scan-event',
            event: { type: 'status', state: 'indexing', detail: '正在建立索引' },
          });
          await startScan(loaded.roots, loaded);
        }
      } catch (error) {
        if (!disposed) dispatch({ type: 'set-error', message: readableError(error) });
      }
    };

    void bootstrap();

    return () => {
      disposed = true;
      if (unlisten !== undefined) unlisten();
    };
  }, [dispatch]);

  return { config, listening, setConfig };
}
