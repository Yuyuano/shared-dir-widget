/** SettingsPanel 测试：前端校验、保存调用序列、roots 变化触发 stop_scan → start_scan、保存错误展示。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCAN_CONFIG } from '../lib/events';
import { SettingsPanel } from './SettingsPanel';

const mocks = vi.hoisted(() => ({
  updateConfig: vi.fn(),
  stopScan: vi.fn(),
  startScan: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  updateConfig: mocks.updateConfig,
  stopScan: mocks.stopScan,
  startScan: mocks.startScan,
  readableError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

const CONFIG = { ...DEFAULT_SCAN_CONFIG, roots: ['\\\\server\\share'] };

beforeEach(() => {
  mocks.updateConfig.mockReset().mockResolvedValue(undefined);
  mocks.stopScan.mockReset().mockResolvedValue(undefined);
  mocks.startScan.mockReset().mockResolvedValue(undefined);
});

function renderPanel() {
  const onSaved = vi.fn();
  const onError = vi.fn();
  const onClose = vi.fn();
  render(<SettingsPanel config={CONFIG} onClose={onClose} onSaved={onSaved} onError={onError} />);
  return { onSaved, onError, onClose };
}

describe('SettingsPanel', () => {
  it('根目录清空时前端校验拦截，不调用 update_config', async () => {
    const { onSaved } = renderPanel();
    fireEvent.change(screen.getByLabelText('根目录 1'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('至少需要添加一个共享根目录')).toBeInTheDocument();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    expect(mocks.stopScan).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('数值越界时提示对应字段错误', async () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText(/稳定性判定次数/), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('稳定性次数需为 1–10 的整数')).toBeInTheDocument();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it('仅热更新字段变化时只调用 update_config', async () => {
    const { onSaved } = renderPanel();
    fireEvent.change(screen.getByLabelText(/全量校验周期/), { target: { value: '600' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledTimes(1));
    expect(mocks.updateConfig.mock.calls[0]?.[0]).toMatchObject({ pollFullIntervalSecs: 600 });
    expect(mocks.stopScan).not.toHaveBeenCalled();
    expect(mocks.startScan).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('配置已保存，已热更新')).toBeInTheDocument();
  });

  it('roots 变化时按 update_config → stop_scan → start_scan 顺序重启', async () => {
    const { onSaved } = renderPanel();
    fireEvent.change(screen.getByLabelText('根目录 1'), { target: { value: '\\\\server\\other\\' } });
    // 保存前提示需要重启
    expect(await screen.findByText(/保存后将自动重启监控/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.startScan).toHaveBeenCalledTimes(1));
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1);
    expect(mocks.updateConfig.mock.calls[0]?.[0]).toMatchObject({ roots: ['\\\\server\\other'] });
    expect(mocks.stopScan).toHaveBeenCalledTimes(1);
    expect(mocks.startScan.mock.calls[0]?.[0]).toEqual(['\\\\server\\other']);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('配置已保存，监控已重启')).toBeInTheDocument();
  });

  it('保存失败时展示归一后的错误并通知外层', async () => {
    const { onError } = renderPanel();
    mocks.updateConfig.mockRejectedValue(new Error('保存失败：磁盘只读'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/保存失败：保存失败：磁盘只读/)).toBeInTheDocument();
    expect(onError).toHaveBeenCalledWith('保存失败：磁盘只读');
    expect(mocks.stopScan).not.toHaveBeenCalled();
  });
});
