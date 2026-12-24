/**
 * useWindowMode：启动对齐（animate:false）、用户切换（首帧绘制后按 rAF 逐帧推进，
 * animate:true + step_window_mode）、`resizing` 收敛、快速切换取消与非 Tauri 预览降级。
 */
import { act } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWindowMode } from './useWindowMode';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

const MODE_KEY = 'shareddir.widget.mode';
const TOKEN = 7;

function enterTauri(): void {
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
}

function leaveTauri(): void {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
}

function Harness({ seamless }: { seamless?: boolean }) {
  const { mode, resizing, setMode, toggleMode } = useWindowMode({ seamless });
  return (
    <div>
      <span data-testid="mode">{mode}</span>
      <span data-testid="resizing">{String(resizing)}</span>
      <button type="button" onClick={toggleMode}>
        toggle
      </button>
      <button
        type="button"
        onClick={() => {
          setMode('large');
        }}
      >
        set-large
      </button>
    </div>
  );
}

type CommandCall = [string, Record<string, unknown> | undefined];

function callsOf(command: string): CommandCall[] {
  return mocks.invoke.mock.calls.filter(([name]) => name === command) as CommandCall[];
}

// 手动控制的 rAF / performance.now 时钟：每帧精确推进 16ms。
let now = 0;
let rafQueue = new Map<number, FrameRequestCallback>();
let nextRafId = 1;
const originalRaf = window.requestAnimationFrame;
const originalCancelRaf = window.cancelAnimationFrame;

async function drainMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

async function advanceFrame(delta = 16): Promise<void> {
  now += delta;
  const callbacks = [...rafQueue.values()];
  rafQueue.clear();
  await act(async () => {
    for (const callback of callbacks) callback(now);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

/** 推进若干帧，直到目标测试状态成立（上限 30 帧）。 */
async function advanceUntil(predicate: () => boolean, delta = 16): Promise<void> {
  for (let i = 0; i < 30 && !predicate(); i += 1) {
    await advanceFrame(delta);
  }
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
    if (command === 'set_window_mode') {
      return Promise.resolve(args?.animate === true ? TOKEN : 0);
    }
    return Promise.resolve(undefined);
  });
  window.localStorage.clear();
  now = 0;
  rafQueue = new Map();
  nextRafId = 1;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  Object.defineProperty(window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback): number => {
      const id = nextRafId;
      nextRafId += 1;
      rafQueue.set(id, callback);
      return id;
    },
  });
  Object.defineProperty(window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: (id: number): void => {
      rafQueue.delete(id);
    },
  });
});

afterEach(() => {
  leaveTauri();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalRaf === undefined) {
    delete (window as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  } else {
    window.requestAnimationFrame = originalRaf;
  }
  if (originalCancelRaf === undefined) {
    delete (window as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  } else {
    window.cancelAnimationFrame = originalCancelRaf;
  }
});

describe('useWindowMode', () => {
  it('挂载时按持久化形态对齐一次，且不做动画', () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'note');

    render(<Harness />);

    expect(screen.getByTestId('mode').textContent).toBe('note');
    expect(callsOf('set_window_mode')).toEqual([
      ['set_window_mode', { mode: 'note', animate: false, seamless: false }],
    ]);
    expect(screen.getByTestId('resizing').textContent).toBe('false');
  });

  it('用户切换先等首帧绘制，再按帧调用 step_window_mode 并收起 resizing', async () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'large');

    render(<Harness />);
    expect(callsOf('set_window_mode')).toHaveLength(1); // 仅挂载对齐

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(screen.getByTestId('mode').textContent).toBe('note');
    expect(screen.getByTestId('resizing').textContent).toBe('true');
    // 首帧绘制完成前不开始改窗口
    expect(callsOf('set_window_mode')).toHaveLength(1);

    await advanceFrame(); // 第 1 帧：仍在等首帧绘制
    expect(callsOf('set_window_mode')).toHaveLength(1);

    await advanceFrame(); // 第 2 帧：开始过渡
    await drainMicrotasks();
    const startCalls = callsOf('set_window_mode');
    expect(startCalls[startCalls.length - 1]).toEqual([
      'set_window_mode',
      { mode: 'note', animate: true, seamless: false },
    ]);
    expect(callsOf('step_window_mode')).toHaveLength(0);
    expect(screen.getByTestId('resizing').textContent).toBe('true');

    await advanceFrame(); // 第 3 帧：推进第一帧尺寸
    const steps = callsOf('step_window_mode');
    expect(steps).toHaveLength(1);
    expect(steps[0][1]?.token).toBe(TOKEN);
    expect(steps[0][1]?.progress).toBeCloseTo(16 / 200, 5);
    expect(screen.getByTestId('resizing').textContent).toBe('true');

    await advanceUntil(() => screen.getByTestId('resizing').textContent === 'false');
    const allSteps = callsOf('step_window_mode');
    expect(allSteps.length).toBeGreaterThan(2);
    expect(allSteps[allSteps.length - 1][1]?.progress).toBe(1);
    expect(allSteps.every((call) => call[1]?.token === TOKEN)).toBe(true);
    expect(screen.getByTestId('resizing').textContent).toBe('false');
  });

  it('首帧绘制前再次切换会取消旧过渡，只推进最后一次形态', async () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'large');

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' })); // -> note
    fireEvent.click(screen.getByRole('button', { name: 'toggle' })); // -> large
    expect(screen.getByTestId('mode').textContent).toBe('large');

    await advanceFrame();
    await advanceFrame();
    await drainMicrotasks();

    const starts = callsOf('set_window_mode').filter((call) => call[1]?.animate === true);
    expect(starts).toEqual([
      ['set_window_mode', { mode: 'large', animate: true, seamless: false }],
    ]);
  });

  it('渲染了自定义 / 预设背景时以 seamless 过渡请求 Rust 临时清除背板', async () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'large');

    render(<Harness seamless />);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await advanceFrame();
    await advanceFrame();
    await drainMicrotasks();

    const starts = callsOf('set_window_mode').filter((call) => call[1]?.animate === true);
    expect(starts).toEqual([
      ['set_window_mode', { mode: 'note', animate: true, seamless: true }],
    ]);
  });

  it('减少动效偏好下直接落位，不逐帧推进', async () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'large');
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true }) as unknown as MediaQueryList),
    );

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));

    expect(screen.getByTestId('resizing').textContent).toBe('false');
    expect(callsOf('set_window_mode')).toEqual([
      ['set_window_mode', { mode: 'large', animate: false, seamless: false }],
      ['set_window_mode', { mode: 'note', animate: false, seamless: false }],
    ]);
    await advanceFrame();
    await advanceFrame();
    expect(callsOf('step_window_mode')).toHaveLength(0);
  });

  it('切到当前形态不重复发命令', () => {
    enterTauri();

    render(<Harness />);
    expect(callsOf('set_window_mode')).toHaveLength(1); // 仅挂载对齐

    fireEvent.click(screen.getByRole('button', { name: 'set-large' }));
    expect(callsOf('set_window_mode')).toHaveLength(1);
  });

  it('非 Tauri 预览只切布局，不调用窗口命令', async () => {
    leaveTauri();

    render(<Harness />);
    expect(callsOf('set_window_mode')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(screen.getByTestId('mode').textContent).toBe('note');
    expect(callsOf('set_window_mode')).toHaveLength(0);

    await advanceFrame();
    await advanceFrame();
    expect(callsOf('step_window_mode')).toHaveLength(0);
  });
});
