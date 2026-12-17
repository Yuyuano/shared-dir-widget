/** BackgroundBackdrop：默认材质不渲染；预设与自定义图片的图层、自定义变量与安全校验。 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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
});
