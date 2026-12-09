/** RecentPanel：今日统计、空状态、最多 5 条、点击 / 右键回调与未读胶囊。 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineEntry } from '../lib/reducer';
import { RecentPanel, type RecentPanelProps } from './RecentPanel';

const ROOT = '\\\\server\\share';
const DAY = 86_400_000;

function entry(index: number, overrides: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    id: `entry-${index}`,
    kind: 'added',
    root: ROOT,
    path: `${ROOT}\\docs\\file-${index}.txt`,
    name: `file-${index}.txt`,
    isDir: false,
    size: 1024,
    mtime: null,
    receivedAt: Date.now(),
    ...overrides,
  };
}

function makeProps(overrides: Partial<RecentPanelProps> = {}): RecentPanelProps {
  return {
    timeline: [],
    roots: [ROOT],
    status: 'online',
    statusDetail: null,
    unread: 0,
    onMarkRead: vi.fn(),
    onOpen: vi.fn(),
    onContextMenu: vi.fn(),
    ...overrides,
  };
}

function statCount(kind: 'added' | 'modified' | 'removed' | 'moved'): string | null {
  const node = document.querySelector(
    `.recent-panel__stat--${kind} .recent-panel__stat-count`,
  );
  return node === null ? null : node.textContent;
}

describe('RecentPanel', () => {
  it('今日只统计今天发生的四类变更，忽略昨天与 batch 汇总', () => {
    const timeline: TimelineEntry[] = [
      entry(1, { kind: 'added' }),
      entry(2, { kind: 'added' }),
      entry(3, { kind: 'modified' }),
      entry(4, { kind: 'removed' }),
      entry(5, { kind: 'moved' }),
      entry(6, { kind: 'added', receivedAt: Date.now() - DAY }),
      entry(7, {
        kind: 'batch',
        batch: { count: 12, sample: [], huge: false },
      }),
    ];
    render(<RecentPanel {...makeProps({ timeline })} />);

    expect(statCount('added')).toBe('2');
    expect(statCount('modified')).toBe('1');
    expect(statCount('removed')).toBe('1');
    expect(statCount('moved')).toBe('1');
  });

  it('空状态：无变更、无共享目录', () => {
    render(<RecentPanel {...makeProps({ timeline: [], roots: [] })} />);

    expect(screen.getByText('暂无变更')).toBeInTheDocument();
    expect(screen.getByText('未配置共享')).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: /^打开 / })).toHaveLength(0);
  });

  it('最近变更最多展示 5 条，且顺序与时间线一致', () => {
    const timeline = Array.from({ length: 7 }, (_, index) => entry(index));
    render(<RecentPanel {...makeProps({ timeline })} />);

    const rows = screen.getAllByRole('button', { name: /^打开 / });
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveAccessibleName(`打开 ${timeline[0]?.path ?? ''}`);
    expect(rows[4]).toHaveAccessibleName(`打开 ${timeline[4]?.path ?? ''}`);
  });

  it('单击行触发 onOpen，右键触发 onContextMenu 并阻止默认菜单', () => {
    const onOpen = vi.fn();
    const onContextMenu = vi.fn();
    const target = entry(0);
    render(<RecentPanel {...makeProps({ timeline: [target], onOpen, onContextMenu })} />);

    const row = screen.getByRole('button', { name: `打开 ${target.path}` });
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith(target.path);

    // fireEvent 返回 false 表示默认行为已被阻止（右键菜单不会弹出）
    expect(fireEvent.contextMenu(row)).toBe(false);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onContextMenu.mock.calls[0]?.[0]).toEqual({
      path: target.path,
      name: target.name,
      isDir: target.isDir,
    });
  });

  it('未读胶囊点击标记已读，detail 与小字相对路径可见', () => {
    const onMarkRead = vi.fn();
    render(
      <RecentPanel
        {...makeProps({
          timeline: [entry(0)],
          status: 'offline',
          statusDetail: '2/3 个根离线',
          unread: 7,
          onMarkRead,
        })}
      />,
    );

    expect(screen.getByText('离线')).toBeInTheDocument();
    expect(screen.getByText('2/3 个根离线')).toBeInTheDocument();
    expect(screen.getByText('docs\\file-0.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /7 条未读/ }));
    expect(onMarkRead).toHaveBeenCalledTimes(1);
  });
});
