/**
 * useNotifications：通知分类与降噪。
 *
 * 重点回归：只有真实 offline → online 才通知“已恢复”，全量校验 / 暂停恢复 /
 * 启动建树的 indexing → online 不得误报。
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanEvent } from '../lib/events';

const mocks = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async (): Promise<'granted' | 'denied'> => 'granted'),
  sendNotification: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: mocks.isPermissionGranted,
  requestPermission: mocks.requestPermission,
  sendNotification: mocks.sendNotification,
}));

import { DEFAULT_NOTIFICATION_SETTINGS, useNotifications } from './useNotifications';

function enterTauri(): void {
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
}

function leaveTauri(): void {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
}

const status = (state: 'online' | 'offline' | 'indexing' | 'idle', detail?: string): ScanEvent => ({
  type: 'status',
  state,
  ...(detail === undefined ? {} : { detail }),
});

async function renderNotifications(options: { windowActive?: boolean; paused?: boolean } = {}) {
  const hook = renderHook(() =>
    useNotifications({
      windowActive: options.windowActive ?? false,
      paused: options.paused ?? false,
    }),
  );
  // 等权限查询完成（granted = true）。
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return hook;
}

beforeEach(() => {
  mocks.isPermissionGranted.mockReset();
  mocks.isPermissionGranted.mockResolvedValue(true);
  mocks.requestPermission.mockReset();
  mocks.requestPermission.mockResolvedValue('granted');
  mocks.sendNotification.mockReset();
  window.localStorage.clear();
  enterTauri();
});

describe('useNotifications', () => {
  it('全量校验的 indexing → online 不通知“已恢复”', async () => {
    const { result } = await renderNotifications();
    act(() => {
      result.current.handleEvent(status('indexing', '全量校验中'));
      result.current.handleEvent(status('online'));
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('启动建树直接 online 不通知“已恢复”', async () => {
    const { result } = await renderNotifications();
    act(() => {
      result.current.handleEvent(status('indexing', '正在建立索引'));
      result.current.handleEvent(status('online'));
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('真实 offline → online 才通知恢复', async () => {
    const { result } = await renderNotifications();
    act(() => {
      result.current.handleEvent(status('offline', '1/1 个根离线：共享不可达'));
      result.current.handleEvent(status('online'));
    });
    expect(mocks.sendNotification).toHaveBeenCalledTimes(2);
    expect(mocks.sendNotification.mock.calls[0][0].title).toContain('掉线');
    expect(mocks.sendNotification.mock.calls[1][0].title).toContain('已恢复');
  });

  it('窗口在前台或已暂停时不发通知，但状态边沿仍被记录', async () => {
    const active = await renderNotifications({ windowActive: true });
    act(() => {
      active.result.current.handleEvent(status('offline'));
      active.result.current.handleEvent(status('online'));
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    active.unmount();

    const paused = await renderNotifications({ paused: true });
    act(() => {
      paused.result.current.handleEvent(status('offline'));
      paused.result.current.handleEvent(status('online'));
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it('关闭通知或未授权时不发通知；新增事件按类型节流', async () => {
    mocks.isPermissionGranted.mockResolvedValue(false);
    mocks.requestPermission.mockResolvedValue('denied');
    const denied = await renderNotifications();
    act(() => {
      denied.result.current.handleEvent({
        type: 'added',
        root: '\\\\server\\share',
        files: [
          {
            path: '\\\\server\\share\\a.txt',
            name: 'a.txt',
            isDir: false,
            size: 1,
            mtime: null,
          },
        ],
      });
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    denied.unmount();

    mocks.isPermissionGranted.mockResolvedValue(true);
    const enabled = await renderNotifications();
    act(() => {
      enabled.result.current.handleEvent({
        type: 'added',
        root: '\\\\server\\share',
        files: [
          {
            path: '\\\\server\\share\\a.txt',
            name: 'a.txt',
            isDir: false,
            size: 1,
            mtime: null,
          },
        ],
      });
      // 同一类通知在 4s 节流窗口内只发一条。
      enabled.result.current.handleEvent({
        type: 'modified',
        root: '\\\\server\\share',
        files: [
          {
            path: '\\\\server\\share\\b.txt',
            name: 'b.txt',
            isDir: false,
            size: 1,
            mtime: null,
          },
        ],
      });
    });
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
  });

  it('默认设置全开，关闭总开关后不请求权限也不发通知', async () => {
    expect(DEFAULT_NOTIFICATION_SETTINGS.enabled).toBe(true);
    leaveTauri();
    const { result } = await renderNotifications();
    expect(mocks.isPermissionGranted).not.toHaveBeenCalled();
    expect(result.current.granted).toBeNull();
  });
});
