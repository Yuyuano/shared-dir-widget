/**
 * ChangeTimeline 入场动画：首次只登记不播、新到的条目播一次、
 * 同批新增超过 8 条整批不播、动画结束后移除标记。
 *
 * 说明：jsdom 没有 `AnimationEvent`，React 19 合成 `onAnimationEnd` 在该环境下
 * 不可触发，因此「移除标记」走组件的定时兜底路径验证；真实浏览器里
 * `animationend` 会更早移除，两条路径最终效果一致。
 */
import { act } from 'react';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineEntry } from '../lib/reducer';
import { ChangeTimeline } from './ChangeTimeline';

const ROOT = '\\\\server\\share';

function entry(index: number): TimelineEntry {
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
  };
}

function renderTimeline(timeline: TimelineEntry[]) {
  return render(<ChangeTimeline timeline={timeline} hasRoots />);
}

describe('ChangeTimeline 入场动画', () => {
  it('首次渲染只登记 id，不播动画', () => {
    const { container } = renderTimeline([entry(1), entry(2)]);

    expect(container.querySelectorAll('.change')).toHaveLength(2);
    expect(container.querySelectorAll('.change--enter')).toHaveLength(0);
  });

  it('之后新到的条目播放入场动画', () => {
    const initial = [entry(1), entry(2)];
    const { container, rerender } = renderTimeline(initial);

    rerender(<ChangeTimeline timeline={[entry(3), ...initial]} hasRoots />);

    const entering = container.querySelectorAll('.change--enter');
    expect(entering).toHaveLength(1);
    expect(entering[0]?.textContent).toContain('file-3.txt');
  });

  it('同批新增超过 8 条时整批不播（大拷贝防抖）', () => {
    const initial = [entry(1), entry(2)];
    const { container, rerender } = renderTimeline(initial);

    const burst = Array.from({ length: 9 }, (_, index) => entry(10 + index));
    rerender(<ChangeTimeline timeline={[...burst, ...initial]} hasRoots />);

    expect(container.querySelectorAll('.change')).toHaveLength(11);
    expect(container.querySelectorAll('.change--enter')).toHaveLength(0);
  });

  it('动画结束后移除入场标记，不会重复播放', () => {
    vi.useFakeTimers();
    const initial = [entry(1)];
    const { container, rerender } = renderTimeline(initial);

    rerender(<ChangeTimeline timeline={[entry(2), ...initial]} hasRoots />);
    expect(container.querySelectorAll('.change--enter')).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(800);
    });

    expect(container.querySelectorAll('.change--enter')).toHaveLength(0);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
