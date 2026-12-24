/**
 * useScanEvents 接入测试：mock @tauri-apps/api。
 * 重点验证 StrictMode 双挂载只 start_scan 一次、旧监听器失效、卸载解绑与错误进入 state。
 */
import { act, StrictMode, useReducer } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCAN_CONFIG } from '../lib/events';
import { initialState, reducer } from '../lib/reducer';
import { useScanEvents } from './useScanEvents';

type Handler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));

const ROOT = '\\\\server\\share';
const handlers: Handler[] = [];

function Harness() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const { config, listening, failure, retry } = useScanEvents(dispatch);
  return (
    <div>
      <span data-testid="status">{state.status}</span>
      <span data-testid="listening">{String(listening)}</span>
      <span data-testid="roots">{config === null ? 'null' : String(config.roots.length)}</span>
      <span data-testid="error">{state.error ?? ''}</span>
      <span data-testid="failure">{failure ?? ''}</span>
      <span data-testid="paused">{String(state.paused)}</span>
      <span data-testid="timeline">{String(state.timeline.length)}</span>
      <button type="button" onClick={retry}>
        retry
      </button>
    </div>
  );
}

beforeEach(() => {
  handlers.length = 0;
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.unlisten.mockReset();
  mocks.listen.mockImplementation(async (_name: string, handler: Handler) => {
    handlers.push(handler);
    return mocks.unlisten;
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'get_config') return { ...DEFAULT_SCAN_CONFIG, roots: [ROOT] };
    if (command === 'get_status') {
      return { state: 'online', roots: [], totalEntries: 0, pendingCount: 0, detail: null };
    }
    return undefined;
  });
});

describe('useScanEvents', () => {
  it('先 listen → get_config → start_scan，且 StrictMode 下只 start 一次', async () => {
    const order: string[] = [];
    mocks.listen.mockImplementation(async (_name: string, handler: Handler) => {
      order.push('listen');
      handlers.push(handler);
      return mocks.unlisten;
    });
    mocks.invoke.mockImplementation(async (command: string) => {
      order.push(command);
      if (command === 'get_config') return { ...DEFAULT_SCAN_CONFIG, roots: [ROOT] };
      return undefined;
    });

    const view = render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    await waitFor(() => expect(order.filter((entry) => entry === 'start_scan')).toHaveLength(1));
    expect(order.indexOf('listen')).toBeLessThan(order.indexOf('get_config'));
    expect(order.indexOf('get_config')).toBeLessThan(order.indexOf('start_scan'));
    await waitFor(() => expect(screen.getByTestId('roots').textContent).toBe('1'));

    view.unmount();
    await waitFor(() => expect(mocks.unlisten).toHaveBeenCalled());
  });

  it('StrictMode 重建监听后旧监听器不再 dispatch', async () => {
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    await waitFor(() => expect(handlers).toHaveLength(2));
    // 首轮 effect 已忽略 duplicate start_scan；状态以 get_status 对齐后的值为准。
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'start_scan')).toHaveLength(1);
    await waitFor(() =>
      expect(['indexing', 'online']).toContain(screen.getByTestId('status').textContent),
    );
    const before = screen.getByTestId('status').textContent;

    const first = handlers[0];
    const last = handlers[handlers.length - 1];
    expect(first).toBeDefined();
    expect(last).toBeDefined();

    act(() => {
      last?.({ payload: { type: 'status', state: 'online' } });
    });
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('online'));

    act(() => {
      first?.({ payload: { type: 'status', state: 'offline' } });
    });
    // 旧监听器必须失效：状态不能被它改写。
    expect(screen.getByTestId('status').textContent).toBe(before);
  });

  it('start_scan 失败时错误归一后进入 state，并标记 failure', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_config') return { ...DEFAULT_SCAN_CONFIG, roots: [ROOT] };
      if (command === 'start_scan') throw 'scan is not running';
      return undefined;
    });

    render(<Harness />);

    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe('监控未运行，请先开始监控'),
    );
    // 失败必须可见，界面不能停在骨架屏。
    expect(screen.getByTestId('failure').textContent).toBe('start');
    // 乐观设置的 indexing 必须回退，否则永远显示“索引中”。
    expect(screen.getByTestId('status').textContent).toBe('idle');
  });

  it('get_config 失败时标记 config failure，重试后能成功启动', async () => {
    let failConfig = true;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_config') {
        if (failConfig) throw 'access is denied';
        return { ...DEFAULT_SCAN_CONFIG, roots: [ROOT] };
      }
      return undefined;
    });

    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('failure').textContent).toBe('config'));

    failConfig = false;
    act(() => {
      screen.getByRole('button', { name: 'retry' }).click();
    });

    await waitFor(() => expect(screen.getByTestId('failure').textContent).toBe(''));
    await waitFor(() => expect(screen.getByTestId('roots').textContent).toBe('1'));
    await waitFor(() =>
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'start_scan')).toBe(true),
    );
  });

  it('启动时恢复历史时间线，并从状态同步暂停标志', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_config') return { ...DEFAULT_SCAN_CONFIG, roots: [ROOT] };
      if (command === 'get_history') {
        return [
          {
            kind: 'added',
            root: ROOT,
            path: `${ROOT}\old.txt`,
            name: 'old.txt',
            isDir: false,
            size: 1,
            mtime: null,
            at: '2026-01-01T09:00:00.000Z',
          },
        ];
      }
      if (command === 'get_status') {
        return {
          state: 'online',
          roots: [],
          totalEntries: 0,
          pendingCount: 0,
          detail: null,
          paused: true,
        };
      }
      return undefined;
    });

    const view = render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByTestId('timeline').textContent).toBe('1'));
    // StrictMode 二次挂载会走 get_status 分支，因此暂停标志应被同步为 true。
    await waitFor(() => expect(screen.getByTestId('paused').textContent).toBe('true'));

    view.unmount();
  });

  it('没有配置根目录时只监听、不调用 start_scan', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_config') return { ...DEFAULT_SCAN_CONFIG, roots: [] };
      if (command === 'get_status') {
        return { state: null, roots: [], totalEntries: 0, pendingCount: 0, detail: null };
      }
      return undefined;
    });

    render(<Harness />);

    await waitFor(() => expect(screen.getByTestId('listening').textContent).toBe('true'));
    await waitFor(() =>
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'get_config')).toBe(true),
    );
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'start_scan')).toBe(false);
  });

  it('卸载时解绑监听', async () => {
    const view = render(<Harness />);
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledTimes(1));
    const before = mocks.unlisten.mock.calls.length;
    view.unmount();
    await waitFor(() => expect(mocks.unlisten.mock.calls.length).toBe(before + 1));
  });
});
