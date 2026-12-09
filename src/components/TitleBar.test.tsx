/** TitleBar：置顶状态、窗口动作回调与无障碍标签。 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TitleBar } from './TitleBar';

describe('TitleBar', () => {
  it('置顶时显示取消置顶，并可切换', () => {
    const onTogglePin = vi.fn();
    const { rerender } = render(
      <TitleBar
        status="online"
        mode="note"
        pinned
        onToggleMode={vi.fn()}
        onTogglePin={onTogglePin}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '取消置顶' }));
    expect(onTogglePin).toHaveBeenCalledTimes(1);

    rerender(
      <TitleBar
        status="online"
        mode="note"
        pinned={false}
        onToggleMode={vi.fn()}
        onTogglePin={onTogglePin}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '置顶窗口' })).toBeInTheDocument();
  });

  it('最小化与关闭都走托盘语义', () => {
    const onMinimize = vi.fn();
    const onClose = vi.fn();
    render(
      <TitleBar
        status="offline"
        mode="large"
        pinned={false}
        onToggleMode={vi.fn()}
        onTogglePin={vi.fn()}
        onMinimize={onMinimize}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '最小化到托盘' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭到托盘' }));
    fireEvent.click(screen.getByRole('button', { name: '收起为便签' }));
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('监控离线')).toBeInTheDocument();
  });
});
