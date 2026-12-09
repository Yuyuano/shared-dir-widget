/** StatusBar 组件测试：状态文案、离线横幅常驻、未读与按钮回调。 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ScanState } from '../lib/events';
import { StatusBar, type StatusBarProps } from './StatusBar';

function makeProps(overrides: Partial<StatusBarProps> = {}): StatusBarProps {
  return {
    status: 'online' as ScanState,
    detail: null,
    unread: 0,
    rescanning: false,
    canRescan: true,
    onRescan: vi.fn(),
    onMarkRead: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
}

describe('StatusBar', () => {
  it('在线时不渲染离线横幅', () => {
    render(<StatusBar {...makeProps()} />);
    expect(screen.getByText('在线')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('离线时横幅与 detail 常驻', () => {
    render(<StatusBar {...makeProps({ status: 'offline', detail: '2/3 个根离线' })} />);
    expect(screen.getByText('离线')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('共享离线');
    expect(screen.getByText('2/3 个根离线')).toBeInTheDocument();
  });

  it('未读数可点击标记已读', () => {
    const onMarkRead = vi.fn();
    render(<StatusBar {...makeProps({ unread: 7, onMarkRead })} />);
    fireEvent.click(screen.getByRole('button', { name: /7 条未读/ }));
    expect(onMarkRead).toHaveBeenCalledTimes(1);
  });

  it('立即校验与设置按钮回调', () => {
    const onRescan = vi.fn();
    const onOpenSettings = vi.fn();
    render(<StatusBar {...makeProps({ onRescan, onOpenSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '立即校验' }));
    fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
    expect(onRescan).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('idle 时禁用立即校验', () => {
    render(<StatusBar {...makeProps({ status: 'idle', canRescan: false })} />);
    expect(screen.getByRole('button', { name: '立即校验' })).toBeDisabled();
  });
});
