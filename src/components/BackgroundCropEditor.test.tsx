/**
 * BackgroundCropEditor：默认大窗自动选区、目标切换、便签 auto/custom、
 * 键盘移动 / 缩放、指针拖动 / 缩放 / 框选、重置、应用与取消、图片 onLoad / onError。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CROP_TARGET_ASPECT,
  DEFAULT_BACKGROUND_CROP,
  cropRectForCover,
  cropRectForMode,
  cropRectFromDrag,
  moveCropRect,
  resizeCropRect,
  type BackgroundCrop,
  type CropRect,
  type StoredBackgroundImage,
} from '../lib/background';
import { BackgroundCropEditor } from './BackgroundCropEditor';

const IMAGE: StoredBackgroundImage = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  name: '山间晨雾.png',
  width: 1600,
  height: 900,
};

const LARGE_AUTO = cropRectForCover(1600, 900, CROP_TARGET_ASPECT.large)!;
const NOTE_AUTO = cropRectForCover(1600, 900, CROP_TARGET_ASPECT.note)!;

function setup(
  options: {
    image?: StoredBackgroundImage;
    crop?: BackgroundCrop;
    busy?: boolean;
    applyResult?: boolean;
  } = {},
) {
  const onApply = vi.fn(
    async (_crop: BackgroundCrop, _size: { width: number; height: number }) =>
      options.applyResult ?? true,
  );
  const onCancel = vi.fn();
  const view = render(
    <BackgroundCropEditor
      image={options.image ?? IMAGE}
      crop={options.crop ?? DEFAULT_BACKGROUND_CROP}
      busy={options.busy ?? false}
      onApply={onApply}
      onCancel={onCancel}
    />,
  );
  const frame = (): HTMLElement | null => view.container.querySelector<HTMLElement>('.bg-crop-frame');
  const stage = (): HTMLElement =>
    view.container.querySelector<HTMLElement>('.bg-crop-stage') as HTMLElement;
  const handles = (): NodeListOf<HTMLElement> =>
    view.container.querySelectorAll<HTMLElement>('[data-crop-handle]');
  return { ...view, onApply, onCancel, frame, stage, handles };
}

function mockStageBounds(stage: HTMLElement, left = 100, top = 100, width = 400, height = 400): void {
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect);
}

function framePercent(frame: HTMLElement, property: 'left' | 'top' | 'width' | 'height'): number {
  return Number.parseFloat(frame.style[property]);
}

function expectFrameMatches(frame: HTMLElement, rect: CropRect): void {
  expect(framePercent(frame, 'left')).toBeCloseTo(rect.x * 100, 2);
  expect(framePercent(frame, 'top')).toBeCloseTo(rect.y * 100, 2);
  expect(framePercent(frame, 'width')).toBeCloseTo(rect.width * 100, 2);
  expect(framePercent(frame, 'height')).toBeCloseTo(rect.height * 100, 2);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BackgroundCropEditor · 初始状态与目标切换', () => {
  it('默认显示大窗自动选区：可编辑、8 个手柄、比例与宽高比一致', () => {
    const { frame, handles, container } = setup();
    const node = frame()!;
    expect(screen.getByRole('heading', { name: '裁剪背景' })).toBeInTheDocument();
    expect(node).toHaveAttribute('aria-label', '大窗裁剪选区');
    expect(node).toHaveAttribute('tabindex', '0');
    expect(node).toHaveAttribute('data-crop-frame', 'large');
    expect(handles()).toHaveLength(8);
    expect(Array.from(handles()).map((handle) => handle.getAttribute('data-crop-handle'))).toEqual([
      'nw',
      'n',
      'ne',
      'e',
      'se',
      's',
      'sw',
      'w',
    ]);
    expectFrameMatches(node, LARGE_AUTO);
    expect(container.querySelector('.bg-crop__readout')?.textContent).toContain('大窗选区');
    expect(screen.getByRole('button', { name: /大窗/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /便签/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('切到便签：默认自动缩放（只读虚线框），选自定义选区后出现可拖拽手柄', () => {
    const { frame, handles } = setup();
    fireEvent.click(screen.getByRole('button', { name: /便签/ }));

    const auto = screen.getByRole('radio', { name: '自动缩放（原行为）' }) as HTMLInputElement;
    const custom = screen.getByRole('radio', { name: '自定义选区' }) as HTMLInputElement;
    expect(auto.checked).toBe(true);
    expect(custom.checked).toBe(false);
    expect(frame()).toHaveClass('bg-crop-frame--ghost');
    expect(frame()).toHaveAttribute('data-editable', 'false');
    expect(frame()).toHaveAttribute('tabindex', '-1');
    expect(handles()).toHaveLength(0);
    expect(frame()!.getAttribute('aria-label')).toContain('便签自动取景');
    expectFrameMatches(frame()!, NOTE_AUTO);

    fireEvent.click(custom);
    expect(custom.checked).toBe(true);
    expect(frame()).not.toHaveClass('bg-crop-frame--ghost');
    expect(frame()).toHaveAttribute('data-editable', 'true');
    expect(frame()).toHaveAttribute('aria-label', '便签裁剪选区');
    expect(handles()).toHaveLength(8);
    expectFrameMatches(frame()!, NOTE_AUTO);

    // 切回自动：选区变只读，但手柄消失；再切回自定义保留上次选区。
    fireEvent.click(screen.getByRole('radio', { name: '自动缩放（原行为）' }));
    expect(handles()).toHaveLength(0);
    fireEvent.click(screen.getByRole('radio', { name: '自定义选区' }));
    expect(handles()).toHaveLength(8);
  });

  it('已有大窗裁剪时，便签自定义选区的初始值来自「大窗选区内的自动 cover」', () => {
    const large: CropRect = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };
    const { frame } = setup({
      crop: { large, noteMode: 'auto', note: null },
    });
    fireEvent.click(screen.getByRole('button', { name: /便签/ }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义选区' }));
    expectFrameMatches(
      frame()!,
      cropRectForMode({ large, noteMode: 'auto', note: null }, 'note', 1600, 900)!,
    );
  });

  it('已有自定义便签选区时直接生效并可编辑', () => {
    const note: CropRect = { x: 0.3, y: 0.2, width: 0.2, height: 0.25 };
    const { frame, handles } = setup({
      crop: { large: null, noteMode: 'custom', note },
    });
    fireEvent.click(screen.getByRole('button', { name: /便签/ }));
    expect((screen.getByRole('radio', { name: '自定义选区' }) as HTMLInputElement).checked).toBe(true);
    expect(handles()).toHaveLength(8);
    expectFrameMatches(frame()!, note);
  });
});

describe('BackgroundCropEditor · 键盘与指针操作', () => {
  it('方向键移动选区 1%，Shift + 方向键保持比例缩放', () => {
    const { frame } = setup();
    const node = frame()!;
    node.focus();
    fireEvent.keyDown(node, { key: 'ArrowRight' });
    const movedOnce = moveCropRect(LARGE_AUTO, 0.01, 0);
    expectFrameMatches(frame()!, movedOnce);
    fireEvent.keyDown(frame()!, { key: 'ArrowDown' });
    const movedTwice = moveCropRect(movedOnce, 0, 0.01);
    expectFrameMatches(frame()!, movedTwice);

    const beforeWidth = framePercent(frame()!, 'width');
    fireEvent.keyDown(frame()!, { key: 'ArrowLeft', shiftKey: true });
    const shrunk = resizeCropRect(
      movedTwice,
      'se',
      -0.02,
      -0.02,
      1600,
      900,
      CROP_TARGET_ASPECT.large,
    );
    expectFrameMatches(frame()!, shrunk);
    expect(framePercent(frame()!, 'width')).toBeLessThan(beforeWidth);

    fireEvent.keyDown(frame()!, { key: 'ArrowDown', shiftKey: true });
    const regrown = resizeCropRect(
      shrunk,
      'se',
      0.02,
      0.02,
      1600,
      900,
      CROP_TARGET_ASPECT.large,
    );
    expectFrameMatches(frame()!, regrown);
    expect(framePercent(frame()!, 'width')).toBeCloseTo(beforeWidth, 2);

    // 与操作无关的键不改变选区。
    const before = frame()!.style.cssText;
    fireEvent.keyDown(frame()!, { key: 'a' });
    expect(frame()!.style.cssText).toBe(before);
  });

  it('拖动选区内部平移（在图片边界内夹住），拖动角点缩放', () => {
    const { frame, stage } = setup();
    mockStageBounds(stage());
    fireEvent.pointerDown(frame()!, { button: 0, clientX: 250, clientY: 250, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 290, clientY: 270, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 290, clientY: 270, pointerId: 1 });
    const moved = moveCropRect(LARGE_AUTO, 0.1, 0.05);
    expectFrameMatches(frame()!, moved);

    const before = framePercent(frame()!, 'width');
    const handle = frame()!.querySelector<HTMLElement>('[data-crop-handle="se"]')!;
    fireEvent.pointerDown(handle, { button: 0, clientX: 300, clientY: 300, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 270, clientY: 270, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 270, clientY: 270, pointerId: 2 });
    expect(framePercent(frame()!, 'width')).toBeLessThan(before);
    expectFrameMatches(
      frame()!,
      resizeCropRect(moved, 'se', -0.075, -0.075, 1600, 900, CROP_TARGET_ASPECT.large),
    );
  });

  it('在图片空白处拖拽可直接框选新区域（落在拖拽框内、符合窗口比例）', () => {
    const { frame, stage } = setup();
    mockStageBounds(stage());
    fireEvent.pointerDown(stage(), { button: 0, clientX: 180, clientY: 180, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 380, clientY: 380, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 380, clientY: 380, pointerId: 1 });
    const expected = cropRectFromDrag(
      { x: 0.2, y: 0.2 },
      { x: 0.7, y: 0.7 },
      1600,
      900,
      CROP_TARGET_ASPECT.large,
    )!;
    expectFrameMatches(frame()!, expected);
  });

  it('窗口失焦会取消本次拖动，之后的指针移动不再改变选区', () => {
    const { frame, stage } = setup();
    mockStageBounds(stage());
    fireEvent.pointerDown(frame()!, { button: 0, clientX: 250, clientY: 250, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 270, clientY: 250, pointerId: 1 });
    const moved = frame()!.style.cssText;
    fireEvent.blur(window);
    expect(frame()!.style.cssText).toBe(moved);
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400, pointerId: 1 });
    expect(frame()!.style.cssText).toBe(moved);
  });

  it('非主键指针按下、只读便签自动选区、以及极小拖拽不会改变选区', () => {
    const { frame, stage } = setup({ crop: { large: null, noteMode: 'custom', note: null } });
    mockStageBounds(stage());
    const before = frame()!.style.cssText;
    fireEvent.pointerDown(stage(), { button: 2, clientX: 150, clientY: 150, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 250, pointerId: 1 });
    expect(frame()!.style.cssText).toBe(before);
  });
});

describe('BackgroundCropEditor · 应用、取消与重置', () => {
  it('默认点应用：回传归一化草稿与图片像素尺寸', async () => {
    const { onApply } = setup();
    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith(DEFAULT_BACKGROUND_CROP, { width: 1600, height: 900 });
  });

  it('选择自定义便签选区并移动后应用：回传 large:null / noteMode:custom / note', async () => {
    const { onApply, frame } = setup();
    fireEvent.click(screen.getByRole('button', { name: /便签/ }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义选区' }));
    frame()!.focus();
    fireEvent.keyDown(frame()!, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    const [crop, size] = onApply.mock.calls[0];
    expect(crop.noteMode).toBe('custom');
    expect(crop.large).toBeNull();
    expect(size).toEqual({ width: 1600, height: 900 });
    expect(crop.note).not.toBeNull();
    expect(crop.note!.x).toBeCloseTo(moveCropRect(NOTE_AUTO, 0.01, 0).x, 4);
    expect(crop.note!.width).toBeCloseTo(NOTE_AUTO.width, 4);
  });

  it('「恢复自动取景」按目标重置：大窗 → large null；便签 → auto 且清空 note', async () => {
    const large: CropRect = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };
    const note: CropRect = { x: 0.3, y: 0.2, width: 0.2, height: 0.25 };
    const { onApply, frame } = setup({ crop: { large, noteMode: 'custom', note } });
    fireEvent.click(screen.getByRole('button', { name: '恢复自动取景' }));
    expectFrameMatches(frame()!, LARGE_AUTO);

    fireEvent.click(screen.getByRole('button', { name: /便签/ }));
    fireEvent.click(screen.getByRole('button', { name: '恢复自动取景' }));
    expect((screen.getByRole('radio', { name: '自动缩放（原行为）' }) as HTMLInputElement).checked).toBe(true);
    expect(frame()!).toHaveClass('bg-crop-frame--ghost');
    expect(framePercent(frame()!, 'width')).toBeCloseTo(NOTE_AUTO.width * 100, 2);

    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    const [crop] = onApply.mock.calls[0];
    expect(crop).toEqual({ large: null, noteMode: 'auto', note: null });
  });

  it('取消 / 取消裁剪都只回传 onCancel，不调用 onApply', () => {
    const { onCancel, onApply } = setup();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '取消裁剪' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onApply).not.toHaveBeenCalled();
  });

  it('busy 时禁用应用按钮并显示保存中文案', () => {
    setup({ busy: true });
    const apply = screen.getByRole('button', { name: '正在保存…' });
    expect(apply).toBeDisabled();
  });
});

describe('BackgroundCropEditor · 图片尺寸加载与错误', () => {
  it('图片记录没有像素尺寸时先等待 onLoad，量到 naturalWidth / naturalHeight 后才出现选区和可用按钮', () => {
    const imageless = { dataUrl: IMAGE.dataUrl, name: IMAGE.name };
    const { container, frame } = setup({ image: imageless });
    expect(frame()).toBeNull();
    expect(screen.getByText('正在读取图片尺寸…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '应用裁剪' })).toBeDisabled();

    const img = container.querySelector<HTMLImageElement>('.bg-crop-stage__image')!;
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 900 });
    fireEvent.load(img);
    expect(frame()).not.toBeNull();
    expectFrameMatches(frame()!, LARGE_AUTO);
    expect(screen.getByRole('button', { name: '应用裁剪' })).toBeEnabled();
  });

  it('图片解码失败时展示中文错误并禁用应用', () => {
    const { container, frame } = setup();
    fireEvent.error(container.querySelector('.bg-crop-stage__image')!);
    expect(screen.getByRole('alert')).toHaveTextContent('图片解码失败，暂时无法裁剪');
    expect(screen.getByRole('button', { name: '应用裁剪' })).toBeDisabled();
    expect(frame()).not.toBeNull();
  });

  it('尺寸就绪前选择便签自定义选区：onLoad 后补上可编辑的默认便签选区，应用为 custom', async () => {
    const imageless = { dataUrl: IMAGE.dataUrl, name: IMAGE.name };
    const { container, frame, onApply } = setup({ image: imageless });
    fireEvent.click(screen.getByRole('button', { name: /便签/ }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义选区' }));
    expect(frame()).toBeNull();

    const img = container.querySelector<HTMLImageElement>('.bg-crop-stage__image')!;
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 900 });
    fireEvent.load(img);

    expect(frame()).toHaveAttribute('aria-label', '便签裁剪选区');
    expect(frame()).toHaveAttribute('tabindex', '0');
    expectFrameMatches(frame()!, NOTE_AUTO);

    fireEvent.click(screen.getByRole('button', { name: '应用裁剪' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    const [crop] = onApply.mock.calls[0];
    expect(crop.noteMode).toBe('custom');
    expect(crop.note).toEqual(NOTE_AUTO);
  });
});
