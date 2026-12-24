/**
 * 事件接入 + 启动编排。
 *
 * 关键顺序（docs/agent-guides/frontend-ui.md §3、emit-and-events.md §8）：
 * 1. 先注册 `scan://event` 监听；
 * 2. 再 `get_config`；
 * 3. 最后 `start_scan`，避免漏掉启动期的 indexing / online。
 *
 * 可靠性要点：
 * - React StrictMode 会二次挂载 effect：用 ref 保证 `start_scan` 只调用一次；
 * - 启动失败（监听注册失败 / 读配置失败 / 启动扫描失败）进入 `failed` 状态，
 *   暴露 `retry()`，绝不停在骨架屏；
 * - 启动时读一次 `get_history` 恢复上次运行的时间线（失败只提示，不阻塞）；
 * - 暂停状态从 `get_status` 同步，避免 UI 与引擎不一致。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch } from 'react';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { getConfig, getHistory, getStatus, readableError, startScan } from '../lib/api';
import { listenScanEvents, type ScanConfig, type ScanEvent } from '../lib/events';
import type { UiAction } from '../lib/reducer';

/** 启动阶段失败的分类，用于 UI 给出不同提示。 */
export type BootstrapFailure = 'listen' | 'config' | 'start' | null;

export interface UseScanEventsResult {
  /** 启动时读取到的持久化配置；设置保存后由 App 更新。 */
  config: ScanConfig | null;
  /** 事件监听是否已成功注册。 */
  listening: boolean;
  /** 启动是否失败（失败时 App 显示重试入口，而不是停在骨架屏）。 */
  failure: BootstrapFailure;
  /** 重新执行启动流程（监听 → 配置 → 启动扫描）。 */
  retry: () => void;
  setConfig: (config: ScanConfig | null) => void;
}

/**
 * `onEvent` 会收到每一条通过校验的事件（在 dispatch 之后调用），用于通知等副作用；
 * 用 ref 保存，避免调用方每次渲染产生新函数导致监听被反复重建。
 */
export function useScanEvents(
  dispatch: Dispatch<UiAction>,
  onEvent?: (event: ScanEvent) => void,
): UseScanEventsResult {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const [config, setConfig] = useState<ScanConfig | null>(null);
  const [listening, setListening] = useState(false);
  const [failure, setFailure] = useState<BootstrapFailure>(null);
  const startedRef = useRef(false);
  /** 每次重试自增；旧的异步流程发现编号变化就停止回写。 */
  const attemptRef = useRef(0);
  /** 触发重试的计数器。 */
  const [retryTick, setRetryTick] = useState(0);

  const retry = useCallback(() => {
    // 重试要能真正重新启动扫描：清掉“已启动”标记，但保留监听解绑由 effect 负责。
    startedRef.current = false;
    setFailure(null);
    setListening(false);
    setRetryTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    const superseded = (): boolean => disposed || attemptRef.current !== attempt;

    const bootstrap = async (): Promise<void> => {
      try {
        unlisten = await listenScanEvents((event) => {
          if (disposed) return;
          dispatch({ type: 'scan-event', event });
          // 副作用放在 dispatch 之后：即使通知抛错也不影响时间线。
          try {
            onEventRef.current?.(event);
          } catch {
            // 通知类副作用失败不得影响事件流。
          }
        });
      } catch (error) {
        if (superseded()) return;
        setFailure('listen');
        dispatch({ type: 'set-error', message: readableError(error) });
        return;
      }
      if (superseded()) {
        unlisten();
        return;
      }
      setListening(true);

      let loaded: ScanConfig;
      try {
        loaded = await getConfig();
      } catch (error) {
        if (superseded()) return;
        setFailure('config');
        dispatch({ type: 'set-error', message: readableError(error) });
        return;
      }
      if (superseded()) return;
      setConfig(loaded);

      // 恢复上次运行的历史时间线。失败不阻塞启动，只作为可读提示。
      try {
        const history = await getHistory(500);
        if (!superseded() && history.length > 0) {
          dispatch({ type: 'restore-history', changes: history });
        }
      } catch {
        // 历史只是体验增强，静默降级（引擎仍会继续追加新记录）。
      }

      /** 从后端同步一次状态：对齐实时状态与暂停标志。 */
      const syncStatus = async (): Promise<void> => {
        try {
          const status = await getStatus();
          if (superseded()) return;
          dispatch({
            type: 'scan-event',
            event: {
              type: 'status',
              state: status.state ?? 'idle',
              ...(status.detail === null ? {} : { detail: status.detail }),
            },
          });
          dispatch({ type: 'set-paused', paused: status.paused });
        } catch {
          // 状态同步失败不影响已有事件流。
        }
      };

      if (startedRef.current) {
        // StrictMode 二次挂载：监听已重建，只同步一次状态，绝不重复 start_scan。
        await syncStatus();
        return;
      }

      startedRef.current = true;
      if (loaded.roots.length > 0) {
        dispatch({
          type: 'scan-event',
          event: { type: 'status', state: 'indexing', detail: '正在建立索引' },
        });
        try {
          await startScan(loaded.roots, loaded);
        } catch (error) {
          if (superseded()) return;
          // 回退乐观设置的 indexing，避免 UI 永远停在“索引中”。
          setFailure('start');
          dispatch({
            type: 'scan-event',
            event: { type: 'status', state: 'idle', detail: '启动监控失败' },
          });
          dispatch({ type: 'set-error', message: readableError(error) });
          return;
        }
      }
      // 启动（或无需启动）后同步一次：恢复暂停标志与真实状态。
      await syncStatus();
    };

    void bootstrap();

    return () => {
      disposed = true;
      if (unlisten !== undefined) unlisten();
    };
  }, [dispatch, retryTick]);

  return { config, listening, failure, retry, setConfig };
}
