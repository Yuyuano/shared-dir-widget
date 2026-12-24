/** 命令封装测试：错误归一与参数形态（camelCase / limit 钳制）。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCAN_CONFIG } from './events';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

import {
  CommandError,
  getConfig,
  getRecentChanges,
  readableError,
  rescanNow,
  setWindowMode,
  startScan,
  stepWindowMode,
  updateConfig,
} from './api';

beforeEach(() => {
  mocks.invoke.mockReset();
});

describe('readableError', () => {
  const CASES: ReadonlyArray<{ name: string; error: unknown; expected: string }> = [
    { name: '字符串直接使用', error: 'boom', expected: 'boom' },
    { name: 'Error.message', error: new Error('network down'), expected: 'network down' },
    { name: '对象 message 字段', error: { message: 'permission denied' }, expected: '没有访问权限' },
    { name: '未知类型 JSON 化', error: { code: 42 }, expected: '{"code":42}' },
    { name: '空值', error: null, expected: '未知错误' },
    { name: '空白字符串', error: '   ', expected: '未知错误' },
    { name: '已知后端错误映射', error: 'scan is not running', expected: '监控未运行，请先开始监控' },
    { name: '嵌套错误映射', error: 'root is nested inside other', expected: '根目录存在嵌套，请去掉被包含的路径' },
  ];

  it.each(CASES)('$name', ({ error, expected }) => {
    expect(readableError(error)).toBe(expected);
  });

  it('去掉堆栈行并限制长度', () => {
    const multiline = readableError(new Error('第一行\n第二行\n第三行\n第四行'));
    expect(multiline).toBe('第一行 第二行 第三行');

    const long = readableError(`x${'a'.repeat(500)}`);
    expect(long).toHaveLength(301);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('命令封装', () => {
  it('后端错误包装为带命令名的 CommandError', async () => {
    mocks.invoke.mockRejectedValue('scan is not running');
    let caught: unknown;
    try {
      await rescanNow();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommandError);
    const commandError = caught as CommandError;
    expect(commandError.message).toBe('监控未运行，请先开始监控');
    expect(commandError.command).toBe('rescan_now');
  });

  it('start_scan 传 roots 与 config', async () => {
    mocks.invoke.mockResolvedValue(undefined);
    const config = { ...DEFAULT_SCAN_CONFIG, roots: ['\\\\server\\share'] };
    await startScan(['\\\\server\\share'], config);
    expect(mocks.invoke).toHaveBeenCalledWith('start_scan', {
      roots: ['\\\\server\\share'],
      config,
    });
  });

  it('update_config 传 config', async () => {
    mocks.invoke.mockResolvedValue(undefined);
    await updateConfig(DEFAULT_SCAN_CONFIG);
    expect(mocks.invoke).toHaveBeenCalledWith('update_config', { config: DEFAULT_SCAN_CONFIG });
  });

  it('get_config 返回配置', async () => {
    mocks.invoke.mockResolvedValue(DEFAULT_SCAN_CONFIG);
    await expect(getConfig()).resolves.toEqual(DEFAULT_SCAN_CONFIG);
    expect(mocks.invoke).toHaveBeenCalledWith('get_config', undefined);
  });

  it('get_recent_changes 把 limit 钳制到 1..=1000', async () => {
    mocks.invoke.mockResolvedValue([]);
    await getRecentChanges(50_000);
    expect(mocks.invoke).toHaveBeenLastCalledWith('get_recent_changes', { limit: 1000 });
    await getRecentChanges(0);
    expect(mocks.invoke).toHaveBeenLastCalledWith('get_recent_changes', { limit: 1 });
    await getRecentChanges(200.9);
    expect(mocks.invoke).toHaveBeenLastCalledWith('get_recent_changes', { limit: 200 });
  });

  it('rescan_now 默认传 root: null', async () => {
    mocks.invoke.mockResolvedValue(undefined);
    await rescanNow();
    expect(mocks.invoke).toHaveBeenCalledWith('rescan_now', { root: null });
  });

  it('set_window_mode 传 mode / animate / seamless，并透传过渡令牌', async () => {
    mocks.invoke.mockResolvedValue(3);

    await expect(setWindowMode('note', false)).resolves.toBe(3);
    expect(mocks.invoke).toHaveBeenCalledWith('set_window_mode', {
      mode: 'note',
      animate: false,
      seamless: false,
    });

    await setWindowMode('large', true, true);
    expect(mocks.invoke).toHaveBeenLastCalledWith('set_window_mode', {
      mode: 'large',
      animate: true,
      seamless: true,
    });
  });

  it('step_window_mode 传 token 与 progress', async () => {
    mocks.invoke.mockResolvedValue(undefined);

    await stepWindowMode(7, 0.5);
    expect(mocks.invoke).toHaveBeenCalledWith('step_window_mode', { token: 7, progress: 0.5 });
  });
});
