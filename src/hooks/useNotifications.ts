/**
 * 桌面通知：只在窗口不可见 / 失焦时提醒，避免打断正在看列表的用户。
 *
 * 设计（用户已确认的方向）：
 * - 默认开启，可按类型（新增 / 批量 / 在线状态）分别开关；
 * - 窗口在前台时不弹通知；
 * - 通知只做“提个醒”，不复述每条路径，避免大拷贝时刷屏；
 * - 同一批变更在节流窗口内只弹一条；
 * - 非 Tauri 环境（`pnpm dev` 浏览器预览）静默降级，不报错。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';
import type { ScanEvent, ScanState } from '../lib/events';

const SETTINGS_KEY = 'shareddir.widget.notifications';

/** 通知开关。默认全开——用户可在设置里关掉。 */
export interface NotificationSettings {
  enabled: boolean;
  /** 新增 / 修改类事件的汇总提醒。 */
  changes: boolean;
  /** 批量 / 超大拷贝提醒。 */
  batch: boolean;
  /** 离线与恢复提醒。 */
  status: boolean;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  changes: true,
  batch: true,
  status: true,
};

/** 同一类通知的最小间隔，避免连续事件把通知中心刷满。 */
const THROTTLE_MS: number = 4_000;

export function normalizeNotificationSettings(value: unknown): NotificationSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
  const record = value as Record<string, unknown>;
  const bool = (key: keyof NotificationSettings): boolean =>
    typeof record[key] === 'boolean'
      ? (record[key] as boolean)
      : DEFAULT_NOTIFICATION_SETTINGS[key];
  return {
    enabled: bool('enabled'),
    changes: bool('changes'),
    batch: bool('batch'),
    status: bool('status'),
  };
}

export function loadNotificationSettings(): NotificationSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (raw === null) return { ...DEFAULT_NOTIFICATION_SETTINGS };
    return normalizeNotificationSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

function saveNotificationSettings(settings: NotificationSettings): boolean {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/** 是否运行在 Tauri 容器里；浏览器预览没有通知插件。 */
function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const scope = window as unknown as Record<string, unknown>;
  return '__TAURI_INTERNALS__' in scope || '__TAURI__' in scope;
}

export interface NotificationController {
  settings: NotificationSettings;
  /** 权限是否已授予；`null` 表示尚未询问 / 非 Tauri 环境。 */
  granted: boolean | null;
  error: string | null;
  setEnabled: (enabled: boolean) => void;
  setKinds: (patch: Partial<Omit<NotificationSettings, 'enabled'>>) => void;
  clearError: () => void;
}

/**
 * 维护通知设置并在需要时发系统通知。
 *
 * `handleEvent` 由 App 在收到 `scan://event` 时调用（与 reducer 并行），
 * `windowActive` 表示窗口是否在前台。
 */
export function useNotifications(options: {
  windowActive: boolean;
  paused: boolean;
}): NotificationController & { handleEvent: (event: ScanEvent) => void } {
  const [settings, setSettings] = useState<NotificationSettings>(loadNotificationSettings);
  const [granted, setGranted] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activeRef = useRef(options.windowActive);
  activeRef.current = options.windowActive;
  const pausedRef = useRef(options.paused);
  pausedRef.current = options.paused;
  const lastSentRef = useRef<Record<string, number>>({});
  /** 上一次看到的聚合状态：只有 offline → online 才算是“已恢复”。 */
  const lastStatusRef = useRef<ScanState | null>(null);

  /** 启用通知时申请权限（关闭时不打扰系统权限弹窗）。 */
  const enabled = settings.enabled;
  useEffect(() => {
    if (!isTauriRuntime() || !enabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const already = await isPermissionGranted();
        if (cancelled) return;
        if (already) {
          setGranted(true);
          return;
        }
        const permission = await requestPermission();
        if (!cancelled) setGranted(permission === 'granted');
      } catch (caught) {
        if (!cancelled) {
          setGranted(false);
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const commit = useCallback((next: NotificationSettings) => {
    setSettings(next);
    if (!saveNotificationSettings(next)) {
      setError('通知设置无法保存到本机，仅在本次会话生效');
    }
  }, []);

  const setEnabled = useCallback(
    (enabled: boolean) => {
      setError(null);
      commit({ ...settingsRef.current, enabled });
    },
    [commit],
  );

  const setKinds = useCallback(
    (patch: Partial<Omit<NotificationSettings, 'enabled'>>) => {
      setError(null);
      commit({ ...settingsRef.current, ...patch });
    },
    [commit],
  );

  const clearError = useCallback(() => setError(null), []);

  const notify = useCallback((channel: string, title: string, body: string) => {
    const now = Date.now();
    const last = lastSentRef.current[channel] ?? 0;
    if (now - last < THROTTLE_MS) return;
    lastSentRef.current[channel] = now;
    try {
      sendNotification({ title, body });
    } catch {
      // 权限被撤销 / 系统通知服务不可用：不影响主流程。
    }
  }, []);

  const handleEvent = useCallback(
    (event: ScanEvent) => {
      const current = settingsRef.current;
      // 状态机必须先更新，不能被“前台/暂停/未授权”的提前 return 跳过，
      // 否则离线期间在后台恢复时拿不到 offline → online 的边沿。
      const previousStatus = lastStatusRef.current;
      if (event.type === 'status') {
        lastStatusRef.current = event.state;
      }
      // 前台可见、已暂停、未启用或权限未授予时不打扰。
      if (!current.enabled || activeRef.current || pausedRef.current) return;
      if (granted !== true) return;

      switch (event.type) {
        case 'added':
        case 'modified': {
          if (!current.changes) return;
          const files = Array.isArray(event.files) ? event.files : [];
          if (files.length === 0) return;
          const first = files[0];
          const label = event.type === 'added' ? '新增' : '修改';
          const body =
            files.length === 1
              ? `${first.name}（${first.path}）`
              : `${files.length} 项${label}，例如 ${first.name}`;
          notify('changes', `共享目录有${label}`, body);
          return;
        }
        case 'batch': {
          if (!current.batch) return;
          const count = typeof event.count === 'number' ? event.count : 0;
          const title = event.huge === true ? '大规模写入' : '批量变更';
          notify('batch', title, `本次共 ${count} 项变更`);
          return;
        }
        case 'status': {
          if (!current.status) return;
          if (event.state === 'offline') {
            // 掉线与恢复用独立节流通道：短时间内的 offline → online 不应互相吞掉。
            notify('offline', '共享目录掉线', event.detail ?? '监控已暂停，恢复后会自动补报');
          } else if (event.state === 'online' && previousStatus === 'offline') {
            // 只有真实的 offline → online 才通知“已恢复”；全量校验的
            // indexing → online、暂停恢复、启动建树都不应误报。
            notify('recovery', '共享目录已恢复', event.detail ?? '已重新连接并完成补报');
          }
          return;
        }
        default:
          return;
      }
    },
    [granted, notify],
  );

  return {
    settings,
    granted,
    error,
    setEnabled,
    setKinds,
    clearError,
    handleEvent,
  };
}
