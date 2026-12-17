/** BackgroundBackdrop：默认材质不渲染；预设与自定义图片的图层、自定义变量与安全校验。 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKGROUND_CROP,
  cropRectForMode,
  type BackgroundCrop,
} from '../lib/background';
import { BackgroundBackdrop, type BackgroundBackdropProps } from './BackgroundBackdrop';

const IMAGE = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  name: 'night.png',
};

function props(overrides: Partial<BackgroundBackdropProps> = {}): BackgroundBackdropProps {
  return {
    choice: 'mist',
    image: null,
    blur: 0,
    transparency: 0,
    dim: 55,
    brightness: 100,
    saturation: 100,
    crop: DEFAULT_BACKGROUND_CROP,
    mode: 'large',
    ...overrides,
  };
}

function overlay(container: HTMLElement): HTMLElement | null {
  return container.querySelector('.app__backdrop');
}

describe('BackgroundBackdrop', () => {
  it('默认材质不渲染背景层，保留原生亚克力', () => {
    const { container } = render(<BackgroundBackdrop {...props({ choice: 'default' })} />);
    expect(overlay(container)).toBeNull();
  });

  it('default ↔ 预设来回切换时 Hook 顺序保持稳定', () => {
    const { container, rerender } = render(
      <BackgroundBackdrop {...props({ choice: 'default' })} />,
    );
    expect(overlay(container)).toBeNull();

    rerender(<BackgroundBackdrop {...props({ choice: 'aurora' })} />);
    expect(overlay(container)).not.toBeNull();

    rerender(<BackgroundBackdrop {...props({ choice: 'default' })} />);
    expect(overlay(container)).toBeNull();
  });

  it('预设背景使用主题 class、遮罩与自定义视觉变量，并带 scrim', () => {
    const { container } = render(
      <BackgroundBackdrop
        {...props({
          choice: 'aurora',
          image: IMAGE,
          blur: 8,
          transparency: 25,
          dim: 64,
          brightness: 110,
          saturation: 80,
        })}
      />,
    );
    const backdrop = overlay(container);
    expect(backdrop).not.toBeNull();
    expect(backdrop).toHaveAttribute('data-background', 'aurora');
    expect(backdrop).toHaveStyle({
      '--bg-dim': '0.64',
      '--bg-blur': '8px',
      '--bg-opacity': '0.75',
      '--bg-brightness': '1.1',
      '--bg-saturation': '0.8',
    });

    const art = backdrop?.querySelector('.app__backdrop__art');
    expect(art).toHaveClass('bg-art--aurora');
    expect(art?.getAttribute('style')).toBeNull();
    expect(backdrop?.querySelector('.app__backdrop__scrim')).not.toBeNull();
  });

  it('遮罩、模糊、亮度与饱和度越界时使用归一化后的安全值', () => {
    const { container } = render(
      <BackgroundBackdrop
        {...props({
          choice: 'mist',
          blur: 999,
          transparency: 30,
          dim: -20,
          brightness: 999,
          saturation: -30,
        })}
      />,
    );
    const backdrop = overlay(container);
    expect(backdrop).toHaveStyle({
      '--bg-dim': '0.35',
      '--bg-blur': '24px',
      '--bg-opacity': '0.7',
      '--bg-brightness': '1.5',
      '--bg-saturation': '0',
    });
  });

  it('透明度 100% 时淡出为默认材质，不渲染背景层', () => {
    const { container } = render(
      <BackgroundBackdrop {...props({ choice: 'aurora', transparency: 100 })} />,
    );
    expect(overlay(container)).toBeNull();
  });

  it('自定义图片使用经过校验的 data URL，不叠加预设 class', () => {
    const { container } = render(
      <BackgroundBackdrop {...props({ choice: 'custom', image: IMAGE, blur: 4 })} />,
    );
    const art = overlay(container)?.querySelector('.app__backdrop__art');
    expect(art).not.toBeNull();
    expect(art).not.toHaveClass('bg-art--custom');
    expect(art?.getAttribute('style')).toContain(
      'background-image: url("data:image/png;base64,iVBORw0KGgo=")',
    );
  });

  it('custom 缺少图片或 data URL 非法时不渲染背景层', () => {
    const missing = render(<BackgroundBackdrop {...props({ choice: 'custom', image: null })} />);
    expect(overlay(missing.container)).toBeNull();
    missing.unmount();

    const invalid = render(
      <BackgroundBackdrop
        {...props({
          choice: 'custom',
          image: { dataUrl: 'url(javascript:alert(1))', name: 'bad.png' },
        })}
      />,
    );
    expect(overlay(invalid.container)).toBeNull();
  });

  it('没有裁剪偏好时仍走原来的单图层 CSS cover（自动缩小画面保持原样）', () => {
    const { container } = render(
      <BackgroundBackdrop {...props({ choice: 'custom', image: IMAGE, mode: 'note' })} />,
    );
    const backdrop = overlay(container)!;
    expect(backdrop).not.toHaveAttribute('data-crop');
    expect(backdrop.querySelectorAll('.app__backdrop__art')).toHaveLength(1);
    expect(backdrop.querySelector('.app__backdrop__art')).not.toHaveClass(
      'app__backdrop__art--cropped',
    );
  });

  it('大窗裁剪：两层结构、大窗图层带选区变量，便签自动取景由大窗选区居中 cover 派生', () => {
    const sized = { ...IMAGE, width: 1600, height: 900 };
    const crop: BackgroundCrop = {
      large: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 },
      noteMode: 'auto',
      note: null,
    };
    const { container } = render(
      <BackgroundBackdrop
        {...props({ choice: 'custom', image: sized, crop, mode: 'large', blur: 6 })}
      />,
    );
    const backdrop = overlay(container)!;
    expect(backdrop).toHaveAttribute('data-crop', 'split');
    expect(backdrop).toHaveAttribute('data-mode', 'large');
    expect(backdrop).toHaveAttribute('data-background', 'custom');

    const layers = backdrop.querySelectorAll<HTMLElement>('.app__backdrop__art');
    expect(layers).toHaveLength(2);
    const largeLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="large"]')!;
    const noteLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="note"]')!;
    expect(largeLayer).toHaveClass('app__backdrop__art--cropped');
    expect(largeLayer).toHaveClass('app__backdrop__art--aspect-fit');
    expect(Number(largeLayer.style.getPropertyValue('--bg-image-aspect'))).toBeCloseTo(1600 / 900, 5);
    expect(largeLayer.style.getPropertyValue('--bg-crop-x')).toBe('0.1');
    expect(largeLayer.style.getPropertyValue('--bg-crop-y')).toBe('0.2');
    expect(largeLayer.style.getPropertyValue('--bg-crop-w')).toBe('0.5');
    expect(largeLayer.style.getPropertyValue('--bg-crop-h')).toBe('0.5');
    expect(largeLayer.style.backgroundImage).toContain('data:image/png;base64,');

    const expectedNote = cropRectForMode(crop, 'note', 1600, 900)!;
    expect(noteLayer).toHaveClass('app__backdrop__art--cropped');
    expect(Number(noteLayer.style.getPropertyValue('--bg-crop-x'))).toBeCloseTo(
      expectedNote.x,
      5,
    );
    expect(Number(noteLayer.style.getPropertyValue('--bg-crop-w'))).toBeCloseTo(
      expectedNote.width,
      5,
    );
  });

  it('便签自定义选区：大窗图层不裁剪，便签图层使用自己的选区并随 mode 切换 data-mode', () => {
    const crop: BackgroundCrop = {
      large: null,
      noteMode: 'custom',
      note: { x: 0.3, y: 0.1, width: 0.3, height: 0.4 },
    };
    const sized = { ...IMAGE, width: 1600, height: 900 };
    const { container, rerender } = render(
      <BackgroundBackdrop {...props({ choice: 'custom', image: sized, crop, mode: 'note' })} />,
    );
    const backdrop = overlay(container)!;
    expect(backdrop).toHaveAttribute('data-mode', 'note');
    const largeLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="large"]')!;
    const noteLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="note"]')!;
    expect(largeLayer).not.toHaveClass('app__backdrop__art--cropped');
    expect(largeLayer.style.getPropertyValue('--bg-crop-x')).toBe('');
    expect(noteLayer).toHaveClass('app__backdrop__art--cropped');
    expect(noteLayer.style.getPropertyValue('--bg-crop-x')).toBe('0.3');
    expect(noteLayer.style.getPropertyValue('--bg-crop-w')).toBe('0.3');
    expect(noteLayer.style.getPropertyValue('--bg-crop-h')).toBe('0.4');

    rerender(
      <BackgroundBackdrop {...props({ choice: 'custom', image: sized, crop, mode: 'large' })} />,
    );
    expect(overlay(container)).toHaveAttribute('data-mode', 'large');
    // 两层始终存在，由 CSS 交叉淡入（过渡）切换；切回大窗时图层顺序 / 数据不变。
    expect(overlay(container)!.querySelectorAll('.app__backdrop__art')).toHaveLength(2);
  });

  it('有大窗裁剪但缺少图片像素尺寸时：便签 auto 回退整图 cover（便签图层无裁剪变量）', () => {
    const crop: BackgroundCrop = {
      large: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
      noteMode: 'auto',
      note: null,
    };
    const { container } = render(
      <BackgroundBackdrop {...props({ choice: 'custom', image: IMAGE, crop, mode: 'note' })} />,
    );
    const backdrop = overlay(container)!;
    expect(backdrop).toHaveAttribute('data-crop', 'split');
    // 即使 mode=note，两层也都渲染出来供过渡使用。
    const largeLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="large"]')!;
    const noteLayer = backdrop.querySelector<HTMLElement>('[data-crop-layer="note"]')!;
    expect(largeLayer).toHaveClass('app__backdrop__art--cropped');
    expect(largeLayer).not.toHaveClass('app__backdrop__art--aspect-fit');
    expect(largeLayer.style.getPropertyValue('--bg-image-aspect')).toBe('');
    expect(noteLayer).not.toHaveClass('app__backdrop__art--cropped');
    expect(noteLayer.style.getPropertyValue('--bg-crop-w')).toBe('');
  });

  it('非法 / 退化的裁剪数据被归一后回退自动模式，不产生裁剪图层', () => {
    const { container } = render(
      <BackgroundBackdrop
        {...props({
          choice: 'custom',
          image: { ...IMAGE, width: 1600, height: 900 },
          crop: {
            large: { x: 0, y: 0, width: 0.01, height: 0.02 },
            noteMode: 'custom',
            note: { x: 0, y: 0, width: 0, height: 0 },
          },
          mode: 'note',
        })}
      />,
    );
    const backdrop = overlay(container)!;
    expect(backdrop).not.toHaveAttribute('data-crop');
    expect(backdrop.querySelectorAll('.app__backdrop__art')).toHaveLength(1);
  });
});
