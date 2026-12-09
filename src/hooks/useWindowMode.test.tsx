/**
 * useWindowMode：启动对齐（animate:false）、用户切换（animate:true）、
 * `resizing` 收敛与非 Tauri 预览降级。
 */
import { act } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWindowMode } from './useWindowMode';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

const MODE_KEY = 'shareddir.widget.mode';

function enterTauri(): void {
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
}

function leaveTauri(): void {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
}

function Harness() {
  const { mode, resizing, setMode, toggleMode } = useWindowMode();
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

function setWindowModeCalls(): unknown[][] {
  return mocks.invoke.mock.calls.filter(([command]) => command === 'set_window_mode');
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(undefined);
  window.localStorage.clear();
});

afterEach(() => {
  leaveTauri();
  vi.useRealTimers();
});

describe('useWindowMode', () => {
  it('挂载时按持久化形态对齐一次，且不做动画', () => {
    enterTauri();
    window.localStorage.setItem(MODE_KEY, 'note');

    render(<Harness />);

    expect(screen.getByTestId('mode').textContent).toBe('note');
    expect(setWindowModeCalls()).toEqual([['set_window_mode', { mode: 'note', animate: false }]]);
  });

  it('用户切换带动画，并在过渡窗口后收起 resizing', () => {
    vi.useFakeTimers();
    enterTauri();

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));

    expect(screen.getByTestId('mode').textContent).toBe('note');
    const calls = setWindowModeCalls();
    expect(calls[calls.length - 1]).toEqual([
      'set_window_mode',
      { mode: 'note', animate: true },
    ]);
    expect(screen.getByTestId('resizing').textContent).toBe('true');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByTestId('resizing').textContent).toBe('false');
  });

  it('切到当前形态不重复发命令', () => {
    enterTauri();

    render(<Harness />);
    expect(setWindowModeCalls()).toHaveLength(1); // 仅挂载对齐

    fireEvent.click(screen.getByRole('button', { name: 'set-large' }));
    expect(setWindowModeCalls()).toHaveLength(1);
  });

  it('非 Tauri 预览只切布局，不调用窗口命令', () => {
    leaveTauri();

    render(<Harness />);
    expect(setWindowModeCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(screen.getByTestId('mode').textContent).toBe('note');
    expect(setWindowModeCalls()).toHaveLength(0);
  });
});
