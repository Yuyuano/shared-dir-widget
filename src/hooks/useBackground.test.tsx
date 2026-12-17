/**
 * useBackground：启动恢复、即时持久化、图片上传 / 移除、失败回退与状态归一化。
 * 存储与文件读取均被 mock，不依赖真实 IndexedDB、FileReader 或浏览器文件选择器。
 */
import { act } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BACKGROUND_CROP,
  DEFAULT_BACKGROUND_SETTINGS,
  type BackgroundCrop,
  type BackgroundSettings,
  type StoredBackgroundImage,
} from '../lib/background';
import { useBackground } from './useBackground';

const mocks = vi.hoisted(() => ({
  loadBackgroundSettings: vi.fn(),
  saveBackgroundSettings: vi.fn(),
  loadBackgroundCrop: vi.fn(),
  saveBackgroundCrop: vi.fn(),
  loadBackgroundImage: vi.fn(),
  saveBackgroundImage: vi.fn(),
  deleteBackgroundImage: vi.fn(),
  readBackgroundImageFile: vi.fn(),
}));

vi.mock('../lib/background', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/background')>();
  return { ...actual, ...mocks };
});

const IMAGE: StoredBackgroundImage = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  name: '山间晨雾.png',
};

const CUSTOM_SETTINGS: BackgroundSettings = {
  ...DEFAULT_BACKGROUND_SETTINGS,
  choice: 'custom',
};

const CUSTOM_CROP: BackgroundCrop = {
  large: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
  noteMode: 'custom',
  note: { x: 0.2, y: 0.1, width: 0.3, height: 0.4 },
};

function Harness() {
  const background = useBackground();
  return (
    <div>
      <span data-testid="choice">{background.settings.choice}</span>
      <span data-testid="blur">{background.settings.blur}</span>
      <span data-testid="transparency">{background.settings.transparency}</span>
      <span data-testid="dim">{background.settings.dim}</span>
      <span data-testid="brightness">{background.settings.brightness}</span>
      <span data-testid="saturation">{background.settings.saturation}</span>
      <span data-testid="image">{background.customImage?.name ?? 'none'}</span>
      <span data-testid="image-size">
        {background.customImage?.width !== undefined && background.customImage?.height !== undefined
          ? `${background.customImage.width}x${background.customImage.height}`
          : 'none'}
      </span>
      <span data-testid="crop">{JSON.stringify(background.crop)}</span>
      <span data-testid="busy">{String(background.busy)}</span>
      <span data-testid="error">{background.error ?? ''}</span>
      <button type="button" onClick={() => background.setChoice('aurora')}>
        choose-aurora
      </button>
      <button type="button" onClick={() => background.setChoice('custom')}>
        choose-custom
      </button>
      <button type="button" onClick={() => background.setBlur(-3)}>
        blur-negative
      </button>
      <button type="button" onClick={() => background.setTransparency(150)}>
        transparency-over
      </button>
      <button type="button" onClick={() => background.setDim(95)}>
        dim-high
      </button>
      <button type="button" onClick={() => background.setDim(70)}>
        dim-70
      </button>
      <button type="button" onClick={() => background.setBrightness(140)}>
        brightness-up
      </button>
      <button type="button" onClick={() => background.setSaturation(250)}>
        saturation-over
      </button>
      <button
        type="button"
        onClick={() => {
          void background.applyImageFile(new File(['fixture'], 'photo.png', { type: 'image/png' }));
        }}
      >
        upload
      </button>
      <button
        type="button"
        onClick={() => {
          void background.removeImage();
        }}
      >
        remove
      </button>
      <button type="button" onClick={background.reset}>
        reset
      </button>
      <button
        type="button"
        onClick={() => {
          void background.applyCrop(CUSTOM_CROP, { width: 1600, height: 900 });
        }}
      >
        apply-crop
      </button>
      <button
        type="button"
        onClick={() => {
          void background.applyCrop(CUSTOM_CROP);
        }}
      >
        apply-crop-no-size
      </button>
    </div>
  );
}

async function settleHydration(): Promise<void> {
  await waitFor(() => expect(mocks.loadBackgroundImage).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe('false'));
}

beforeEach(() => {
  mocks.loadBackgroundSettings.mockReset().mockReturnValue({ ...DEFAULT_BACKGROUND_SETTINGS });
  mocks.saveBackgroundSettings.mockReset().mockReturnValue(true);
  mocks.loadBackgroundCrop.mockReset().mockReturnValue({ ...DEFAULT_BACKGROUND_CROP });
  mocks.saveBackgroundCrop.mockReset().mockReturnValue(true);
  mocks.loadBackgroundImage.mockReset().mockResolvedValue(null);
  mocks.saveBackgroundImage.mockReset().mockResolvedValue(undefined);
  mocks.deleteBackgroundImage.mockReset().mockResolvedValue(undefined);
  mocks.readBackgroundImageFile.mockReset().mockResolvedValue(IMAGE);
});

describe('useBackground', () => {
  it('首次进入使用默认背景，不写存储', async () => {
    render(<Harness />);
    await waitFor(() => expect(mocks.loadBackgroundImage).toHaveBeenCalledTimes(1));

    expect(screen.getByTestId('choice').textContent).toBe('default');
    expect(screen.getByTestId('blur').textContent).toBe('0');
    expect(screen.getByTestId('transparency').textContent).toBe('0');
    expect(screen.getByTestId('dim').textContent).toBe('55');
    expect(screen.getByTestId('brightness').textContent).toBe('100');
    expect(screen.getByTestId('saturation').textContent).toBe('100');
    expect(screen.getByTestId('image').textContent).toBe('none');
    expect(mocks.saveBackgroundSettings).not.toHaveBeenCalled();
  });

  it('恢复预设参数，并把后续修改即时写入 localStorage', async () => {
    mocks.loadBackgroundSettings.mockReturnValue({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'mist',
      blur: 8,
      transparency: 30,
      dim: 64,
      brightness: 120,
      saturation: 80,
    });
    render(<Harness />);
    await settleHydration();

    expect(screen.getByTestId('choice').textContent).toBe('mist');
    expect(screen.getByTestId('blur').textContent).toBe('8');
    expect(screen.getByTestId('transparency').textContent).toBe('30');
    expect(screen.getByTestId('dim').textContent).toBe('64');
    expect(screen.getByTestId('brightness').textContent).toBe('120');
    expect(screen.getByTestId('saturation').textContent).toBe('80');

    fireEvent.click(screen.getByText('choose-aurora'));
    expect(screen.getByTestId('choice').textContent).toBe('aurora');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'aurora',
      blur: 8,
      transparency: 30,
      dim: 64,
      brightness: 120,
      saturation: 80,
    });
  });

  it('滑杆值越界时按契约归一化（模糊 0–24，透明度 0–100，遮罩 35–85，亮度 50–150，饱和度 0–200）', async () => {
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('dim-high'));
    expect(screen.getByTestId('dim').textContent).toBe('85');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      dim: 85,
    });

    fireEvent.click(screen.getByText('blur-negative'));
    expect(screen.getByTestId('blur').textContent).toBe('0');

    fireEvent.click(screen.getByText('transparency-over'));
    expect(screen.getByTestId('transparency').textContent).toBe('100');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      dim: 85,
      transparency: 100,
    });

    fireEvent.click(screen.getByText('brightness-up'));
    expect(screen.getByTestId('brightness').textContent).toBe('140');
    fireEvent.click(screen.getByText('saturation-over'));
    expect(screen.getByTestId('saturation').textContent).toBe('200');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      dim: 85,
      transparency: 100,
      brightness: 140,
      saturation: 200,
    });
  });

  it('启动时恢复自定义图片；custom 记录缺少图片时回退默认材质', async () => {
    mocks.loadBackgroundSettings.mockReturnValue({ ...CUSTOM_SETTINGS, dim: 62 });
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    const first = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));
    expect(screen.getByTestId('choice').textContent).toBe('custom');
    expect(screen.getByTestId('dim').textContent).toBe('62');
    first.unmount();

    mocks.loadBackgroundSettings.mockReturnValue({ ...CUSTOM_SETTINGS, dim: 62 });
    mocks.loadBackgroundImage.mockResolvedValue(null);
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('choice').textContent).toBe('default'));
    expect(screen.getByTestId('error').textContent).toBe(
      '已保存的背景图片缺失或损坏，已回退到默认材质，请重新选择图片',
    );
    expect(mocks.saveBackgroundSettings).toHaveBeenCalledWith({
      ...CUSTOM_SETTINGS,
      choice: 'default',
      dim: 62,
    });
  });

  it('读取图片存储失败时给出可读错误并回退默认材质', async () => {
    mocks.loadBackgroundSettings.mockReturnValue(CUSTOM_SETTINGS);
    mocks.loadBackgroundImage.mockRejectedValue(new Error('无法打开本地图片存储'));
    render(<Harness />);

    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe(
        '读取本机背景图片失败，已回退到默认材质：无法打开本地图片存储',
      ),
    );
    expect(screen.getByTestId('choice').textContent).toBe('default');
  });

  it('预设生效时恢复图片失败：保留原预设并提示自定义图片暂不可用', async () => {
    mocks.loadBackgroundSettings.mockReturnValue({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'mist',
    });
    mocks.loadBackgroundImage.mockRejectedValue(new Error('无法打开本地图片存储'));
    render(<Harness />);

    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe(
        '读取本机背景图片失败，自定义图片暂不可用：无法打开本地图片存储',
      ),
    );
    expect(screen.getByTestId('choice').textContent).toBe('mist');
    expect(mocks.saveBackgroundSettings).not.toHaveBeenCalled();
  });

  it('没有自定义图片时不能切到 custom', async () => {
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('choose-custom'));
    expect(screen.getByTestId('choice').textContent).toBe('default');
    expect(screen.getByTestId('error').textContent).toBe('请先选择一张背景图片');
    expect(mocks.saveBackgroundSettings).not.toHaveBeenCalled();
  });

  it('选择合法图片后保存到 IndexedDB 并切换到 custom', async () => {
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('upload'));

    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));
    expect(mocks.readBackgroundImageFile).toHaveBeenCalledTimes(1);
    expect(mocks.saveBackgroundImage).toHaveBeenCalledWith(IMAGE);
    expect(screen.getByTestId('choice').textContent).toBe('custom');
    expect(screen.getByTestId('busy').textContent).toBe('false');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'custom',
    });
  });

  it('上传处理中再次选图会被忽略，不产生并发写入', async () => {
    let resolveSlow!: (image: StoredBackgroundImage) => void;
    const slow = new Promise<StoredBackgroundImage>((resolve) => {
      resolveSlow = resolve;
    });
    mocks.readBackgroundImageFile.mockReset().mockReturnValueOnce(slow);
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('upload'));
    expect(screen.getByTestId('busy').textContent).toBe('true');
    fireEvent.click(screen.getByText('upload'));
    expect(mocks.readBackgroundImageFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSlow(IMAGE);
      await slow;
    });
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));
    expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(1);
    expect(mocks.saveBackgroundImage).toHaveBeenCalledWith(IMAGE);
    expect(screen.getByTestId('busy').textContent).toBe('false');
  });

  it('启动恢复未完成时上传失败，不会丢弃随后恢复的已存图片', async () => {
    let resolveHydration!: (image: StoredBackgroundImage | null) => void;
    const hydration = new Promise<StoredBackgroundImage | null>((resolve) => {
      resolveHydration = resolve;
    });
    mocks.loadBackgroundSettings.mockReturnValue(CUSTOM_SETTINGS);
    mocks.loadBackgroundImage.mockReset().mockReturnValue(hydration);
    mocks.readBackgroundImageFile.mockRejectedValue(new Error('图片文件为空，请重新选择'));
    render(<Harness />);
    await waitFor(() => expect(mocks.loadBackgroundImage).toHaveBeenCalled());

    fireEvent.click(screen.getByText('upload'));
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe('图片文件为空，请重新选择'),
    );
    expect(screen.getByTestId('image').textContent).toBe('none');

    await act(async () => {
      resolveHydration(IMAGE);
      await hydration;
    });
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));
    expect(screen.getByTestId('choice').textContent).toBe('custom');
    expect(screen.getByTestId('error').textContent).toBe('图片文件为空，请重新选择');
    expect(screen.getByTestId('busy').textContent).toBe('false');
  });

  it('图片校验或写入失败时保留当前背景并展示错误', async () => {
    mocks.loadBackgroundSettings.mockReturnValue({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'lake',
      blur: 5,
    });
    mocks.readBackgroundImageFile.mockRejectedValue(new Error('图片不能超过 8 MB'));
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('upload'));
    await waitFor(() => expect(screen.getByTestId('error').textContent).toBe('图片不能超过 8 MB'));
    expect(screen.getByTestId('choice').textContent).toBe('lake');
    expect(screen.getByTestId('image').textContent).toBe('none');
    expect(screen.getByTestId('busy').textContent).toBe('false');
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled();
    expect(mocks.saveBackgroundSettings).not.toHaveBeenCalled();

    mocks.readBackgroundImageFile.mockResolvedValue(IMAGE);
    mocks.saveBackgroundImage.mockRejectedValue(new Error('本地图片存储空间不足'));
    fireEvent.click(screen.getByText('upload'));
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe('本地图片存储空间不足'),
    );
    expect(screen.getByTestId('choice').textContent).toBe('lake');
    expect(screen.getByTestId('image').textContent).toBe('none');
  });

  it('移除自定义图片：custom 回退 default，预设则保持原样', async () => {
    mocks.loadBackgroundSettings.mockReturnValue(CUSTOM_SETTINGS);
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    const first = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('remove'));
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe('false'));
    expect(mocks.deleteBackgroundImage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('image').textContent).toBe('none');
    expect(screen.getByTestId('choice').textContent).toBe('default');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'default',
    });
    first.unmount();

    mocks.loadBackgroundSettings.mockReturnValue({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'dusk',
    });
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    mocks.saveBackgroundSettings.mockClear();
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('remove'));
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe('none'));
    expect(screen.getByTestId('choice').textContent).toBe('dusk');
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'dusk',
    });
  });

  it('移除图片失败时保留图片与当前选择', async () => {
    mocks.loadBackgroundSettings.mockReturnValue(CUSTOM_SETTINGS);
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    mocks.deleteBackgroundImage.mockRejectedValue(new Error('无法访问本地图片存储'));
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('remove'));
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe('无法访问本地图片存储'),
    );
    expect(screen.getByTestId('image').textContent).toBe(IMAGE.name);
    expect(screen.getByTestId('choice').textContent).toBe('custom');
    expect(screen.getByTestId('busy').textContent).toBe('false');
  });

  it('恢复默认只重置外观参数，保留已上传图片以便再次使用', async () => {
    mocks.loadBackgroundSettings.mockReturnValue({
      ...DEFAULT_BACKGROUND_SETTINGS,
      choice: 'aurora',
      blur: 12,
      transparency: 35,
      dim: 72,
      brightness: 125,
      saturation: 70,
    });
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('reset'));
    expect(screen.getByTestId('choice').textContent).toBe('default');
    expect(screen.getByTestId('blur').textContent).toBe('0');
    expect(screen.getByTestId('transparency').textContent).toBe('0');
    expect(screen.getByTestId('dim').textContent).toBe('55');
    expect(screen.getByTestId('brightness').textContent).toBe('100');
    expect(screen.getByTestId('saturation').textContent).toBe('100');
    expect(screen.getByTestId('image').textContent).toBe(IMAGE.name);
    expect(mocks.deleteBackgroundImage).not.toHaveBeenCalled();
    expect(mocks.saveBackgroundSettings).toHaveBeenLastCalledWith(DEFAULT_BACKGROUND_SETTINGS);
  });

  it('localStorage 写入失败时仍本次生效，但提示无法持久化', async () => {
    mocks.saveBackgroundSettings.mockReturnValue(false);
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('dim-70'));
    expect(screen.getByTestId('dim').textContent).toBe('70');
    expect(screen.getByTestId('error').textContent).toBe(
      '背景设置无法保存到本机，仅在本次会话生效',
    );

    mocks.saveBackgroundSettings.mockReturnValue(true);
    fireEvent.click(screen.getByText('choose-aurora'));
    expect(screen.getByTestId('error').textContent).toBe('');
  });
});

describe('useBackground · 自定义裁剪', () => {
  it('启动时恢复已保存的裁剪偏好，且不主动写裁剪存储', async () => {
    mocks.loadBackgroundCrop.mockReturnValue(CUSTOM_CROP);
    render(<Harness />);
    await settleHydration();

    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(CUSTOM_CROP);
    expect(mocks.saveBackgroundCrop).not.toHaveBeenCalled();
  });

  it('applyCrop 把量到的图片尺寸写入 IndexedDB 记录，并持久化裁剪偏好', async () => {
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('apply-crop'));
    await waitFor(() => expect(mocks.saveBackgroundCrop).toHaveBeenCalledWith(CUSTOM_CROP));
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe('false'));

    expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(1);
    expect(mocks.saveBackgroundImage).toHaveBeenCalledWith({
      ...IMAGE,
      width: 1600,
      height: 900,
    });
    expect(screen.getByTestId('image-size').textContent).toBe('1600x900');
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(CUSTOM_CROP);
  });

  it('图片尺寸已一致时 applyCrop 不再重写图片记录，只保存裁剪偏好', async () => {
    mocks.loadBackgroundImage.mockResolvedValue({ ...IMAGE, width: 1600, height: 900 });
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('apply-crop'));
    await waitFor(() => expect(mocks.saveBackgroundCrop).toHaveBeenCalledWith(CUSTOM_CROP));
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe('false'));
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled();
    expect(screen.getByTestId('image-size').textContent).toBe('1600x900');
  });

  it('没有自定义图片时 applyCrop 给出中文错误、不写存储且裁剪保持默认', async () => {
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('apply-crop'));
    await waitFor(() => expect(screen.getByTestId('error').textContent).toBe('请先选择一张背景图片'));
    expect(mocks.saveBackgroundCrop).not.toHaveBeenCalled();
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled();
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(DEFAULT_BACKGROUND_CROP);
  });

  it('保存图片尺寸失败时裁剪不生效、保留原图片并展示错误', async () => {
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    mocks.saveBackgroundImage.mockRejectedValue(new Error('本地图片存储空间不足'));
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('apply-crop'));
    await waitFor(() => expect(screen.getByTestId('error').textContent).toBe('本地图片存储空间不足'));
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(mocks.saveBackgroundCrop).not.toHaveBeenCalled();
    expect(screen.getByTestId('image-size').textContent).toBe('none');
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe('false'));
  });

  it('上传新图片会回到整图自动（旧图片的裁剪不沿用）', async () => {
    mocks.loadBackgroundCrop.mockReturnValue(CUSTOM_CROP);
    render(<Harness />);
    await settleHydration();

    fireEvent.click(screen.getByText('upload'));
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));
    await waitFor(() =>
      expect(mocks.saveBackgroundCrop).toHaveBeenLastCalledWith(DEFAULT_BACKGROUND_CROP),
    );
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(DEFAULT_BACKGROUND_CROP);
  });

  it('恢复默认与移除图片都会把裁剪重置为整图自动', async () => {
    mocks.loadBackgroundCrop.mockReturnValue(CUSTOM_CROP);
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('reset'));
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(mocks.saveBackgroundCrop).toHaveBeenLastCalledWith(DEFAULT_BACKGROUND_CROP);

    fireEvent.click(screen.getByText('apply-crop-no-size'));
    await waitFor(() => expect(mocks.saveBackgroundCrop).toHaveBeenLastCalledWith(CUSTOM_CROP));
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(CUSTOM_CROP);
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('remove'));
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe('none'));
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(mocks.saveBackgroundCrop).toHaveBeenLastCalledWith(DEFAULT_BACKGROUND_CROP);
  });

  it('裁剪 localStorage 写入失败：本次会话仍生效，并提示无法持久化', async () => {
    mocks.loadBackgroundImage.mockResolvedValue(IMAGE);
    mocks.saveBackgroundCrop.mockReturnValue(false);
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('image').textContent).toBe(IMAGE.name));

    fireEvent.click(screen.getByText('apply-crop-no-size'));
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe(
        '背景裁剪设置无法保存到本机，仅在本次会话生效',
      ),
    );
    expect(JSON.parse(screen.getByTestId('crop').textContent ?? '')).toEqual(CUSTOM_CROP);
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled();
  });
});
