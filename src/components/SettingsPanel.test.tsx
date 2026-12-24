/** SettingsPanel 测试：前端校验、保存调用序列、roots 变化触发 stop_scan → start_scan、保存错误展示。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundController } from '../hooks/useBackground';
import type { NotificationController } from '../hooks/useNotifications';
import { DEFAULT_BACKGROUND_CROP, DEFAULT_BACKGROUND_SETTINGS } from '../lib/background';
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
  // 设置面板新增区块会调用这些命令：给测试提供无副作用的默认实现。
  clearHistory: vi.fn(async () => undefined),
  exportConfig: vi.fn(async () => '{}'),
  getAutostart: vi.fn(async () => false),
  importConfig: vi.fn(async () => ({ ...DEFAULT_SCAN_CONFIG })),
  probeRoots: vi.fn(async () => []),
  setAutostart: vi.fn(async () => undefined),
}));

const CONFIG = { ...DEFAULT_SCAN_CONFIG, roots: ['\\\\server\\share'] };

beforeEach(() => {
  mocks.updateConfig.mockReset().mockResolvedValue(undefined);
  mocks.stopScan.mockReset().mockResolvedValue(undefined);
  mocks.startScan.mockReset().mockResolvedValue(undefined);
});

function makeBackground(overrides: Partial<BackgroundController> = {}): BackgroundController {
  return {
    settings: { ...DEFAULT_BACKGROUND_SETTINGS },
    crop: { ...DEFAULT_BACKGROUND_CROP },
    customImage: null,
    busy: false,
    error: null,
    setChoice: vi.fn(),
    setBlur: vi.fn(),
    setTransparency: vi.fn(),
    setDim: vi.fn(),
    setBrightness: vi.fn(),
    setSaturation: vi.fn(),
    applyImageFile: vi.fn(async () => true),
    applyCrop: vi.fn(async () => true),
    removeImage: vi.fn(async () => undefined),
    reset: vi.fn(),
    clearError: vi.fn(),
    ...overrides,
  };
}

function makeNotifications(): NotificationController {
  return {
    settings: { enabled: true, changes: true, batch: true, status: true },
    granted: true,
    error: null,
    setEnabled: vi.fn(),
    setKinds: vi.fn(),
    clearError: vi.fn(),
  };
}

function renderPanel(background: BackgroundController = makeBackground()) {
  const onSaved = vi.fn();
  const onError = vi.fn();
  const onClose = vi.fn();
  render(
    <SettingsPanel
      config={CONFIG}
      background={background}
      notifications={makeNotifications()}
      onClose={onClose}
      onSaved={onSaved}
      onError={onError}
    />,
  );
  return { onSaved, onError, onClose, background };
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

  it('表单顶部集成窗口背景区域并透传当前选择', () => {
    const background = makeBackground({
      settings: { ...DEFAULT_BACKGROUND_SETTINGS, choice: 'aurora' },
    });
    renderPanel(background);

    expect(screen.getByRole('heading', { name: '窗口背景' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '极光' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '暮色' }));
    expect(background.setChoice).toHaveBeenCalledWith('dusk');
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });
});
