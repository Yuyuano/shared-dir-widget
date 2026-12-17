/**
 * BackgroundSettings 测试：
 * 选项与 aria-pressed、自定义图片入口（无图 → 文件选择；有图 → 直接选中）、文件输入、
 * 五个画面调节滑杆（模糊 / 透明度 / 遮罩 / 亮度 / 饱和度）、实时预览结构与变量、
 * 自定义图片操作、忙碌 / 错误状态与可访问性。
 * 不依赖真实浏览器文件对话框或 IndexedDB；全部状态通过 props 注入。
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_BLUR_MAX,
  BACKGROUND_BLUR_MIN,
  BACKGROUND_BRIGHTNESS_MAX,
  BACKGROUND_BRIGHTNESS_MIN,
  BACKGROUND_DIM_MAX,
  BACKGROUND_DIM_MIN,
  BACKGROUND_PRESETS,
  BACKGROUND_SATURATION_MAX,
  BACKGROUND_SATURATION_MIN,
  BACKGROUND_TRANSPARENCY_MAX,
  BACKGROUND_TRANSPARENCY_MIN,
  CROP_TARGET_ASPECT,
  DEFAULT_BACKGROUND_CROP,
  cropRectForMode,
  type BackgroundCrop,
  type BackgroundSettings as BackgroundSettingsValue,
  type StoredBackgroundImage,
} from '../lib/background';
import { BackgroundSettings, type BackgroundSettingsProps } from './BackgroundSettings';

// vitest 配置已启用 restoreMocks；这里再显式恢复一次，确保对 HTMLInputElement.prototype.click
// 的 spy 在本文件内一定被还原（不影响其它测试文件）。
afterEach(() => {
  vi.restoreAllMocks();
});

const BASE_SETTINGS: BackgroundSettingsValue = {
  version: 1,
  choice: 'default',
  blur: 0,
  transparency: 0,
  dim: 55,
  brightness: 100,
  saturation: 100,
};

const CUSTOM_IMAGE: StoredBackgroundImage = {
  dataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  name: '山间晨雾.png',
};

const TUNING_LABELS = ['模糊', '透明度', '遮罩', '亮度', '饱和度'] as const;

interface Overrides {
  settings?: Partial<BackgroundSettingsValue>;
  customImage?: StoredBackgroundImage | null;
  busy?: boolean;
  error?: string | null;
  crop?: BackgroundCrop;
}

function setup(overrides: Overrides = {}) {
  const onChoice = vi.fn();
  const onBlurChange = vi.fn();
  const onTransparencyChange = vi.fn();
  const onDimChange = vi.fn();
  const onBrightnessChange = vi.fn();
  const onSaturationChange = vi.fn();
  const onChooseImage = vi.fn().mockResolvedValue(undefined);
  const onApplyCrop = vi.fn().mockResolvedValue(true);
  const onRemoveImage = vi.fn().mockResolvedValue(undefined);
  const onReset = vi.fn();
  const onClearError = vi.fn();

  let current: BackgroundSettingsProps = {
    settings: { ...BASE_SETTINGS, ...overrides.settings },
    crop: overrides.crop ?? DEFAULT_BACKGROUND_CROP,
    customImage: overrides.customImage ?? null,
    busy: overrides.busy ?? false,
    error: overrides.error ?? null,
    onChoice,
    onBlurChange,
    onTransparencyChange,
    onDimChange,
    onBrightnessChange,
    onSaturationChange,
    onChooseImage,
    onApplyCrop,
    onRemoveImage,
    onReset,
    onClearError,
  };

  const view = render(<BackgroundSettings {...current} />);

  /** 模拟父组件以新的 props 重渲染（只覆盖给出的字段）。 */
  const set = (next: Overrides): void => {
    current = {
      ...current,
      settings: { ...current.settings, ...next.settings },
      crop: next.crop === undefined ? current.crop : next.crop,
      customImage: next.customImage === undefined ? current.customImage : next.customImage,
      busy: next.busy === undefined ? current.busy : next.busy,
      error: next.error === undefined ? current.error : next.error,
    };
    view.rerender(<BackgroundSettings {...current} />);
  };

  return {
    ...view,
    set,
    onChoice,
    onBlurChange,
    onTransparencyChange,
    onDimChange,
    onBrightnessChange,
    onSaturationChange,
    onChooseImage,
    onApplyCrop,
    onRemoveImage,
    onReset,
    onClearError,
  };
}

function optionGroup(): HTMLElement {
  return screen.getByRole('group', { name: '背景样式' });
}

function getOption(name: string): HTMLElement {
  return within(optionGroup()).getByRole('button', { name });
}

function fileInput(): HTMLInputElement {
  return screen.getByLabelText('选择背景图片') as HTMLInputElement;
}

function getSlider(name: string): HTMLInputElement {
  return screen.getByRole('slider', { name }) as HTMLInputElement;
}

/** 给 input 安装可写的 files / value 属性，绕开 jsdom 对文件输入只读限制。 */
function setInputFiles(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, 'files', { configurable: true, value: files });
}

/** 读取预览层上的五个内联 CSS 变量。 */
function previewVars(container: HTMLElement): Record<string, string> {
  const backdrop = container.querySelector('.appearance-preview .app__backdrop') as HTMLElement;
  return {
    dim: backdrop.style.getPropertyValue('--bg-dim'),
    blur: backdrop.style.getPropertyValue('--bg-blur'),
    opacity: backdrop.style.getPropertyValue('--bg-opacity'),
    brightness: backdrop.style.getPropertyValue('--bg-brightness'),
    saturation: backdrop.style.getPropertyValue('--bg-saturation'),
  };
}

describe('BackgroundSettings · 选项', () => {
  it('渲染 5 个预设与自定义，当前选项 aria-pressed=true，点击预设触发 onChoice', () => {
    const { onChoice, onClearError, container } = setup({ settings: { choice: 'mist' } });

    expect(screen.getByRole('heading', { name: '窗口背景', level: 3 })).toBeInTheDocument();
    expect(
      screen.getByText('选择内置氛围或本机图片，立即生效并自动保存'),
    ).toBeInTheDocument();

    const buttons = within(optionGroup()).getAllByRole('button');
    expect(buttons).toHaveLength(BACKGROUND_PRESETS.length + 1);
    expect(buttons.map((button) => button.textContent)).toEqual([
      '默认材质',
      '晨雾',
      '极光',
      '暮色',
      '湖光',
      '自定义',
    ]);

    for (const preset of BACKGROUND_PRESETS) {
      const button = getOption(preset.label);
      expect(button).toHaveAttribute('type', 'button');
      expect(button).toHaveAttribute('aria-pressed', preset.id === 'mist' ? 'true' : 'false');
      expect(button).toHaveAttribute('title');
      expect(button.querySelector(`.bg-art--${preset.id}`)).not.toBeNull();
    }

    const custom = getOption('自定义');
    expect(custom).toHaveAttribute('aria-pressed', 'false');
    expect(custom).toHaveAttribute('title', '选择本机图片作为背景');
    expect(custom.querySelector('.bg-option__add')).not.toBeNull();

    // 选中态不只靠颜色：只有一个选中项，且带对勾徽标与强调 class
    expect(container.querySelectorAll('.bg-option--selected')).toHaveLength(1);
    const selected = container.querySelector('.bg-option--selected') as HTMLElement;
    expect(selected).toHaveTextContent('晨雾');
    expect(selected.querySelector('.bg-option__check svg')).not.toBeNull();
    expect(container.querySelectorAll('.bg-option__check')).toHaveLength(1);

    fireEvent.click(getOption('极光'));
    expect(onChoice).toHaveBeenCalledTimes(1);
    expect(onChoice).toHaveBeenCalledWith('aurora');
    expect(onClearError.mock.invocationCallOrder[0]).toBeLessThan(
      onChoice.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('无自定义图片时点击“自定义”只打开隐藏文件输入，不调用 onChoice', () => {
    const { onChoice, onClearError } = setup();
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {});
    const input = fileInput();

    fireEvent.click(getOption('自定义'));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy.mock.instances[0]).toBe(input);
    expect(onChoice).not.toHaveBeenCalled();
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onClearError.mock.invocationCallOrder[0]).toBeLessThan(
      clickSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('已有自定义图片时点击“自定义”直接选中 custom，不再打开文件输入', () => {
    const { onChoice, onClearError } = setup({ customImage: CUSTOM_IMAGE });
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {});

    fireEvent.click(getOption('自定义'));

    expect(onChoice).toHaveBeenCalledTimes(1);
    expect(onChoice).toHaveBeenCalledWith('custom');
    expect(onClearError).toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('“恢复默认”先清错再调用 onReset，并保留已上传图片的操作行', () => {
    const { onReset, onClearError } = setup({
      settings: { choice: 'aurora', blur: 16, dim: 70 },
      customImage: CUSTOM_IMAGE,
    });

    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onClearError.mock.invocationCallOrder[0]).toBeLessThan(
      onReset.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    // reset 只重置设置；图片仍保留，因此更换 / 移除入口继续展示
    expect(screen.getByRole('button', { name: '更换图片' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除图片' })).toBeInTheDocument();
  });
});

describe('BackgroundSettings · 文件输入', () => {
  it('选择文件后调用 onChooseImage 并清空 input.value；无文件时忽略', () => {
    const { onChooseImage, onClearError } = setup();
    const input = fileInput();

    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute(
      'accept',
      'image/png,image/jpeg,image/webp,image/gif,image/bmp',
    );
    expect(input).not.toHaveAttribute('multiple');
    expect(input).toHaveClass('visually-hidden');

    const file = new File(['png-bytes'], 'lake.png', { type: 'image/png' });
    // 模拟浏览器里的旧文件名：处理完必须被清空，同一文件才能再次触发 change
    Object.defineProperty(input, 'value', {
      configurable: true,
      writable: true,
      value: 'C:\\fakepath\\lake.png',
    });
    setInputFiles(input, [file]);

    fireEvent.change(input);

    expect(input.value).toBe('');
    expect(onChooseImage).toHaveBeenCalledTimes(1);
    expect(onChooseImage.mock.calls[0]?.[0]).toBe(file);
    expect(onChooseImage.mock.calls[0]?.[0]).toBeInstanceOf(File);
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onClearError.mock.invocationCallOrder[0]).toBeLessThan(
      onChooseImage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );

    onChooseImage.mockClear();
    onClearError.mockClear();

    // 没有文件：不调用任何回调
    setInputFiles(input, []);
    fireEvent.change(input);
    expect(onChooseImage).not.toHaveBeenCalled();
    expect(onClearError).not.toHaveBeenCalled();
  });

  it('onChooseImage 返回的 Promise 拒绝被吞掉，不产生未处理拒绝', async () => {
    const { onChooseImage } = setup();
    onChooseImage.mockRejectedValueOnce(new Error('读取图片失败'));
    const input = fileInput();
    const file = new File(['x'], 'bad.png', { type: 'image/png' });
    setInputFiles(input, [file]);

    fireEvent.change(input);
    await Promise.resolve();
    await Promise.resolve();

    expect(onChooseImage).toHaveBeenCalledTimes(1);
    expect(onChooseImage).toHaveBeenCalledWith(file);
  });
});

describe('BackgroundSettings · 五个画面调节滑杆', () => {
  it('按 模糊→透明度→遮罩→亮度→饱和度 渲染 5 个滑杆，范围 / 当前值 / output 正确', () => {
    const { container } = setup({
      settings: {
        choice: 'mist',
        blur: 12,
        transparency: 35,
        dim: 55,
        brightness: 115,
        saturation: 80,
      },
    });

    expect(screen.getByRole('group', { name: '背景调节' })).toBeInTheDocument();
    const tunings = [...container.querySelectorAll<HTMLElement>('.bg-tunings .bg-slider')];
    expect(tunings.map((el) => el.getAttribute('data-tuning'))).toEqual([
      'blur',
      'transparency',
      'dim',
      'brightness',
      'saturation',
    ]);
    expect(screen.getAllByRole('slider')).toHaveLength(5);

    const expected = [
      { name: '模糊', min: BACKGROUND_BLUR_MIN, max: BACKGROUND_BLUR_MAX, value: 12, output: '12px' },
      {
        name: '透明度',
        min: BACKGROUND_TRANSPARENCY_MIN,
        max: BACKGROUND_TRANSPARENCY_MAX,
        value: 35,
        output: '35%',
      },
      { name: '遮罩', min: BACKGROUND_DIM_MIN, max: BACKGROUND_DIM_MAX, value: 55, output: '55%' },
      {
        name: '亮度',
        min: BACKGROUND_BRIGHTNESS_MIN,
        max: BACKGROUND_BRIGHTNESS_MAX,
        value: 115,
        output: '115%',
      },
      {
        name: '饱和度',
        min: BACKGROUND_SATURATION_MIN,
        max: BACKGROUND_SATURATION_MAX,
        value: 80,
        output: '80%',
      },
    ];

    for (const item of expected) {
      const slider = getSlider(item.name);
      expect(slider.type).toBe('range');
      expect(slider.min).toBe(String(item.min));
      expect(slider.max).toBe(String(item.max));
      expect(slider.step).toBe('1');
      expect(slider.value).toBe(String(item.value));
      expect(slider).toBeEnabled();
      expect(slider).toHaveAttribute('aria-valuetext', item.output);
      const output = screen.getByText(item.output);
      expect(output.tagName).toBe('OUTPUT');
      expect(output).toHaveAttribute('for', slider.id);
    }
  });

  it('分别触发 onTransparencyChange / onBrightnessChange / onSaturationChange 并传 number', () => {
    const {
      onBlurChange,
      onTransparencyChange,
      onDimChange,
      onBrightnessChange,
      onSaturationChange,
    } = setup({
      settings: {
        choice: 'mist',
        blur: 12,
        transparency: 35,
        dim: 55,
        brightness: 115,
        saturation: 80,
      },
    });

    fireEvent.change(getSlider('模糊'), { target: { value: '18' } });
    expect(onBlurChange).toHaveBeenCalledTimes(1);
    expect(onBlurChange).toHaveBeenCalledWith(18);
    expect(typeof onBlurChange.mock.calls[0]?.[0]).toBe('number');

    fireEvent.change(getSlider('透明度'), { target: { value: '60' } });
    expect(onTransparencyChange).toHaveBeenCalledTimes(1);
    expect(onTransparencyChange).toHaveBeenCalledWith(60);
    expect(typeof onTransparencyChange.mock.calls[0]?.[0]).toBe('number');

    fireEvent.change(getSlider('遮罩'), { target: { value: '70' } });
    expect(onDimChange).toHaveBeenCalledTimes(1);
    expect(onDimChange).toHaveBeenCalledWith(70);
    expect(typeof onDimChange.mock.calls[0]?.[0]).toBe('number');

    fireEvent.change(getSlider('亮度'), { target: { value: '90' } });
    expect(onBrightnessChange).toHaveBeenCalledTimes(1);
    expect(onBrightnessChange).toHaveBeenCalledWith(90);
    expect(typeof onBrightnessChange.mock.calls[0]?.[0]).toBe('number');

    fireEvent.change(getSlider('饱和度'), { target: { value: '140' } });
    expect(onSaturationChange).toHaveBeenCalledTimes(1);
    expect(onSaturationChange).toHaveBeenCalledWith(140);
    expect(typeof onSaturationChange.mock.calls[0]?.[0]).toBe('number');

    // 每次只触发自己对应的回调
    expect(onBlurChange).toHaveBeenCalledTimes(1);
    expect(onTransparencyChange).toHaveBeenCalledTimes(1);
    expect(onDimChange).toHaveBeenCalledTimes(1);
    expect(onBrightnessChange).toHaveBeenCalledTimes(1);
    expect(onSaturationChange).toHaveBeenCalledTimes(1);
  });

  it('默认材质时 5 个滑杆全部禁用但保留受控值；切到预设后全部启用并反映当前值', () => {
    const { set } = setup({
      settings: {
        choice: 'default',
        blur: 16,
        transparency: 40,
        dim: 70,
        brightness: 120,
        saturation: 90,
      },
    });

    for (const name of TUNING_LABELS) {
      expect(getSlider(name)).toBeDisabled();
    }
    // 受控值不被重置
    expect(getSlider('模糊').value).toBe('16');
    expect(getSlider('透明度').value).toBe('40');
    expect(getSlider('遮罩').value).toBe('70');
    expect(getSlider('亮度').value).toBe('120');
    expect(getSlider('饱和度').value).toBe('90');
    for (const output of ['16px', '40%', '70%', '120%', '90%']) {
      expect(screen.getByText(output)).toBeInTheDocument();
    }
    expect(
      screen.getByText('默认材质不叠加自定义背景，选择预设或图片后可调节'),
    ).toBeInTheDocument();

    set({ settings: { choice: 'lake' } });

    for (const name of TUNING_LABELS) {
      expect(getSlider(name)).toBeEnabled();
    }
    expect(getSlider('模糊').value).toBe('16');
    expect(getSlider('透明度').value).toBe('40');
    expect(getSlider('遮罩').value).toBe('70');
    expect(getSlider('亮度').value).toBe('120');
    expect(getSlider('饱和度').value).toBe('90');
    for (const output of ['16px', '40%', '70%', '120%', '90%']) {
      expect(screen.getByText(output)).toBeInTheDocument();
    }
    expect(
      screen.getByText(
        '透明度越高背景越淡，逐渐透出默认材质；遮罩越强文字越清晰；模糊柔化细节，亮度/饱和度微调画面。',
      ),
    ).toBeInTheDocument();
    expect(getOption('湖光')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('BackgroundSettings · 自定义图片', () => {
  it('已有图片时展示文件名、缩略图与更换/移除按钮，移除调用 onRemoveImage', async () => {
    const { onRemoveImage, onClearError, container } = setup({
      settings: { choice: 'mist', blur: 8, dim: 60 },
      customImage: CUSTOM_IMAGE,
    });

    const name = screen.getByText(CUSTOM_IMAGE.name);
    expect(name).toHaveClass('bg-custom-file__name');
    expect(name).toHaveAttribute('title', CUSTOM_IMAGE.name);

    const thumb = container.querySelector('.bg-options img.bg-option__img') as HTMLImageElement;
    expect(thumb).not.toBeNull();
    expect(thumb.getAttribute('src')).toBe(CUSTOM_IMAGE.dataUrl);
    expect(thumb).toHaveAttribute('alt', '');
    expect(getOption('自定义')).toHaveAttribute('title', `使用自定义图片：${CUSTOM_IMAGE.name}`);

    expect(screen.getByRole('button', { name: '更换图片' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '移除图片' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '选择图片' })).not.toBeInTheDocument();
    expect(
      screen.getByText(
        '支持 JPG / PNG / WebP / GIF / BMP，单张不超过 8 MB。图片仅保存在本机，不会上传。',
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '移除图片' }));
    await waitFor(() => expect(onRemoveImage).toHaveBeenCalledTimes(1));
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onClearError.mock.invocationCallOrder[0]).toBeLessThan(
      onRemoveImage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('“更换图片”只触发隐藏文件输入，不改变当前选择', () => {
    const { onChoice, onChooseImage } = setup({
      settings: { choice: 'custom' },
      customImage: CUSTOM_IMAGE,
    });
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {});
    const input = fileInput();

    fireEvent.click(screen.getByRole('button', { name: '更换图片' }));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy.mock.instances[0]).toBe(input);
    expect(onChoice).not.toHaveBeenCalled();
    expect(onChooseImage).not.toHaveBeenCalled();
  });

  it('无图片但 choice 为 custom 时提供“选择图片”入口，预览回退默认材质', () => {
    const { onChoice, container } = setup({ settings: { choice: 'custom' } });
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {});

    expect(screen.getByText('尚未选择图片')).toBeInTheDocument();
    expect(getOption('自定义')).toHaveAttribute('aria-pressed', 'true');
    expect(getOption('自定义').querySelector('.bg-option__add')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '移除图片' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '选择图片' }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(onChoice).not.toHaveBeenCalled();

    const preview = container.querySelector('.appearance-preview') as HTMLElement;
    expect(preview.querySelector('.bg-art--default')).not.toBeNull();
    expect(preview.querySelector('img')).toBeNull();
  });
});

describe('BackgroundSettings · 实时预览', () => {
  it('复用 App 背景结构，并随选项、模糊与遮罩实时更新', () => {
    const { container, set } = setup({ settings: { choice: 'mist', blur: 12, dim: 55 } });

    const preview = container.querySelector('.appearance-preview') as HTMLElement;
    expect(preview).not.toBeNull();
    expect(preview).toHaveAttribute('aria-hidden', 'true');
    expect(preview.querySelector('.app__backdrop__scrim')).not.toBeNull();
    expect(preview.querySelector('.appearance-preview__title')).not.toBeNull();
    expect(preview.querySelectorAll('.appearance-preview__row')).toHaveLength(2);

    let backdrop = preview.querySelector('.app__backdrop') as HTMLElement;
    expect(backdrop.style.getPropertyValue('--bg-dim')).toBe('0.55');
    expect(backdrop.style.getPropertyValue('--bg-blur')).toBe('12px');
    let art = preview.querySelector('.app__backdrop__art') as HTMLElement;
    expect(art).toHaveClass('bg-art--mist');
    expect(backdrop.querySelector('.app__backdrop__scrim')).not.toBeNull();

    set({ settings: { choice: 'dusk', blur: 20, dim: 80 } });
    backdrop = container.querySelector('.appearance-preview .app__backdrop') as HTMLElement;
    art = container.querySelector('.appearance-preview .app__backdrop__art') as HTMLElement;
    expect(art).toHaveClass('bg-art--dusk');
    expect(backdrop.style.getPropertyValue('--bg-dim')).toBe('0.8');
    expect(backdrop.style.getPropertyValue('--bg-blur')).toBe('20px');

    set({ customImage: CUSTOM_IMAGE, settings: { choice: 'custom', blur: 4, dim: 60 } });
    backdrop = container.querySelector('.appearance-preview .app__backdrop') as HTMLElement;
    art = container.querySelector('.appearance-preview .app__backdrop__art') as HTMLElement;
    expect(art.className).not.toContain('bg-art--');
    expect(art.style.backgroundImage).toContain('data:image/png;base64,');
    expect(backdrop.style.getPropertyValue('--bg-dim')).toBe('0.6');
    expect(backdrop.style.getPropertyValue('--bg-blur')).toBe('4px');
  });

  it('透明度 / 亮度 / 饱和度变化时同步更新 --bg-opacity / --bg-brightness / --bg-saturation', () => {
    const { container, set } = setup({
      settings: {
        choice: 'mist',
        blur: 12,
        transparency: 60,
        dim: 55,
        brightness: 115,
        saturation: 80,
      },
    });

    expect(previewVars(container)).toEqual({
      dim: '0.55',
      blur: '12px',
      opacity: '0.4',
      brightness: '1.15',
      saturation: '0.8',
    });
    expect(container.querySelector('.appearance-preview .app__backdrop__art')).toHaveClass(
      'bg-art--mist',
    );

    set({
      settings: {
        choice: 'dusk',
        blur: 20,
        transparency: 25,
        dim: 80,
        brightness: 90,
        saturation: 140,
      },
    });
    expect(previewVars(container)).toEqual({
      dim: '0.8',
      blur: '20px',
      opacity: '0.75',
      brightness: '0.9',
      saturation: '1.4',
    });
    expect(container.querySelector('.appearance-preview .app__backdrop__art')).toHaveClass(
      'bg-art--dusk',
    );

    // 极值换算（未到 100% 透明）：透明度 40 → opacity 0.6；亮度 50 → 0.5；饱和度 200 → 2
    set({ settings: { transparency: 40, brightness: 50, saturation: 200 } });
    expect(previewVars(container)).toEqual({
      dim: '0.8',
      blur: '20px',
      opacity: '0.6',
      brightness: '0.5',
      saturation: '2',
    });

    // 透明度 100% 时 App 不渲染背景层；预览应回到与默认材质一致的静态近似，而不是空白或半透明。
    set({ settings: { transparency: 100 } });
    expect(previewVars(container)).toEqual({
      dim: '0.55',
      blur: '0px',
      opacity: '1',
      brightness: '1',
      saturation: '1',
    });
    expect(container.querySelector('.appearance-preview .app__backdrop__art')).toHaveClass(
      'bg-art--default',
    );
  });

  it('默认材质时预览用静态近似：art=default，opacity/brightness/saturation=1，dim=0.55，blur=0', () => {
    const { container } = setup({
      settings: {
        choice: 'default',
        blur: 20,
        transparency: 60,
        dim: 80,
        brightness: 130,
        saturation: 70,
      },
    });
    const preview = container.querySelector('.appearance-preview') as HTMLElement;
    const art = preview.querySelector('.app__backdrop__art') as HTMLElement;
    expect(art).toHaveClass('bg-art--default');
    expect(preview.querySelector('.app__backdrop__scrim')).not.toBeNull();
    expect(previewVars(container)).toEqual({
      dim: '0.55',
      blur: '0px',
      opacity: '1',
      brightness: '1',
      saturation: '1',
    });
  });

  it('customImage 的 data URL 不合法时预览与缩略图都退回安全状态', () => {
    const { container } = setup({
      settings: { choice: 'custom', transparency: 20, dim: 70 },
      customImage: { dataUrl: 'url(javascript:alert(1))', name: '伪装.png' },
    });
    const preview = container.querySelector('.appearance-preview') as HTMLElement;
    expect(preview.querySelector('.app__backdrop__art')).toHaveClass('bg-art--default');
    expect(preview.querySelector('.app__backdrop__art')?.getAttribute('style')).toBeNull();
    expect(preview.querySelector('img')).toBeNull();
    expect(screen.getByText('尚未选择图片')).toBeInTheDocument();
    expect(container.querySelector('.bg-option__img')).toBeNull();
    expect(previewVars(container)).toEqual({
      dim: '0.55',
      blur: '0px',
      opacity: '1',
      brightness: '1',
      saturation: '1',
    });
  });
});

describe('BackgroundSettings · 忙碌与错误', () => {
  it('busy 时显示保存状态并禁用所有背景操作（含 5 个滑杆），回调不触发', () => {
    const {
      onChoice,
      onBlurChange,
      onTransparencyChange,
      onDimChange,
      onBrightnessChange,
      onSaturationChange,
      onChooseImage,
      onRemoveImage,
      onReset,
    } = setup({
      settings: { choice: 'mist', blur: 8, dim: 60 },
      customImage: CUSTOM_IMAGE,
      busy: true,
    });

    const status = screen.getByText('正在保存背景…');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');

    for (const button of within(optionGroup()).getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
    for (const name of ['恢复默认', '更换图片', '移除图片']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    const sliders = screen.getAllByRole('slider');
    expect(sliders).toHaveLength(5);
    for (const slider of sliders) {
      expect(slider).toBeDisabled();
    }
    const input = fileInput();
    expect(input).toBeDisabled();

    fireEvent.click(getOption('极光'));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    fireEvent.click(screen.getByRole('button', { name: '移除图片' }));
    fireEvent.click(screen.getByRole('button', { name: '更换图片' }));
    fireEvent.change(getSlider('模糊'), { target: { value: '20' } });
    fireEvent.change(getSlider('透明度'), { target: { value: '60' } });
    fireEvent.change(getSlider('遮罩'), { target: { value: '80' } });
    fireEvent.change(getSlider('亮度'), { target: { value: '120' } });
    fireEvent.change(getSlider('饱和度'), { target: { value: '150' } });
    setInputFiles(input, [new File(['x'], 'x.png', { type: 'image/png' })]);
    fireEvent.change(input);

    expect(onChoice).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
    expect(onRemoveImage).not.toHaveBeenCalled();
    expect(onBlurChange).not.toHaveBeenCalled();
    expect(onTransparencyChange).not.toHaveBeenCalled();
    expect(onDimChange).not.toHaveBeenCalled();
    expect(onBrightnessChange).not.toHaveBeenCalled();
    expect(onSaturationChange).not.toHaveBeenCalled();
    expect(onChooseImage).not.toHaveBeenCalled();
    expect(screen.queryByText('正在保存背景…')).toBeInTheDocument();
  });

  it('error 存在时展示 alert，点击“知道了”调用 onClearError', () => {
    const { onClearError, onChoice } = setup({ error: '图片超过 8 MB，请压缩后重试' });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('图片超过 8 MB，请压缩后重试');

    fireEvent.click(within(alert).getByRole('button', { name: '知道了' }));

    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onChoice).not.toHaveBeenCalled();
  });
});

describe('BackgroundSettings · 裁剪与便签预览', () => {
  const SIZED_IMAGE: StoredBackgroundImage = { ...CUSTOM_IMAGE, width: 1600, height: 900 };

  it('有自定义图片时才出现裁剪入口；应用成功后关闭编辑器并回传裁剪与图片尺寸', async () => {
    const empty = setup({ settings: { choice: 'custom' } });
    expect(screen.queryByRole('button', { name: '裁剪' })).not.toBeInTheDocument();
    empty.unmount();

    const { onApplyCrop } = setup({
      settings: { choice: 'custom' },
      customImage: SIZED_IMAGE,
    });
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
    expect(screen.getByRole('heading', { name: '裁剪背景' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '裁剪' })).toHaveAttribute('aria-expanded', 'true');
    expect(
      within(screen.getByRole('group', { name: '裁剪目标' })).getByRole('button', { name: /大窗/ }),
    ).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() =>
      expect(onApplyCrop).toHaveBeenCalledWith(DEFAULT_BACKGROUND_CROP, { width: 1600, height: 900 }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument(),
    );
  });

  it('应用未保存成功（返回 false）时编辑器保持打开；取消关闭且不再调用应用', async () => {
    const { onApplyCrop } = setup({
      settings: { choice: 'custom' },
      customImage: SIZED_IMAGE,
    });
    onApplyCrop.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() => expect(onApplyCrop).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('heading', { name: '裁剪背景' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();
    expect(onApplyCrop).toHaveBeenCalledTimes(1);
  });

  it('「裁剪」是真正的展开 / 收起开关：aria-controls 指向编辑区，关闭后焦点回到触发按钮', () => {
    setup({ settings: { choice: 'custom' }, customImage: SIZED_IMAGE });
    const trigger = screen.getByRole('button', { name: '裁剪' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    const controls = trigger.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    trigger.focus();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const host = document.getElementById(controls ?? '');
    expect(host).not.toBeNull();
    expect(host).toContainElement(screen.getByRole('heading', { name: '裁剪背景' }));

    fireEvent.click(trigger);
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const cancel = screen.getByRole('button', { name: '取消' });
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('「更换图片 / 移除图片 / 恢复默认」先关闭裁剪编辑器，不留下旧草稿', () => {
    const { onRemoveImage, onReset } = setup({
      settings: { choice: 'custom' },
      customImage: SIZED_IMAGE,
    });
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
    fireEvent.click(screen.getByRole('button', { name: '更换图片' }));
    expect(clickSpy).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '裁剪' }));
    fireEvent.click(screen.getByRole('button', { name: '移除图片' }));
    expect(onRemoveImage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading', { name: '裁剪背景' })).not.toBeInTheDocument();
  });

  it('预览可切换大窗 / 便签形态，并按对应的裁剪选区渲染（便签自动取景会换算）', () => {
    const crop: BackgroundCrop = {
      large: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
      noteMode: 'auto',
      note: null,
    };
    const { container } = setup({
      settings: { choice: 'custom' },
      customImage: SIZED_IMAGE,
      crop,
    });
    const preview = () => container.querySelector<HTMLElement>('.appearance-preview')!;
    const art = () => preview().querySelector<HTMLElement>('.app__backdrop__art')!;

    expect(preview()).toHaveAttribute('data-preview-mode', 'large');
    expect(screen.getByRole('button', { name: '预览大窗形态' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(art()).toHaveClass('app__backdrop__art--cropped');
    expect(art().style.getPropertyValue('--bg-crop-x')).toBe('0.1');
    expect(art().style.getPropertyValue('--bg-crop-w')).toBe('0.5');

    fireEvent.click(screen.getByRole('button', { name: '预览便签形态' }));
    expect(preview()).toHaveAttribute('data-preview-mode', 'note');
    expect(preview().querySelector('.app__backdrop')).toHaveAttribute('data-mode', 'note');
    expect(screen.getByRole('button', { name: '预览便签形态' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const expected = cropRectForMode(crop, 'note', 1600, 900)!;
    expect(art()).toHaveClass('app__backdrop__art--cropped');
    expect(Number(art().style.getPropertyValue('--bg-crop-x'))).toBeCloseTo(expected.x, 5);
    expect(Number(art().style.getPropertyValue('--bg-crop-w'))).toBeCloseTo(expected.width, 5);
    expect(Number(art().style.getPropertyValue('--bg-crop-h'))).toBeCloseTo(expected.height, 5);

    fireEvent.click(screen.getByRole('button', { name: '预览大窗形态' }));
    expect(preview()).toHaveAttribute('data-preview-mode', 'large');
    expect(art().style.getPropertyValue('--bg-crop-x')).toBe('0.1');
  });

  it('便签自定义选区在预览里也使用自己的选区变量', () => {
    const { container } = setup({
      settings: { choice: 'custom' },
      customImage: SIZED_IMAGE,
      crop: {
        large: null,
        noteMode: 'custom',
        note: { x: 0.3, y: 0.2, width: 0.2, height: 0.25 },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '预览便签形态' }));
    const art = container.querySelector<HTMLElement>('.appearance-preview .app__backdrop__art')!;
    expect(art).toHaveClass('app__backdrop__art--cropped');
    expect(art.style.getPropertyValue('--bg-crop-y')).toBe('0.2');
    expect(art.style.getPropertyValue('--bg-crop-w')).toBe('0.2');

    // 切回大窗：没有 large 选区时预览保持单选区、无裁剪变量（CSS cover 整图）。
    fireEvent.click(screen.getByRole('button', { name: '预览大窗形态' }));
    expect(art).not.toHaveClass('app__backdrop__art--cropped');
    expect(art.style.getPropertyValue('--bg-crop-w')).toBe('');
  });

  it('图片记录没有像素尺寸时，便签自动取景不会凭空计算（预览仍用 CSS cover，不崩溃）', () => {
    setup({
      settings: { choice: 'custom' },
      customImage: CUSTOM_IMAGE,
      crop: {
        large: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        noteMode: 'auto',
        note: null,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '预览便签形态' }));
    const art = document.querySelector<HTMLElement>('.appearance-preview .app__backdrop__art')!;
    expect(art).not.toHaveClass('app__backdrop__art--cropped');
    expect(CROP_TARGET_ASPECT.note).toBeCloseTo(340 / 430, 6);
  });
});
