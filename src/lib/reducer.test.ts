/** 表驱动 reducer 单测：覆盖全部事件类型、分组、上限裁剪与未知事件。 */
import { describe, expect, it } from 'vitest';
import type { FileDto, ScanEvent } from './events';
import { initialState, reducer, TIMELINE_LIMIT, type UiState } from './reducer';

const ROOT = '\\\\server\\share';
const OTHER_ROOT = '\\\\server\\other';

function makeFile(overrides: Partial<FileDto> = {}): FileDto {
  return {
    path: `${ROOT}\\report.txt`,
    name: 'report.txt',
    isDir: false,
    size: 2048,
    mtime: '2026-12-08T02:00:00.000Z',
    ...overrides,
  };
}

function apply(state: UiState, event: ScanEvent, receivedAt = 1_000): UiState {
  return reducer(state, { type: 'scan-event', event, receivedAt });
}

const CHANGE_CASES: ReadonlyArray<{
  name: string;
  event: ScanEvent;
  expected: { kind: string; path: string; name: string; isDir: boolean; size: number | null };
  unread: number;
}> = [
  {
    name: 'added 单文件',
    event: { type: 'added', root: ROOT, files: [makeFile()] },
    expected: { kind: 'added', path: `${ROOT}\\report.txt`, name: 'report.txt', isDir: false, size: 2048 },
    unread: 1,
  },
  {
    name: 'modified 目录',
    event: {
      type: 'modified',
      root: ROOT,
      files: [makeFile({ path: `${ROOT}\\docs`, name: 'docs', isDir: true, size: null, mtime: null })],
    },
    expected: { kind: 'modified', path: `${ROOT}\\docs`, name: 'docs', isDir: true, size: null },
    unread: 1,
  },
  {
    name: 'removed 多路径',
    event: { type: 'removed', root: ROOT, paths: [`${ROOT}\\a.txt`, `${ROOT}\\b.txt`] },
    expected: { kind: 'removed', path: `${ROOT}\\a.txt`, name: 'a.txt', isDir: false, size: null },
    unread: 2,
  },
  {
    name: 'moved 记录新路径与原路径',
    event: { type: 'moved', root: ROOT, from: `${ROOT}\\old.txt`, to: `${ROOT}\\new.txt`, isDir: false },
    expected: { kind: 'moved', path: `${ROOT}\\new.txt`, name: 'new.txt', isDir: false, size: null },
    unread: 1,
  },
];

describe('reducer：变更事件映射', () => {
  it.each(CHANGE_CASES)('$name', ({ event, expected, unread }) => {
    const state = apply(initialState, event, 5_000);
    expect(state.timeline).toHaveLength(unread);
    const newest = state.timeline[0];
    expect(newest).toBeDefined();
    expect(newest?.kind).toBe(expected.kind);
    expect(newest?.path).toBe(expected.path);
    expect(newest?.name).toBe(expected.name);
    expect(newest?.isDir).toBe(expected.isDir);
    expect(newest?.size).toBe(expected.size);
    expect(newest?.root).toBe(ROOT);
    expect(newest?.receivedAt).toBe(5_000);
    expect(state.unread).toBe(unread);
    expect(state.status).toBe('idle');
  });

  it('同一事件内 files 顺序保留，新事件整体排在旧事件之前', () => {
    const first = apply(initialState, {
      type: 'added',
      root: ROOT,
      files: [
        makeFile({ path: `${ROOT}\\01.txt`, name: '01.txt' }),
        makeFile({ path: `${ROOT}\\02.txt`, name: '02.txt' }),
      ],
    }, 1_000);
    const second = apply(first, {
      type: 'modified',
      root: ROOT,
      files: [makeFile({ path: `${ROOT}\\03.txt`, name: '03.txt' })],
    }, 2_000);
    expect(second.timeline.map((entry) => entry.name)).toEqual(['03.txt', '01.txt', '02.txt']);
  });

  it('moved 事件保留原路径', () => {
    const state = apply(initialState, {
      type: 'moved',
      root: ROOT,
      from: `${ROOT}\\old.txt`,
      to: `${ROOT}\\new.txt`,
      isDir: true,
    });
    expect(state.timeline[0]?.from).toBe(`${ROOT}\\old.txt`);
    expect(state.timeline[0]?.isDir).toBe(true);
  });
});

describe('reducer：status 事件', () => {
  it.each([
    { name: 'online', event: { type: 'status', state: 'online' } as ScanEvent, status: 'online', detail: null },
    {
      name: 'offline 带 detail',
      event: { type: 'status', state: 'offline', detail: '2/3 个根离线' } as ScanEvent,
      status: 'offline',
      detail: '2/3 个根离线',
    },
    { name: 'indexing', event: { type: 'status', state: 'indexing' } as ScanEvent, status: 'indexing', detail: null },
    { name: 'idle 空 detail 归一为 null', event: { type: 'status', state: 'idle', detail: '  ' } as ScanEvent, status: 'idle', detail: null },
  ])('$name', ({ event, status, detail }) => {
    const state = apply(initialState, event);
    expect(state.status).toBe(status);
    expect(state.statusDetail).toBe(detail);
    // status 不进入时间线、不计未读
    expect(state.timeline).toHaveLength(0);
    expect(state.unread).toBe(0);
  });

  it('非法 state 被忽略并计数', () => {
    const state = apply(initialState, { type: 'status', state: 'broken' } as unknown as ScanEvent);
    expect(state.status).toBe('idle');
    expect(state.unknownEventCount).toBe(1);
  });
});

describe('reducer：batch 事件', () => {
  const sample = Array.from({ length: 25 }, (_, index) =>
    makeFile({ path: `${ROOT}\\f${index}.txt`, name: `f${index}.txt` }),
  );

  it('sample 截断到 20 条，count / huge 保留', () => {
    const state = apply(initialState, { type: 'batch', root: ROOT, count: 1234, sample, huge: true });
    expect(state.timeline).toHaveLength(1);
    const entry = state.timeline[0];
    expect(entry?.kind).toBe('batch');
    expect(entry?.batch).toEqual({ count: 1234, sample: sample.slice(0, 20), huge: true });
    expect(state.unread).toBe(1);
  });

  it('huge 字段可缺省，按 false 处理', () => {
    const state = apply(initialState, { type: 'batch', root: ROOT, count: 201, sample: sample.slice(0, 5) });
    expect(state.timeline[0]?.batch?.huge).toBe(false);
  });
});

describe('reducer：recovered 分组', () => {
  it('recovered 插入分隔条目并把同根后续补报归组，直到 status online', () => {
    const recovered = apply(initialState, { type: 'recovered', root: ROOT, missedCount: 7 }, 100);
    expect(recovered.recovery).toEqual({ root: ROOT, missedCount: 7 });
    expect(recovered.timeline).toHaveLength(1);
    expect(recovered.timeline[0]?.kind).toBe('recovered');
    expect(recovered.timeline[0]?.missedCount).toBe(7);
    const groupId = recovered.timeline[0]?.id;
    expect(groupId).toBeDefined();

    const added = apply(recovered, { type: 'added', root: ROOT, files: [makeFile()] }, 200);
    expect(added.timeline[0]?.kind).toBe('added');
    expect(added.timeline[0]?.group).toBe(groupId);

    // 大小写不敏感的同根
    const upperRoot = '\\\\SERVER\\SHARE';
    const modified = apply(added, {
      type: 'modified',
      root: upperRoot,
      files: [makeFile({ path: `${upperRoot}\\report.txt` })],
    }, 300);
    expect(modified.timeline[0]?.group).toBe(groupId);

    // 其他根不归入该分组
    const other = apply(modified, {
      type: 'added',
      root: OTHER_ROOT,
      files: [makeFile({ path: `${OTHER_ROOT}\\x.txt`, name: 'x.txt' })],
    }, 400);
    expect(other.timeline[0]?.group).toBeUndefined();

    // offline / indexing 不关闭分组
    const offline = apply(other, { type: 'status', state: 'offline' }, 500);
    expect(apply(offline, { type: 'removed', root: ROOT, paths: [`${ROOT}\\gone.txt`] }, 600).timeline[0]?.group).toBe(groupId);

    // status online 关闭分组
    const online = apply(offline, { type: 'status', state: 'online' }, 700);
    const afterOnline = apply(online, { type: 'added', root: ROOT, files: [makeFile()] }, 800);
    expect(afterOnline.timeline[0]?.kind).toBe('added');
    expect(afterOnline.timeline[0]?.group).toBeUndefined();
  });
});

describe('reducer：有界与容错', () => {
  it('时间线硬上限 500，保留最新条目并丢弃最旧', () => {
    let state = initialState;
    for (let index = 0; index < 600; index += 1) {
      state = apply(state, {
        type: 'added',
        root: ROOT,
        files: [makeFile({ path: `${ROOT}\\file-${index}.txt`, name: `file-${index}.txt` })],
      }, index);
    }
    expect(state.timeline).toHaveLength(TIMELINE_LIMIT);
    expect(state.timeline[0]?.name).toBe('file-599.txt');
    expect(state.timeline[TIMELINE_LIMIT - 1]?.name).toBe('file-100.txt');
  });

  it('单个事件超过上限时只保留前 500 条', () => {
    const files = Array.from({ length: 501 }, (_, index) =>
      makeFile({ path: `${ROOT}\\bulk-${index}.txt`, name: `bulk-${index}.txt` }),
    );
    const state = apply(initialState, { type: 'added', root: ROOT, files }, 1);
    expect(state.timeline).toHaveLength(TIMELINE_LIMIT);
    expect(state.timeline[0]?.name).toBe('bulk-0.txt');
    expect(state.timeline.some((entry) => entry.name === 'bulk-500.txt')).toBe(false);
  });

  it('未知 type 忽略并计数，不改变其他状态', () => {
    const before = apply(initialState, { type: 'status', state: 'online' });
    const after = apply(before, { type: 'heartbeat', at: 1 } as unknown as ScanEvent);
    expect(after.timeline).toHaveLength(0);
    expect(after.status).toBe('online');
    expect(after.unknownEventCount).toBe(1);
    expect(before.unknownEventCount).toBe(0);
  });

  it.each([
    { name: 'added 的 files 非数组', event: { type: 'added', root: ROOT, files: 'nope' } as unknown as ScanEvent },
    { name: 'removed 的 paths 非数组', event: { type: 'removed', root: ROOT, paths: 42 } as unknown as ScanEvent },
    { name: 'batch 的 sample 非数组', event: { type: 'batch', root: ROOT, count: 10, sample: null } as unknown as ScanEvent },
    { name: 'moved 缺少 to', event: { type: 'moved', root: ROOT, from: `${ROOT}\\a`, isDir: false } as unknown as ScanEvent },
  ])('$name：忽略并计数', ({ event }) => {
    const state = apply(initialState, event);
    expect(state.timeline).toHaveLength(0);
    expect(state.unread).toBe(0);
    expect(state.unknownEventCount).toBe(1);
  });
});

describe('reducer：未读与错误', () => {
  it('未读累加，mark-read 清零（幂等）', () => {
    const withTwo = apply(initialState, {
      type: 'added',
      root: ROOT,
      files: [makeFile({ path: `${ROOT}\\1.txt`, name: '1.txt' }), makeFile({ path: `${ROOT}\\2.txt`, name: '2.txt' })],
    });
    expect(withTwo.unread).toBe(2);
    const read = reducer(withTwo, { type: 'mark-read' });
    expect(read.unread).toBe(0);
    expect(reducer(read, { type: 'mark-read' })).toBe(read);
  });

  it('set-error / clear-error 与空消息归一', () => {
    const withError = reducer(initialState, { type: 'set-error', message: '  连接失败  ' });
    expect(withError.error).toBe('连接失败');
    expect(reducer(withError, { type: 'clear-error' }).error).toBeNull();
    expect(reducer(withError, { type: 'set-error', message: '   ' }).error).toBeNull();
  });

  it('reset 回到初始状态', () => {
    const state = apply(initialState, { type: 'added', root: ROOT, files: [makeFile()] });
    expect(reducer(state, { type: 'reset' })).toEqual(initialState);
  });
});
