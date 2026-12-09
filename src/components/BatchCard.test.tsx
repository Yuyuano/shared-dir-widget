/** BatchCard 测试：count / huge 标记 / 折叠展开 / “还有 N 项”。 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BatchSummary } from '../lib/reducer';
import { BatchCard } from './BatchCard';

const ROOT = '\\\\server\\share';

function makeBatch(overrides: Partial<BatchSummary> = {}): BatchSummary {
  return {
    count: 1234,
    sample: Array.from({ length: 20 }, (_, index) => ({
      path: `${ROOT}\\file-${index}.txt`,
      name: `file-${index}.txt`,
      isDir: false,
      size: 1024,
      mtime: '2026-12-08T02:00:00.000Z',
    })),
    huge: false,
    ...overrides,
  };
}

describe('BatchCard', () => {
  it('默认折叠，只显示 count 与样本说明', () => {
    render(<BatchCard batch={makeBatch()} receivedAt={Date.now()} />);
    expect(screen.getByText('批量变更')).toBeInTheDocument();
    expect(screen.getByText('1,234 项')).toBeInTheDocument();
    expect(screen.queryByText('还有 1,214 项未展示')).not.toBeInTheDocument();
  });

  it('展开后显示样本前 20 条与“还有 N 项”', () => {
    render(<BatchCard batch={makeBatch()} receivedAt={Date.now()} />);
    fireEvent.click(screen.getByRole('button', { name: '展开样本' }));
    expect(screen.getByText('还有 1,214 项未展示')).toBeInTheDocument();
    expect(screen.getAllByText(/file-\d+\.txt/)).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: '收起样本' }));
    expect(screen.queryByText('还有 1,214 项未展示')).not.toBeInTheDocument();
  });

  it('huge 显示大规模写入标记', () => {
    render(<BatchCard batch={makeBatch({ huge: true, count: 200_001 })} receivedAt={Date.now()} />);
    expect(screen.getByText('大规模写入')).toBeInTheDocument();
    expect(screen.getByText('200,001 项')).toBeInTheDocument();
  });

  it('样本超过 20 条时只渲染 20 条', () => {
    const sample = Array.from({ length: 30 }, (_, index) => ({
      path: `${ROOT}\\extra-${index}.txt`,
      name: `extra-${index}.txt`,
      isDir: false,
      size: null,
      mtime: null,
    }));
    render(<BatchCard batch={makeBatch({ count: 30, sample })} receivedAt={Date.now()} />);
    fireEvent.click(screen.getByRole('button', { name: '展开样本' }));
    expect(screen.getAllByText(/extra-\d+\.txt/)).toHaveLength(20);
    expect(screen.getByText('还有 10 项未展示')).toBeInTheDocument();
  });
});
