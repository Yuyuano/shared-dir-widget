/** 新增前端能力测试：reducer 历史恢复/暂停/removed.isDir、筛选与导出、右键忽略建议。 */
import { describe, expect, it } from 'vitest';
import type { ChangeDto } from '../lib/api';
import type { ScanEvent } from '../lib/events';
import { initialState, reducer, type TimelineEntry } from '../lib/reducer';
import {
  EMPTY_FILTER,
  filterTimeline,
  timelineToCsv,
} from '../components/TimelineToolbar';
import { excludePatternFor } from '../components/ContextMenu';

function entry(overrides: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    id: 'added-1',
    kind: 'added',
    root: '\\\\server\\share',
    path: '\\\\server\\share\\a.txt',
    name: 'a.txt',
    isDir: false,
    size: 1,
    mtime: null,
    receivedAt: Date.parse('2026-01-01T10:00:00.000Z'),
    ...overrides,
  };
}

describe('reducer：removed 事件携带 isDir', () => {
  it('按 isDir 数组标记目录删除，缺失时按文件处理', () => {
    const event: ScanEvent = {
      type: 'removed',
      root: '\\\\server\\share',
      paths: ['\\\\server\\share\\dir', '\\\\server\\share\\a.txt'],
      isDir: [true, false],
    };
    const state = reducer(initialState, { type: 'scan-event', event, receivedAt: 1 });
    // 时间线是倒序插入：后到的条目排在前面，因此 dir 在前、a.txt 在后。
    expect(state.timeline[0]?.name).toBe('dir');
    expect(state.timeline[0]?.isDir).toBe(true);
    expect(state.timeline[1]?.name).toBe('a.txt');
    expect(state.timeline[1]?.isDir).toBe(false);

    // 旧后端不发送 isDir：全部按文件展示，不臆造目录。
    const legacy = reducer(initialState, {
      type: 'scan-event',
      event: { type: 'removed', root: '\\\\server\\share', paths: ['\\\\server\\share\\x'] },
      receivedAt: 1,
    });
    expect(legacy.timeline[0]?.isDir).toBe(false);
  });
});

describe('reducer：历史恢复与暂停', () => {
  const changes: ChangeDto[] = [
    {
      kind: 'added',
      root: '\\\\server\\share',
      path: '\\\\server\\share\\old.txt',
      name: 'old.txt',
      isDir: false,
      size: 3,
      mtime: null,
      at: '2026-01-01T09:00:00.000Z',
    },
    {
      kind: 'modified',
      root: '\\\\server\\share',
      path: '\\\\server\\share\\new.txt',
      name: 'new.txt',
      isDir: false,
      size: 4,
      mtime: null,
      at: '2026-01-01T10:00:00.000Z',
    },
  ];

  it('恢复历史时最新的在最前，且沿用记录里的时间', () => {
    const state = reducer(initialState, { type: 'restore-history', changes });
    expect(state.timeline).toHaveLength(2);
    expect(state.timeline[0]?.name).toBe('new.txt');
    expect(state.timeline[1]?.name).toBe('old.txt');
    expect(state.timeline[0]?.receivedAt).toBe(Date.parse('2026-01-01T10:00:00.000Z'));
    // 恢复历史不应计入未读。
    expect(state.unread).toBe(0);
  });

  it('跳过无法识别的历史记录', () => {
    const broken = [
      { ...changes[0], kind: 'unknown' } as unknown as ChangeDto,
      { ...changes[0], path: '' } as ChangeDto,
      changes[1],
    ];
    const state = reducer(initialState, { type: 'restore-history', changes: broken });
    expect(state.timeline).toHaveLength(1);
    expect(state.timeline[0]?.name).toBe('new.txt');
  });

  it('暂停状态可设置，clear-timeline 清空时间线与未读', () => {
    let state = reducer(initialState, { type: 'set-paused', paused: true });
    expect(state.paused).toBe(true);
    state = reducer(state, {
      type: 'scan-event',
      event: { type: 'added', root: '\\\\server\\share', files: [] },
      receivedAt: 1,
    });
    state = { ...state, unread: 3 };
    state = reducer(state, { type: 'clear-timeline' });
    expect(state.timeline).toHaveLength(0);
    expect(state.unread).toBe(0);
    expect(state.paused).toBe(true);
  });
});

describe('时间线筛选与导出', () => {
  const entries = [
    entry({ id: 'a', kind: 'added', root: '\\\\server\\a' }),
    entry({ id: 'b', kind: 'removed', root: '\\\\server\\b', name: 'b.txt' }),
    entry({ id: 'c', kind: 'batch', root: '\\\\server\\a' }),
  ];

  it('按类型筛选', () => {
    const filtered = filterTimeline(entries, { kinds: new Set(['removed']), root: '' });
    expect(filtered.map((item) => item.id)).toEqual(['b']);
  });

  it('按根筛选（大小写不敏感）', () => {
    const filtered = filterTimeline(entries, { kinds: new Set(), root: '\\\\SERVER\\A' });
    expect(filtered.map((item) => item.id)).toEqual(['a', 'c']);
  });

  it('空筛选返回全部', () => {
    expect(filterTimeline(entries, EMPTY_FILTER)).toHaveLength(3);
  });

  it('CSV 带 BOM、转义引号且包含表头', () => {
    const csv = timelineToCsv([entry({ name: 'a"b.txt' })]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('时间,类型,根,路径,名称,是否目录,大小');
    expect(csv).toContain('"a""b.txt"');
  });
});

describe('右键菜单：忽略建议', () => {
  it('从文件名推导扩展名规则', () => {
    expect(excludePatternFor('report.TMP')).toBe('*.tmp');
    expect(excludePatternFor('archive.tar.gz')).toBe('*.gz');
  });

  it('没有扩展名或扩展名异常时不给建议', () => {
    expect(excludePatternFor('README')).toBeNull();
    expect(excludePatternFor('.gitignore')).toBeNull();
    expect(excludePatternFor('weird.na me')).toBeNull();
  });
});
