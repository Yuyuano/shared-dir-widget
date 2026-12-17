/**
 * 自定义图片背景裁剪：归一化 / 持久化、比例约束的几何运算与模式取景解析。
 * 纯函数测试，不依赖 DOM 图片加载或真实 IndexedDB。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_CROP_KEY,
  CROP_TARGET_ASPECT,
  DEFAULT_BACKGROUND_CROP,
  MIN_CROP_SPAN,
  coverCropRectWithin,
  cropRectForCover,
  cropRectForMode,
  cropRectFromDrag,
  loadBackgroundCrop,
  moveCropRect,
  normalizeBackgroundCrop,
  normalizeCropRect,
  parseBackgroundCrop,
  resizeCropRect,
  saveBackgroundCrop,
  serializeBackgroundCrop,
  type BackgroundCrop,
  type CropHandle,
  type CropRect,
} from './background';

const LARGE = CROP_TARGET_ASPECT.large;
const NOTE = CROP_TARGET_ASPECT.note;
const LANDSCAPE = { width: 1600, height: 900 };
const PORTRAIT = { width: 900, height: 1600 };

function almost(actual: number, expected: number, precision = 3): void {
  expect(actual).toBeCloseTo(expected, precision);
}

/** 断言矩形仍保持目标宽高比、位于图片内、尺寸合法。 */
function expectValidForAspect(
  rect: CropRect,
  imageWidth: number,
  imageHeight: number,
  targetAspect: number,
): void {
  expect(rect.x).toBeGreaterThanOrEqual(0);
  expect(rect.y).toBeGreaterThanOrEqual(0);
  expect(rect.x + rect.width).toBeLessThanOrEqual(1.00001);
  expect(rect.y + rect.height).toBeLessThanOrEqual(1.00001);
  expect(Math.max(rect.width, rect.height)).toBeGreaterThanOrEqual(MIN_CROP_SPAN - 0.00001);
  const visualAspect = (rect.width * imageWidth) / (rect.height * imageHeight);
  almost(visualAspect, targetAspect, 2);
}

afterEach(() => {
  localStorage.removeItem(BACKGROUND_CROP_KEY);
  vi.restoreAllMocks();
});

describe('裁剪常量与默认值', () => {
  it('窗口宽高比与 Rust 尺寸一致，默认保持旧行为（整图自动 + 便签自动）', () => {
    almost(LARGE, 760 / 560, 6);
    almost(NOTE, 340 / 430, 6);
    expect(DEFAULT_BACKGROUND_CROP).toEqual({ large: null, noteMode: 'auto', note: null });
    expect(BACKGROUND_CROP_KEY).toBe('shareddir.widget.background.crop');
  });
});

describe('normalizeCropRect / normalizeBackgroundCrop', () => {
  it('合法选区保留，并归一化到 5 位小数', () => {
    expect(normalizeCropRect({ x: 0.1234567, y: 0.2, width: 0.5, height: 0.6 })).toEqual({
      x: 0.12346,
      y: 0.2,
      width: 0.5,
      height: 0.6,
    });
  });

  it('越界坐标 / 尺寸夹回图片内，而不是整条丢弃', () => {
    expect(normalizeCropRect({ x: -0.2, y: -1, width: 0.5, height: 0.4 })).toEqual({
      x: 0,
      y: 0,
      width: 0.5,
      height: 0.4,
    });
    expect(normalizeCropRect({ x: 0.5, y: 0.5, width: 0.8, height: 0.8 })).toEqual({
      x: 0.5,
      y: 0.5,
      width: 0.5,
      height: 0.5,
    });
    expect(normalizeCropRect({ x: 2, y: 0, width: 0.5, height: 0.5 })).toBeNull();
  });

  it.each([
    null,
    undefined,
    42,
    'rect',
    [],
    {},
    { x: 0, y: 0, width: 0, height: 0.5 },
    { x: 0, y: 0, width: 0.5, height: -1 },
    { x: 0, y: 0, width: 0.0499, height: 0.0499 },
    { x: 0, y: 0, width: 0.01, height: 0.02 },
    { x: NaN, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: Infinity, width: 0.5, height: 0.5 },
    { x: '0', y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0, width: 0.5 },
  ])('非法选区 %j 归一化为 null', (value) => {
    expect(normalizeCropRect(value)).toBeNull();
  });

  it('缺省 / 非法裁剪偏好回退默认；custom 缺少合法 note 时回退 auto', () => {
    expect(normalizeBackgroundCrop(undefined)).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(normalizeBackgroundCrop(null)).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(normalizeBackgroundCrop('custom')).toEqual(DEFAULT_BACKGROUND_CROP);
    expect(normalizeBackgroundCrop({ noteMode: 'custom' })).toEqual({
      large: null,
      noteMode: 'auto',
      note: null,
    });
    expect(
      normalizeBackgroundCrop({ noteMode: 'custom', note: { x: 0, y: 0, width: 0.01, height: 0.01 } })
        .noteMode,
    ).toBe('auto');
  });

  it('保留合法 large / note 选区，auto 模式下仍保留已存的 note 以便恢复', () => {
    const large = { x: 0.1, y: 0.2, width: 0.5, height: 0.4 };
    const note = { x: 0.2, y: 0.1, width: 0.3, height: 0.5 };
    expect(normalizeBackgroundCrop({ large, noteMode: 'auto', note })).toEqual({
      large,
      noteMode: 'auto',
      note,
    });
    expect(normalizeBackgroundCrop({ large, noteMode: 'custom', note })).toEqual({
      large,
      noteMode: 'custom',
      note,
    });
    expect(normalizeBackgroundCrop({ large: { x: 0, y: 0, width: 0, height: 1 } }).large).toBeNull();
  });
});

describe('裁剪偏好的解析、序列化与 localStorage 持久化', () => {
  const CROP: BackgroundCrop = {
    large: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
    noteMode: 'custom',
    note: { x: 0.3, y: 0.1, width: 0.3, height: 0.5 },
  };

  it('round-trip 稳定，只输出 large / noteMode / note 三个字段', () => {
    const raw = serializeBackgroundCrop(CROP);
    expect(Object.keys(JSON.parse(raw) as Record<string, unknown>)).toEqual([
      'large',
      'noteMode',
      'note',
    ]);
    expect(parseBackgroundCrop(raw)).toEqual(CROP);
    expect(serializeBackgroundCrop(parseBackgroundCrop(raw))).toBe(raw);
  });

  it('空值 / 非法 JSON 回退默认，未知字段被丢弃', () => {
    for (const raw of [null, '', '  ', '{bad', '[]', '"custom"', '42']) {
      expect(parseBackgroundCrop(raw)).toEqual(DEFAULT_BACKGROUND_CROP);
    }
    expect(parseBackgroundCrop('{"large":null,"noteMode":"auto","note":null,"extra":1}')).toEqual(
      DEFAULT_BACKGROUND_CROP,
    );
  });

  it('save → load 经过 localStorage 往返，损坏记录回退默认', () => {
    expect(saveBackgroundCrop(CROP)).toBe(true);
    expect(localStorage.getItem(BACKGROUND_CROP_KEY)).toBe(serializeBackgroundCrop(CROP));
    expect(loadBackgroundCrop()).toEqual(CROP);

    localStorage.setItem(BACKGROUND_CROP_KEY, '{broken');
    expect(loadBackgroundCrop()).toEqual(DEFAULT_BACKGROUND_CROP);
    localStorage.setItem(BACKGROUND_CROP_KEY, '{"noteMode":"custom"}');
    expect(loadBackgroundCrop()).toEqual(DEFAULT_BACKGROUND_CROP);
  });

  it('localStorage 不可用或写入抛错时回退 / 返回 false，不向上抛出', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(saveBackgroundCrop(CROP)).toBe(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadBackgroundCrop()).toEqual(DEFAULT_BACKGROUND_CROP);
  });
});

describe('cropRectForCover：整图按目标比例居中 cover', () => {
  it('横图在大窗比例下使用全高、横向居中', () => {
    const rect = cropRectForCover(LANDSCAPE.width, LANDSCAPE.height, LARGE);
    expect(rect).not.toBeNull();
    almost(rect!.height, 1);
    almost(rect!.width, LARGE / (1600 / 900));
    almost(rect!.x, (1 - rect!.width) / 2);
    almost(rect!.y, 0);
    expectValidForAspect(rect!, LANDSCAPE.width, LANDSCAPE.height, LARGE);
  });

  it('竖图在便签比例下使用全宽、纵向居中', () => {
    const rect = cropRectForCover(PORTRAIT.width, PORTRAIT.height, NOTE);
    expect(rect).not.toBeNull();
    almost(rect!.width, 1);
    almost(rect!.height, (900 / 1600) / NOTE);
    almost(rect!.y, (1 - rect!.height) / 2);
    expectValidForAspect(rect!, PORTRAIT.width, PORTRAIT.height, NOTE);
  });

  it('同宽高比的图片得到整张图选区；非法尺寸或比例返回 null', () => {
    const square = cropRectForCover(1000, 1000, 1);
    expect(square).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(cropRectForCover(0, 100, 1)).toBeNull();
    expect(cropRectForCover(-10, 100, 1)).toBeNull();
    expect(cropRectForCover(100, 100, 0)).toBeNull();
    expect(cropRectForCover(100, 100, NaN)).toBeNull();
  });
});

describe('coverCropRectWithin：在已有选区内自动 cover', () => {
  it('选区比目标更宽时使用全高，宽度收窄并水平居中', () => {
    const rect = { x: 0.2, y: 0.1, width: 0.6, height: 0.6 };
    const result = coverCropRectWithin(rect, LANDSCAPE.width, LANDSCAPE.height, NOTE);
    expect(result).not.toBeNull();
    almost(result!.height, rect.height);
    almost(result!.width, rect.height * NOTE / (LANDSCAPE.width / LANDSCAPE.height));
    almost(result!.x, rect.x + (rect.width - result!.width) / 2);
    almost(result!.y, rect.y);
    expectValidForAspect(result!, LANDSCAPE.width, LANDSCAPE.height, NOTE);
  });

  it('选区比目标更窄时使用全宽，高度增高并垂直居中', () => {
    const rect = { x: 0.1, y: 0.2, width: 0.2, height: 0.6 };
    const result = coverCropRectWithin(rect, LANDSCAPE.width, LANDSCAPE.height, LARGE);
    expect(result).not.toBeNull();
    almost(result!.width, rect.width);
    almost(result!.height, rect.width / LARGE * (LANDSCAPE.width / LANDSCAPE.height));
    almost(result!.y, rect.y + (rect.height - result!.height) / 2);
    expectValidForAspect(result!, LANDSCAPE.width, LANDSCAPE.height, LARGE);
  });

  it('选区比例与目标一致时不变；非法参数返回 null', () => {
    const rect = cropRectForCover(LANDSCAPE.width, LANDSCAPE.height, LARGE)!;
    expect(coverCropRectWithin(rect, LANDSCAPE.width, LANDSCAPE.height, LARGE)).toEqual(rect);
    expect(coverCropRectWithin(rect, 0, 100, LARGE)).toBeNull();
    expect(coverCropRectWithin({ ...rect, width: 0 }, LANDSCAPE.width, LANDSCAPE.height, LARGE)).toBeNull();
    expect(coverCropRectWithin(rect, LANDSCAPE.width, LANDSCAPE.height, -1)).toBeNull();
  });
});

describe('moveCropRect：平移选区', () => {
  const rect: CropRect = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };

  it('在图片范围内移动，不改变尺寸', () => {
    expect(moveCropRect(rect, 0.1, -0.1)).toEqual({ x: 0.3, y: 0.1, width: 0.5, height: 0.5 });
  });

  it('碰到边缘时夹住，不能越出图片', () => {
    expect(moveCropRect(rect, 10, 10)).toEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
    expect(moveCropRect(rect, -10, -10)).toEqual({ x: 0, y: 0, width: 0.5, height: 0.5 });
  });

  it('非有限增量按 0 处理（非法调用不产生 NaN 坐标）', () => {
    expect(moveCropRect(rect, NaN, Infinity)).toEqual(rect);
  });
});

describe('resizeCropRect：保持宽高比的缩放', () => {
  const base = cropRectForCover(LANDSCAPE.width, LANDSCAPE.height, NOTE)!;

  it('八个 handle 缩放结果都保持比例、在图片内且不小于最小尺寸', () => {
    const handles: CropHandle[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
    for (const handle of handles) {
      const grown = resizeCropRect(base, handle, 0.08, 0.08, LANDSCAPE.width, LANDSCAPE.height, NOTE);
      expectValidForAspect(grown, LANDSCAPE.width, LANDSCAPE.height, NOTE);
      const shrunk = resizeCropRect(base, handle, -0.9, -0.9, LANDSCAPE.width, LANDSCAPE.height, NOTE);
      expectValidForAspect(shrunk, LANDSCAPE.width, LANDSCAPE.height, NOTE);
    }
  });

  it('east 手柄固定左边和垂直中心；west 固定右边', () => {
    const r = { x: 0.1, y: 0.2, width: 0.3, height: 0.3 };
    const east = resizeCropRect(r, 'e', 0.05, 0.5, 1000, 1000, 1);
    almost(east.x, r.x);
    almost(east.width, r.width + 0.05);
    almost(east.y + east.height / 2, r.y + r.height / 2);

    const west = resizeCropRect(r, 'w', -0.05, 0, 1000, 1000, 1);
    almost(west.x + west.width, r.x + r.width);
    almost(west.width, r.width + 0.05);
  });

  it('se 角固定左上角，nw 角固定右下角', () => {
    const r = { x: 0.1, y: 0.1, width: 0.3, height: 0.3 };
    const se = resizeCropRect(r, 'se', 0.05, 0, 1000, 1000, 1);
    almost(se.x, r.x);
    almost(se.y, r.y);
    almost(se.width, r.width + 0.05);

    const nw = resizeCropRect(r, 'nw', -0.05, 0, 1000, 1000, 1);
    almost(nw.x + nw.width, r.x + r.width);
    almost(nw.y + nw.height, r.y + r.height);
    almost(nw.width, r.width + 0.05);
  });

  it('放大被图片边界夹住，缩到极限也不会低于 MIN_CROP_SPAN', () => {
    const r = cropRectForCover(LANDSCAPE.width, LANDSCAPE.height, LARGE)!;
    const huge = resizeCropRect(r, 'se', 99, 99, LANDSCAPE.width, LANDSCAPE.height, LARGE);
    expectValidForAspect(huge, LANDSCAPE.width, LANDSCAPE.height, LARGE);
    expect(huge.x + huge.width).toBeLessThanOrEqual(1.00001);
    expect(huge.y + huge.height).toBeLessThanOrEqual(1.00001);

    const tiny = resizeCropRect(r, 'se', -99, -99, LANDSCAPE.width, LANDSCAPE.height, LARGE);
    expectValidForAspect(tiny, LANDSCAPE.width, LANDSCAPE.height, LARGE);
    const normalizedAspect = LARGE / (LANDSCAPE.width / LANDSCAPE.height);
    almost(Math.max(tiny.width, tiny.height), MIN_CROP_SPAN, 2);
    almost(tiny.width, MIN_CROP_SPAN * Math.min(1, normalizedAspect), 2);
  });

  it('非法尺寸 / 比例或未知 handle 时原样返回（不抛出）', () => {
    const r = { x: 0.1, y: 0.1, width: 0.3, height: 0.3 };
    expect(resizeCropRect(r, 'se', 0.1, 0.1, 0, 100, 1)).toEqual(r);
    expect(resizeCropRect(r, 'se', 0.1, 0.1, 100, 100, 0)).toEqual(r);
    expect(resizeCropRect(r, 'bogus' as CropHandle, 0.1, 0.1, 100, 100, 1)).toEqual(r);
    expect(resizeCropRect(r, 'se', NaN, NaN, 100, 100, 1)).toEqual(r);
  });
});

describe('极端宽高比图片（全景 / 长图）不误判合法选区', () => {
  const PANO = { width: 4000, height: 200 };
  const TALL = { width: 100, height: 2000 };

  it('4000×200 全景图的便签自动选区短边 < 5%，仍可归一化为 custom 并通过校验', () => {
    const cover = cropRectForCover(PANO.width, PANO.height, NOTE)!;
    expect(cover.width).toBeLessThan(MIN_CROP_SPAN);
    expect(cover.height).toBe(1);
    expect(normalizeCropRect(cover)).not.toBeNull();
    expect(normalizeBackgroundCrop({ large: null, noteMode: 'custom', note: cover })).toEqual({
      large: null,
      noteMode: 'custom',
      note: cover,
    });

    // 大窗自动 → 便签自动派生出的选区同样短边 < 5%，也不应被归一化回 auto。
    const large = cropRectForCover(PANO.width, PANO.height, LARGE)!;
    const derivedNote = cropRectForMode({ large, noteMode: 'auto', note: null }, 'note', PANO.width, PANO.height)!;
    expect(derivedNote.width).toBeLessThan(MIN_CROP_SPAN);
    expect(normalizeBackgroundCrop({ large, noteMode: 'custom', note: derivedNote }).noteMode).toBe(
      'custom',
    );
  });

  it('极端比例下缩放与拖拽框选仍保持目标宽高比、不越界并可用', () => {
    const panoLarge = cropRectForCover(PANO.width, PANO.height, LARGE)!;
    const panoNote = cropRectForCover(PANO.width, PANO.height, NOTE)!;
    for (const handle of ['e', 'w', 's', 'n', 'se', 'nw', 'ne', 'sw'] as CropHandle[]) {
      const resized = resizeCropRect(panoLarge, handle, -0.005, -0.005, PANO.width, PANO.height, LARGE);
      expectValidForAspect(resized, PANO.width, PANO.height, LARGE);
    }
    const dragged = cropRectFromDrag(
      { x: 0.1, y: 0.1 },
      { x: 0.2, y: 0.9 },
      PANO.width,
      PANO.height,
      NOTE,
    );
    expect(dragged).not.toBeNull();
    expect(dragged!.width).toBeLessThan(MIN_CROP_SPAN);
    expectValidForAspect(dragged!, PANO.width, PANO.height, NOTE);

    const tallLarge = cropRectForCover(TALL.width, TALL.height, LARGE)!;
    expect(tallLarge.height).toBeLessThan(MIN_CROP_SPAN);
    expect(normalizeCropRect(tallLarge)).not.toBeNull();
    const tallResized = resizeCropRect(tallLarge, 's', 0, -0.005, TALL.width, TALL.height, LARGE);
    expectValidForAspect(tallResized, TALL.width, TALL.height, LARGE);
    expect(panoNote.width).toBeLessThan(MIN_CROP_SPAN);
  });
});

describe('cropRectFromDrag：在图片上拖出新选区', () => {
  it('结果落在拖拽框内、居中并满足目标比例', () => {
    const result = cropRectFromDrag({ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }, 1600, 900, LARGE);
    expect(result).not.toBeNull();
    const normalizedAspect = LARGE / (1600 / 900);
    almost(result!.height, 0.4);
    almost(result!.width, 0.4 * normalizedAspect);
    almost(result!.x + result!.width / 2, 0.4);
    almost(result!.y + result!.height / 2, 0.4);
    expectValidForAspect(result!, 1600, 900, LARGE);
  });

  it('反向拖拽得到相同选区', () => {
    const a = cropRectFromDrag({ x: 0.6, y: 0.6 }, { x: 0.2, y: 0.2 }, 1600, 900, LARGE);
    const b = cropRectFromDrag({ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }, 1600, 900, LARGE);
    expect(a).toEqual(b);
  });

  it('很小的拖拽返回 null，不产生不可操作的选区', () => {
    expect(cropRectFromDrag({ x: 0.2, y: 0.2 }, { x: 0.21, y: 0.21 }, 1600, 900, LARGE)).toBeNull();
    expect(cropRectFromDrag({ x: 0.2, y: 0.2 }, { x: 0.2, y: 0.5 }, 1600, 900, LARGE)).toBeNull();
  });

  it('超出图片的拖拽点被夹到 [0,1]，非法尺寸返回 null', () => {
    const result = cropRectFromDrag({ x: -1, y: -1 }, { x: 2, y: 2 }, 1600, 900, NOTE);
    expect(result).not.toBeNull();
    expectValidForAspect(result!, 1600, 900, NOTE);
    expect(cropRectFromDrag({ x: 0, y: 0 }, { x: 1, y: 1 }, 0, 100, NOTE)).toBeNull();
  });
});

describe('cropRectForMode：大窗 / 便签实际取景', () => {
  const large = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };
  const note = { x: 0.3, y: 0.2, width: 0.2, height: 0.25 };

  it('大窗用 large；便签 custom 用 note', () => {
    const crop: BackgroundCrop = { large, noteMode: 'custom', note };
    expect(cropRectForMode(crop, 'large', 1600, 900)).toEqual(large);
    expect(cropRectForMode(crop, 'note', 1600, 900)).toEqual(note);
  });

  it('便签 auto 且无 large 裁剪时返回 null（继续用 CSS cover 整图 → 原来自动缩小画面）', () => {
    const crop: BackgroundCrop = { large: null, noteMode: 'auto', note };
    expect(cropRectForMode(crop, 'note', 1600, 900)).toBeNull();
    expect(cropRectForMode(crop, 'large', 1600, 900)).toBeNull();
  });

  it('便签 auto 且有大窗裁剪时，取大窗选区内居中 cover 到便签比例', () => {
    const crop: BackgroundCrop = { large, noteMode: 'auto', note: null };
    const resolved = cropRectForMode(crop, 'note', 1600, 900);
    expect(resolved).not.toBeNull();
    expectValidForAspect(resolved!, 1600, 900, NOTE);
    expect(resolved!.y).toBeCloseTo(large.y, 4);
    expect(resolved!.height).toBeCloseTo(large.height, 4);
    expect(resolved!.x).toBeGreaterThan(large.x);
    expect(resolved!.x + resolved!.width).toBeLessThan(large.x + large.width);
  });

  it('便签 auto + large 但图片尺寸未知时回退 null（调用方用 CSS cover 整图）', () => {
    const crop: BackgroundCrop = { large, noteMode: 'auto', note: null };
    expect(cropRectForMode(crop, 'note')).toBeNull();
    expect(cropRectForMode(crop, 'note', null, null)).toBeNull();
    expect(cropRectForMode(crop, 'note', 0, 900)).toBeNull();
  });

  it('对传入数据再做归一化：损坏的 crop 不会让便签进入无取景状态', () => {
    expect(
      cropRectForMode(
        { large: null, noteMode: 'custom', note: { x: 0, y: 0, width: 0, height: 0 } },
        'note',
        1600,
        900,
      ),
    ).toBeNull();
    expect(
      cropRectForMode(
        { large: null, noteMode: 'custom', note: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
        'note',
      ),
    ).toEqual({ x: 0.1, y: 0.1, width: 0.2, height: 0.2 });
  });
});
