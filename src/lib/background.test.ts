/**
 * 背景核心模块测试。
 *
 * 覆盖：预设与默认值契约、设置归一化 / 解析 / 序列化（含透明度 / 亮度 / 饱和度与旧记录迁移）、
 * 文件与 data URL 校验、文件名清洗、FileReader 读取、localStorage 读写异常，
 * 以及 IndexedDB 内存 fake 下的 put / get / delete、
 * 损坏记录、打开失败、阻塞与写入失败路径。IndexedDB 部分不依赖真实浏览器存储。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_BLUR_DEFAULT,
  BACKGROUND_BLUR_MAX,
  BACKGROUND_BLUR_MIN,
  BACKGROUND_BRIGHTNESS_DEFAULT,
  BACKGROUND_BRIGHTNESS_MAX,
  BACKGROUND_BRIGHTNESS_MIN,
  BACKGROUND_CHOICES,
  BACKGROUND_DIM_DEFAULT,
  BACKGROUND_DIM_MAX,
  BACKGROUND_DIM_MIN,
  BACKGROUND_IMAGE_DB_NAME,
  BACKGROUND_IMAGE_DB_VERSION,
  BACKGROUND_IMAGE_KEY,
  BACKGROUND_IMAGE_STORE_NAME,
  BACKGROUND_PRESET_IDS,
  BACKGROUND_PRESETS,
  BACKGROUND_SATURATION_DEFAULT,
  BACKGROUND_SATURATION_MAX,
  BACKGROUND_SATURATION_MIN,
  BACKGROUND_SETTINGS_KEY,
  BACKGROUND_TRANSPARENCY_DEFAULT,
  BACKGROUND_TRANSPARENCY_MAX,
  BACKGROUND_TRANSPARENCY_MIN,
  DEFAULT_BACKGROUND_SETTINGS,
  MAX_BACKGROUND_DATA_URL_LENGTH,
  MAX_BACKGROUND_IMAGE_BYTES,
  deleteBackgroundImage,
  hasVisibleBackdrop,
  isBackgroundChoice,
  isBackgroundDataUrl,
  loadBackgroundImage,
  loadBackgroundSettings,
  normalizeBackgroundSettings,
  parseBackgroundSettings,
  readBackgroundImageFile,
  sanitizeImageName,
  saveBackgroundImage,
  saveBackgroundSettings,
  serializeBackgroundSettings,
  validateBackgroundFile,
  type BackgroundSettings,
  type StoredBackgroundImage,
} from './background';

const CHINESE = /[\u4e00-\u9fff]/;
const VALID_BASE64 = 'iVBORw0KGgo=';
const VALID_DATA_URL = `data:image/png;base64,${VALID_BASE64}`;
const VALID_IMAGE: StoredBackgroundImage = { dataUrl: VALID_DATA_URL, name: '山间晨雾.png' };
// 真实 1×1 透明 PNG：读取路径现在会校验文件签名，不能用任意文本冒充图片。
// 用 Uint8Array 构造 File，避免 Blob 把 >0x7F 的二进制字符串按 UTF-8 重新编码。
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==';
const PNG_BINARY = atob(PNG_BASE64);
const PNG_CONTENT = Uint8Array.from(PNG_BINARY, (char) => char.charCodeAt(0));

type FileInfo = Pick<File, 'name' | 'type' | 'size'>;

function fileInfo(overrides: Partial<FileInfo> = {}): FileInfo {
  return { name: 'wall.png', type: 'image/png', size: 1024, ...overrides };
}

/** 执行预期会 reject 的 Promise，返回捕获到的 Error 以便断言中文文案。 */
async function captureError(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
    return new Error(String(error));
  }
  throw new Error('预期 Promise 被拒绝，但它成功完成了');
}

// ---------------------------------------------------------------------------
// 背景预设与常量契约
// ---------------------------------------------------------------------------

describe('背景预设与常量契约', () => {
  it('预设 ID、中文标签与可选项顺序固定', () => {
    expect(BACKGROUND_PRESET_IDS).toEqual(['default', 'mist', 'aurora', 'dusk', 'lake']);
    expect(BACKGROUND_PRESETS.map((preset) => preset.id)).toEqual([...BACKGROUND_PRESET_IDS]);
    expect(BACKGROUND_PRESETS.map((preset) => preset.label)).toEqual([
      '默认材质',
      '晨雾',
      '极光',
      '暮色',
      '湖光',
    ]);
    expect(BACKGROUND_CHOICES).toEqual([
      'default',
      'mist',
      'aurora',
      'dusk',
      'lake',
      'custom',
    ]);
  });

  it('模糊 / 遮罩 / 透明度 / 亮度 / 饱和度范围、默认值与存储键符合约定', () => {
    expect(BACKGROUND_BLUR_MIN).toBe(0);
    expect(BACKGROUND_BLUR_MAX).toBe(24);
    expect(BACKGROUND_BLUR_DEFAULT).toBe(0);
    expect(BACKGROUND_DIM_MIN).toBe(35);
    expect(BACKGROUND_DIM_MAX).toBe(85);
    expect(BACKGROUND_DIM_DEFAULT).toBe(55);
    expect(BACKGROUND_TRANSPARENCY_MIN).toBe(0);
    expect(BACKGROUND_TRANSPARENCY_MAX).toBe(100);
    expect(BACKGROUND_TRANSPARENCY_DEFAULT).toBe(0);
    expect(BACKGROUND_BRIGHTNESS_MIN).toBe(50);
    expect(BACKGROUND_BRIGHTNESS_MAX).toBe(150);
    expect(BACKGROUND_BRIGHTNESS_DEFAULT).toBe(100);
    expect(BACKGROUND_SATURATION_MIN).toBe(0);
    expect(BACKGROUND_SATURATION_MAX).toBe(200);
    expect(BACKGROUND_SATURATION_DEFAULT).toBe(100);
    expect(BACKGROUND_SETTINGS_KEY).toBe('shareddir.widget.background');
    expect(BACKGROUND_IMAGE_DB_NAME).toBe('shareddir-widget-background');
    expect(BACKGROUND_IMAGE_STORE_NAME).toBe('images');
    expect(BACKGROUND_IMAGE_KEY).toBe('custom');
    expect(BACKGROUND_IMAGE_DB_VERSION).toBe(1);
    expect(MAX_BACKGROUND_IMAGE_BYTES).toBe(8 * 1024 * 1024);
    expect(DEFAULT_BACKGROUND_SETTINGS).toEqual({
      version: 1,
      choice: 'default',
      blur: 0,
      transparency: 0,
      dim: 55,
      brightness: 100,
      saturation: 100,
    });
    expect(Object.keys(DEFAULT_BACKGROUND_SETTINGS)).toEqual([
      'version',
      'choice',
      'blur',
      'transparency',
      'dim',
      'brightness',
      'saturation',
    ]);
  });

  it('isBackgroundChoice 接受全部选项并拒绝其他值', () => {
    for (const choice of BACKGROUND_CHOICES) {
      expect(isBackgroundChoice(choice)).toBe(true);
    }
    for (const value of ['', 'DEFAULT', 'neon', ' custom', 'mist ', null, undefined, 1, {}, ['mist']]) {
      expect(isBackgroundChoice(value)).toBe(false);
    }
  });
});

describe('hasVisibleBackdrop：判断是否渲染背景层（缩放无缝模式）', () => {
  it('默认材质与透明度 100% 不渲染背景层', () => {
    expect(hasVisibleBackdrop(DEFAULT_BACKGROUND_SETTINGS, VALID_IMAGE)).toBe(false);
    expect(
      hasVisibleBackdrop(
        { ...DEFAULT_BACKGROUND_SETTINGS, choice: 'mist', transparency: 100 },
        VALID_IMAGE,
      ),
    ).toBe(false);
  });

  it('内置氛围在透明度 < 100 时渲染背景层', () => {
    expect(hasVisibleBackdrop({ ...DEFAULT_BACKGROUND_SETTINGS, choice: 'aurora' }, null)).toBe(
      true,
    );
    expect(
      hasVisibleBackdrop(
        { ...DEFAULT_BACKGROUND_SETTINGS, choice: 'lake', transparency: 99 },
        null,
      ),
    ).toBe(true);
  });

  it('自定义图片需要合法图片记录与 data URL', () => {
    const custom = { ...DEFAULT_BACKGROUND_SETTINGS, choice: 'custom' as const };
    expect(hasVisibleBackdrop(custom, null)).toBe(false);
    expect(
      hasVisibleBackdrop(custom, { dataUrl: 'url(javascript:alert(1))', name: 'bad.png' }),
    ).toBe(false);
    expect(hasVisibleBackdrop(custom, VALID_IMAGE)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// normalizeBackgroundSettings / parseBackgroundSettings / serializeBackgroundSettings
// ---------------------------------------------------------------------------

describe('背景设置：归一化、解析与序列化', () => {
  it('缺省或非对象输入回退默认设置', () => {
    for (const input of [undefined, null, 'mist', 42, true, [1, 2, 3]]) {
      expect(normalizeBackgroundSettings(input)).toEqual(DEFAULT_BACKGROUND_SETTINGS);
    }
  });

  it('未知 choice 回退 default，合法 choice（含 custom）保留', () => {
    expect(normalizeBackgroundSettings({ choice: 'neon' }).choice).toBe('default');
    expect(normalizeBackgroundSettings({ choice: 'DEFAULT' }).choice).toBe('default');
    expect(normalizeBackgroundSettings({ choice: 1 }).choice).toBe('default');
    for (const choice of BACKGROUND_CHOICES) {
      expect(normalizeBackgroundSettings({ choice }).choice).toBe(choice);
    }
    expect(normalizeBackgroundSettings({ choice: 'custom' }).choice).toBe('custom');
  });

  it('blur / dim 四舍五入并夹到闭区间', () => {
    expect(normalizeBackgroundSettings({ blur: 12.4, dim: 60.4 })).toMatchObject({
      blur: 12,
      dim: 60,
    });
    expect(normalizeBackgroundSettings({ blur: 12.6, dim: 60.6 })).toMatchObject({
      blur: 13,
      dim: 61,
    });
    expect(normalizeBackgroundSettings({ blur: -5, dim: 10 })).toMatchObject({
      blur: BACKGROUND_BLUR_MIN,
      dim: BACKGROUND_DIM_MIN,
    });
    expect(normalizeBackgroundSettings({ blur: 100, dim: 200 })).toMatchObject({
      blur: BACKGROUND_BLUR_MAX,
      dim: BACKGROUND_DIM_MAX,
    });
    expect(normalizeBackgroundSettings({ blur: 0, dim: 35 })).toMatchObject({ blur: 0, dim: 35 });
    expect(normalizeBackgroundSettings({ blur: 24, dim: 85 })).toMatchObject({ blur: 24, dim: 85 });
  });

  it('transparency 四舍五入并夹到 0–100', () => {
    expect(normalizeBackgroundSettings({ transparency: 30.4 }).transparency).toBe(30);
    expect(normalizeBackgroundSettings({ transparency: 30.6 }).transparency).toBe(31);
    expect(normalizeBackgroundSettings({ transparency: -5 }).transparency).toBe(
      BACKGROUND_TRANSPARENCY_MIN,
    );
    expect(normalizeBackgroundSettings({ transparency: 150 }).transparency).toBe(
      BACKGROUND_TRANSPARENCY_MAX,
    );
    expect(normalizeBackgroundSettings({ transparency: 0 }).transparency).toBe(0);
    expect(normalizeBackgroundSettings({ transparency: 100 }).transparency).toBe(100);
  });

  it('brightness 四舍五入并夹到 50–150', () => {
    expect(normalizeBackgroundSettings({ brightness: 99.4 }).brightness).toBe(99);
    expect(normalizeBackgroundSettings({ brightness: 99.6 }).brightness).toBe(100);
    expect(normalizeBackgroundSettings({ brightness: 10 }).brightness).toBe(BACKGROUND_BRIGHTNESS_MIN);
    expect(normalizeBackgroundSettings({ brightness: 999 }).brightness).toBe(
      BACKGROUND_BRIGHTNESS_MAX,
    );
    expect(normalizeBackgroundSettings({ brightness: 50 }).brightness).toBe(50);
    expect(normalizeBackgroundSettings({ brightness: 150 }).brightness).toBe(150);
  });

  it('saturation 四舍五入并夹到 0–200', () => {
    expect(normalizeBackgroundSettings({ saturation: 49.4 }).saturation).toBe(49);
    expect(normalizeBackgroundSettings({ saturation: 49.6 }).saturation).toBe(50);
    expect(normalizeBackgroundSettings({ saturation: -10 }).saturation).toBe(
      BACKGROUND_SATURATION_MIN,
    );
    expect(normalizeBackgroundSettings({ saturation: 299 }).saturation).toBe(
      BACKGROUND_SATURATION_MAX,
    );
    expect(normalizeBackgroundSettings({ saturation: 0 }).saturation).toBe(0);
    expect(normalizeBackgroundSettings({ saturation: 200 }).saturation).toBe(200);
  });

  it('NaN / Infinity / 字符串 / 布尔等非有限数字回退默认值', () => {
    const invalidNumbers: unknown[] = [NaN, Infinity, -Infinity, '12', true, null, undefined, {}, []];
    for (const bad of invalidNumbers) {
      expect(normalizeBackgroundSettings({ blur: bad, dim: bad })).toMatchObject({
        blur: BACKGROUND_BLUR_DEFAULT,
        dim: BACKGROUND_DIM_DEFAULT,
      });
    }
    // 单独非法时只回退该字段，另一字段仍生效
    expect(normalizeBackgroundSettings({ blur: NaN, dim: 70 })).toMatchObject({ blur: 0, dim: 70 });
    expect(normalizeBackgroundSettings({ blur: 8, dim: Infinity })).toMatchObject({ blur: 8, dim: 55 });
  });

  it('transparency / brightness / saturation 非有限数字回退默认值（不把 NaN / Infinity 夹成边界）', () => {
    const invalidNumbers: unknown[] = [NaN, Infinity, -Infinity, '50', true, null, undefined, {}, []];
    for (const bad of invalidNumbers) {
      expect(
        normalizeBackgroundSettings({ transparency: bad, brightness: bad, saturation: bad }),
      ).toMatchObject({
        transparency: BACKGROUND_TRANSPARENCY_DEFAULT,
        brightness: BACKGROUND_BRIGHTNESS_DEFAULT,
        saturation: BACKGROUND_SATURATION_DEFAULT,
      });
    }
    // 单独非法时只回退该字段，其余新字段仍生效
    expect(
      normalizeBackgroundSettings({ transparency: NaN, brightness: 120, saturation: 160 }),
    ).toMatchObject({ transparency: 0, brightness: 120, saturation: 160 });
    expect(
      normalizeBackgroundSettings({ transparency: 45, brightness: Infinity, saturation: 160 }),
    ).toMatchObject({ transparency: 45, brightness: 100, saturation: 160 });
    expect(
      normalizeBackgroundSettings({ transparency: 45, brightness: 120, saturation: 'x' }),
    ).toMatchObject({ transparency: 45, brightness: 120, saturation: 100 });
  });

  it('version 始终为 1，忽略未知字段且不修改输入', () => {
    const dirty = {
      version: 99,
      choice: 'mist',
      blur: 8,
      transparency: 30,
      dim: 64,
      brightness: 110,
      saturation: 150,
      extra: 'x',
      dataUrl: VALID_DATA_URL,
    };
    const snapshot = { ...dirty };
    const normalized = normalizeBackgroundSettings(dirty);
    expect(normalized).toEqual({
      version: 1,
      choice: 'mist',
      blur: 8,
      transparency: 30,
      dim: 64,
      brightness: 110,
      saturation: 150,
    });
    expect(Object.keys(normalized).sort()).toEqual([
      'blur',
      'brightness',
      'choice',
      'dim',
      'saturation',
      'transparency',
      'version',
    ]);
    expect(dirty).toEqual(snapshot);
  });

  it('旧记录缺少 transparency / brightness / saturation 时补默认值，其余字段保留', () => {
    expect(normalizeBackgroundSettings({ version: 1, choice: 'mist', blur: 8, dim: 64 })).toEqual({
      version: 1,
      choice: 'mist',
      blur: 8,
      transparency: 0,
      dim: 64,
      brightness: 100,
      saturation: 100,
    });
    expect(parseBackgroundSettings('{"version":1,"choice":"dusk","blur":5,"dim":70}')).toEqual({
      version: 1,
      choice: 'dusk',
      blur: 5,
      transparency: 0,
      dim: 70,
      brightness: 100,
      saturation: 100,
    });
    // 旧记录中只有部分新字段时，缺的那个补默认，已有的照常归一化
    expect(
      normalizeBackgroundSettings({ choice: 'lake', dim: 60, transparency: 25, saturation: 130 }),
    ).toMatchObject({ choice: 'lake', dim: 60, transparency: 25, brightness: 100, saturation: 130 });
  });

  it('parseBackgroundSettings 对空值、非法 JSON 与非法结构回退默认', () => {
    for (const raw of [null, '', '   ', '{bad json', 'undefined', 'null', '[]', '"mist"', '42', 'true']) {
      expect(parseBackgroundSettings(raw)).toEqual(DEFAULT_BACKGROUND_SETTINGS);
    }
  });

  it('parseBackgroundSettings 归一化已存内容（越界值、未知 choice、错误 version）', () => {
    expect(
      parseBackgroundSettings('{"version":3,"choice":"aurora","blur":30.2,"dim":20,"extra":1}'),
    ).toEqual({
      version: 1,
      choice: 'aurora',
      blur: 24,
      transparency: 0,
      dim: 35,
      brightness: 100,
      saturation: 100,
    });
    expect(parseBackgroundSettings('{"choice":"bogus","blur":8.5,"dim":64.5}')).toEqual({
      version: 1,
      choice: 'default',
      blur: 9,
      transparency: 0,
      dim: 65,
      brightness: 100,
      saturation: 100,
    });
    expect(parseBackgroundSettings('{"choice":"lake","blur":null,"dim":"70"}')).toEqual({
      version: 1,
      choice: 'lake',
      blur: 0,
      transparency: 0,
      dim: 55,
      brightness: 100,
      saturation: 100,
    });
    expect(
      parseBackgroundSettings(
        '{"version":1,"choice":"custom","blur":6,"transparency":150,"dim":60,"brightness":20,"saturation":250}',
      ),
    ).toEqual({
      version: 1,
      choice: 'custom',
      blur: 6,
      transparency: 100,
      dim: 60,
      brightness: 50,
      saturation: 200,
    });
  });

  it('serializeBackgroundSettings 先归一化并输出固定字段顺序，round-trip 稳定', () => {
    const dirty = {
      version: 1,
      choice: 'lake',
      blur: 30,
      transparency: 30.4,
      dim: 20,
      brightness: 90.6,
      saturation: 250,
      extra: true,
    } as BackgroundSettings;
    const serialized = serializeBackgroundSettings(dirty);
    expect(serialized).toBe(
      '{"version":1,"choice":"lake","blur":24,"transparency":30,"dim":35,"brightness":91,"saturation":200}',
    );
    expect(Object.keys(JSON.parse(serialized) as Record<string, unknown>)).toEqual([
      'version',
      'choice',
      'blur',
      'transparency',
      'dim',
      'brightness',
      'saturation',
    ]);

    const reparsed = parseBackgroundSettings(serialized);
    expect(reparsed).toEqual(normalizeBackgroundSettings(reparsed));
    expect(serializeBackgroundSettings(reparsed)).toBe(serialized);

    for (const choice of BACKGROUND_CHOICES) {
      const settings: BackgroundSettings = {
        version: 1,
        choice,
        blur: 7,
        transparency: 42,
        dim: 62,
        brightness: 88,
        saturation: 155,
      };
      expect(parseBackgroundSettings(serializeBackgroundSettings(settings))).toEqual(settings);
    }
  });

  it('serializeBackgroundSettings 对缺少新字段的旧对象补全为七字段', () => {
    const legacy = {
      version: 1,
      choice: 'mist',
      blur: 8,
      dim: 64,
    } as unknown as BackgroundSettings;
    expect(serializeBackgroundSettings(legacy)).toBe(
      '{"version":1,"choice":"mist","blur":8,"transparency":0,"dim":64,"brightness":100,"saturation":100}',
    );
  });

  it('回退默认值与归一化结果都是新对象，修改结果不污染 DEFAULT_BACKGROUND_SETTINGS', () => {
    const parsed = parseBackgroundSettings(null);
    parsed.choice = 'custom';
    parsed.blur = 24;
    parsed.transparency = 100;
    parsed.dim = 85;
    parsed.brightness = 150;
    parsed.saturation = 200;
    expect(DEFAULT_BACKGROUND_SETTINGS).toEqual({
      version: 1,
      choice: 'default',
      blur: 0,
      transparency: 0,
      dim: 55,
      brightness: 100,
      saturation: 100,
    });
    expect(parseBackgroundSettings(null)).toEqual(DEFAULT_BACKGROUND_SETTINGS);
    expect(normalizeBackgroundSettings(undefined)).not.toBe(DEFAULT_BACKGROUND_SETTINGS);
  });
});

// ---------------------------------------------------------------------------
// validateBackgroundFile
// ---------------------------------------------------------------------------

describe('validateBackgroundFile：文件类型、大小与空文件', () => {
  it.each([
    ['image/png', 'wall.png'],
    ['image/jpeg', 'wall.jpeg'],
    ['image/jpg', 'wall.jpg'],
    ['image/webp', 'wall.webp'],
    ['image/gif', 'wall.gif'],
    ['image/bmp', 'wall.bmp'],
    ['image/x-ms-bmp', 'wall.bmp'],
  ] as const)('允许的 MIME %s 通过', (type, name) => {
    expect(validateBackgroundFile({ name, type, size: 1024 })).toBeNull();
  });

  it('MIME 大小写与参数不影响判定', () => {
    expect(validateBackgroundFile({ name: 'wall.png', type: 'IMAGE/PNG', size: 10 })).toBeNull();
    expect(
      validateBackgroundFile({ name: 'wall.png', type: 'image/png; charset=binary', size: 10 }),
    ).toBeNull();
  });

  it.each([
    'wall.jpg',
    'wall.jpeg',
    'wall.png',
    'wall.webp',
    'wall.gif',
    'wall.bmp',
    'wall.PNG',
    'wall.JPEG',
    'C:\\Pictures\\wall.JPG',
  ])('MIME 为空时按扩展名回退：%s 通过', (name) => {
    expect(validateBackgroundFile({ name, type: '', size: 1024 })).toBeNull();
  });

  it('通用二进制 MIME 按扩展名回退；扩展名不合法仍拒绝', () => {
    expect(
      validateBackgroundFile({ name: 'wall.png', type: 'application/octet-stream', size: 10 }),
    ).toBeNull();
    expect(
      validateBackgroundFile({ name: 'wall.jpg', type: 'application/octet-stream', size: 10 }),
    ).toBeNull();
    expect(
      validateBackgroundFile({ name: 'payload.exe', type: 'application/octet-stream', size: 10 }),
    ).not.toBeNull();
  });

  it('恰好 8 MB 通过，8 MB + 1 字节因过大被拒绝', () => {
    expect(
      validateBackgroundFile({ name: 'wall.png', type: 'image/png', size: MAX_BACKGROUND_IMAGE_BYTES }),
    ).toBeNull();
    const error = validateBackgroundFile({
      name: 'wall.png',
      type: 'image/png',
      size: MAX_BACKGROUND_IMAGE_BYTES + 1,
    });
    expect(error).not.toBeNull();
    expect(error).toMatch(/8 MB/);
    expect(error).toMatch(CHINESE);
  });

  it.each([
    {
      label: '空文件',
      file: fileInfo({ size: 0 }),
      pattern: /空/,
    },
    {
      label: '负的文件大小',
      file: fileInfo({ size: -1 }),
      pattern: /大小无效/,
    },
    {
      label: 'SVG MIME',
      file: fileInfo({ name: 'evil.svg', type: 'image/svg+xml', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: 'SVG+XML MIME 带参数',
      file: fileInfo({ name: 'evil.svg', type: 'image/svg+xml; charset=utf-8', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: 'SVG 扩展名 + 空 MIME',
      file: fileInfo({ name: 'evil.svg', type: '', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: 'SVGZ 扩展名',
      file: fileInfo({ name: 'evil.svgz', type: '', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: '伪装成 PNG 的 SVG 扩展名',
      file: fileInfo({ name: 'evil.svg', type: 'image/png', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: 'PNG 文件名但 MIME 是 SVG',
      file: fileInfo({ name: 'fake.png', type: 'image/svg+xml', size: 100 }),
      pattern: /SVG/,
    },
    {
      label: 'image/tiff 等其它图片类型',
      file: fileInfo({ name: 'wall.tiff', type: 'image/tiff', size: 100 }),
      pattern: /不支持的图片格式/,
    },
    {
      label: '明确标记为其它 MIME 即使扩展名合法',
      file: fileInfo({ name: 'wall.png', type: 'text/plain', size: 100 }),
      pattern: /不支持的图片格式/,
    },
    {
      label: 'MIME 为空且扩展名不支持',
      file: fileInfo({ name: 'notes.txt', type: '', size: 100 }),
      pattern: /不支持的图片格式/,
    },
    {
      label: 'MIME 为空且没有扩展名',
      file: fileInfo({ name: 'noextension', type: '', size: 100 }),
      pattern: /不支持的图片格式/,
    },
    {
      label: 'MIME 为空且是 .exe',
      file: fileInfo({ name: 'payload.exe', type: '', size: 100 }),
      pattern: /不支持的图片格式/,
    },
  ])('$label → 拒绝并返回中文可读错误', ({ file, pattern }) => {
    const error = validateBackgroundFile(file);
    expect(error).not.toBeNull();
    expect(error).toMatch(pattern);
    expect(error).toMatch(CHINESE);
  });

  it('1 字节的合法 PNG 通过', () => {
    expect(validateBackgroundFile(fileInfo({ size: 1 }))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// isBackgroundDataUrl
// ---------------------------------------------------------------------------

describe('isBackgroundDataUrl：严格 data URL 校验', () => {
  it.each(['png', 'jpeg', 'jpg', 'webp', 'gif', 'bmp', 'x-ms-bmp'])(
    '接受合法的 image/%s base64 data URL',
    (mime) => {
      expect(isBackgroundDataUrl(`data:image/${mime};base64,${VALID_BASE64}`)).toBe(true);
      expect(isBackgroundDataUrl(`data:image/${mime};base64,AAAA`)).toBe(true);
    },
  );

  it('接受无填充、1 个填充与 2 个填充的合法 base64', () => {
    expect(isBackgroundDataUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(isBackgroundDataUrl('data:image/png;base64,AAA=')).toBe(true);
    expect(isBackgroundDataUrl('data:image/png;base64,AA==')).toBe(true);
    expect(isBackgroundDataUrl('data:image/png;base64,QUJD')).toBe(true);
  });

  it.each([
    { label: '数字', value: 123 },
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: '对象', value: { dataUrl: VALID_DATA_URL } },
    { label: '数组', value: [VALID_DATA_URL] },
    { label: 'http 地址', value: 'https://example.com/wall.png' },
    { label: 'SVG MIME', value: 'data:image/svg+xml;base64,AAAA' },
    { label: 'SVG MIME 且载荷合法', value: `data:image/svg+xml;base64,${VALID_BASE64}` },
    { label: '其它图片 MIME', value: 'data:image/tiff;base64,AAAA' },
    { label: '非图片 MIME', value: 'data:text/plain;base64,AAAA' },
    { label: '缺少 base64 标记', value: 'data:image/png,AAAA' },
    { label: '载荷为空', value: 'data:image/png;base64,' },
    { label: '载荷长度不是 4 的倍数', value: 'data:image/png;base64,AAA' },
    { label: '载荷含非法字符', value: 'data:image/png;base64,AA-_' },
    { label: '填充出现在中间', value: 'data:image/png;base64,AA=A' },
    { label: '只有填充', value: 'data:image/png;base64,====' },
    { label: '填充过多', value: 'data:image/png;base64,A===' },
    { label: '载荷含空格', value: 'data:image/png;base64,AA AA' },
    { label: '载荷含换行', value: 'data:image/png;base64,AAAA\n' },
    { label: '末尾换行伪装成合法填充长度', value: 'data:image/png;base64,AAA\n' },
    { label: '前缀大小写不符', value: 'DATA:IMAGE/PNG;base64,AAAA' },
    { label: '缺少逗号', value: 'data:image/png;base64' },
    { label: '额外参数', value: 'data:image/png;charset=utf-8;base64,AAAA' },
    { label: '尾部附加内容', value: `${VALID_DATA_URL}AAAA` },
  ])('拒绝 $label', ({ value }) => {
    expect(isBackgroundDataUrl(value)).toBe(false);
  });

  it('超过约 12 MB 字符串上限时拒绝', () => {
    const tooLong = `data:image/png;base64,${'A'.repeat(MAX_BACKGROUND_DATA_URL_LENGTH)}`;
    expect(tooLong.length).toBeGreaterThan(MAX_BACKGROUND_DATA_URL_LENGTH);
    expect(isBackgroundDataUrl(tooLong)).toBe(false);
  });

  it('字符串未超限但解码后超过 8 MB 原图上限时拒绝', () => {
    const payloadLength = Math.ceil((MAX_BACKGROUND_IMAGE_BYTES + 1) / 3) * 4;
    const oversizeDecoded = `data:image/png;base64,${'A'.repeat(payloadLength)}`;
    expect(oversizeDecoded.length).toBeLessThanOrEqual(MAX_BACKGROUND_DATA_URL_LENGTH);
    expect(isBackgroundDataUrl(oversizeDecoded)).toBe(false);
  });

  it('解码后恰好 8 MB 的 data URL 通过', () => {
    // 11_184_811 个有效字符 + 1 个 '='：解码为 8_388_608 字节（恰好 8 MB）
    const payload = `${'A'.repeat(11_184_808)}AAA=`;
    const atLimit = `data:image/png;base64,${payload}`;
    expect(atLimit.length).toBeLessThanOrEqual(MAX_BACKGROUND_DATA_URL_LENGTH);
    expect(isBackgroundDataUrl(atLimit)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// sanitizeImageName
// ---------------------------------------------------------------------------

describe('sanitizeImageName：路径、控制字符、空值与限长', () => {
  it.each([
    ['C:\\Users\\me\\Pictures\\山间晨雾.png', '山间晨雾.png'],
    ['D:/wallpapers/lake.JPG', 'lake.JPG'],
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\secret\\a.png', 'a.png'],
    ['C:relative-drive.png', 'relative-drive.png'],
    ['  wallpaper.png  ', 'wallpaper.png'],
    ['a\u0000b\u0007c\n\td.png', 'abcd.png'],
    ['a\u0085b\u2028c.png', 'abc.png'],
    ['invoice\u202Egnp.exe.png', 'invoicegnp.exe.png'],
    ['\u2066hidden\u2069\u200E.png', 'hidden.png'],
    ['file:///C:/pics/lake.webp', 'lake.webp'],
    ['no-extension', 'no-extension'],
  ])('清洗 %j → %j', (input, expected) => {
    expect(sanitizeImageName(input)).toBe(expected);
  });

  it.each([
    ['', '自定义背景'],
    ['   ', '自定义背景'],
    ['///', '自定义背景'],
    ['..', '自定义背景'],
    ['.', '自定义背景'],
    ['C:\\', '自定义背景'],
    ['\u0000\u0007', '自定义背景'],
    [null, '自定义背景'],
    [undefined, '自定义背景'],
    [123, '自定义背景'],
    [{ name: 'x.png' }, '自定义背景'],
    [['a.png'], '自定义背景'],
  ])('空值或非法值 %j 回退为默认展示名', (input, expected) => {
    expect(sanitizeImageName(input)).toBe(expected);
  });

  it('超长文件名截断到 80 个字符并去掉截断后的尾部空白', () => {
    const sanitized = sanitizeImageName(`${'a'.repeat(120)}.png`);
    expect(sanitized).toBe('a'.repeat(80));
    expect(sanitized.length).toBe(80);

    const padded = sanitizeImageName(`${'b'.repeat(79)} tail.png`);
    // 第 80 个字符恰好是空格，截断后再 trim
    expect(padded).toBe('b'.repeat(79));
  });

  it('按 Unicode 码点截断，不拆开 emoji 代理对', () => {
    const sanitized = sanitizeImageName('🎨'.repeat(100));
    expect(Array.from(sanitized)).toHaveLength(80);
    expect(sanitized).toBe('🎨'.repeat(80));
  });
});

// ---------------------------------------------------------------------------
// readBackgroundImageFile（jsdom 提供 File / Blob / FileReader）
// ---------------------------------------------------------------------------

describe('readBackgroundImageFile：FileReader 读取', () => {
  it('合法 PNG 返回 { dataUrl, name }，内容可解码回原始字节', async () => {
    const file = new File([PNG_CONTENT], '山间晨雾.png', { type: 'image/png' });
    const image = await readBackgroundImageFile(file);
    expect(Object.keys(image).sort()).toEqual(['dataUrl', 'name']);
    expect(image.name).toBe('山间晨雾.png');
    expect(image.dataUrl).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(isBackgroundDataUrl(image.dataUrl)).toBe(true);
  });

  it.each([
    ['wall.png', 'image/png', 'data:image/png;base64,'],
    ['wall.jpg', 'image/jpg', 'data:image/jpg;base64,'],
    ['wall.jpeg', 'image/jpeg', 'data:image/jpeg;base64,'],
    ['wall.webp', 'image/webp', 'data:image/webp;base64,'],
    ['wall.gif', 'image/gif', 'data:image/gif;base64,'],
    ['wall.bmp', 'image/bmp', 'data:image/bmp;base64,'],
    ['wall.bmp', 'image/x-ms-bmp', 'data:image/x-ms-bmp;base64,'],
  ] as const)('合法文件 %s（%s）读出可接受的 data URL', async (name, type, prefix) => {
    const image = await readBackgroundImageFile(new File([PNG_CONTENT], name, { type }));
    expect(image.name).toBe(name);
    expect(image.dataUrl).toBe(`${prefix}${PNG_BASE64}`);
    expect(isBackgroundDataUrl(image.dataUrl)).toBe(true);
  });

  it.each([
    ['山间晨雾.PNG', 'data:image/png;base64,'],
    ['wall.jpg', 'data:image/jpeg;base64,'],
    ['wall.jpeg', 'data:image/jpeg;base64,'],
    ['wall.webp', 'data:image/webp;base64,'],
    ['wall.gif', 'data:image/gif;base64,'],
    ['wall.bmp', 'data:image/bmp;base64,'],
  ] as const)('MIME 为空时按扩展名补 MIME：%s → %s', async (name, prefix) => {
    const image = await readBackgroundImageFile(new File([PNG_CONTENT], name, { type: '' }));
    expect(image.dataUrl).toBe(`${prefix}${PNG_BASE64}`);
    expect(isBackgroundDataUrl(image.dataUrl)).toBe(true);
  });

  it.each([
    ['wall.png', 'image/png'],
    ['wall.jpeg', 'image/jpeg'],
    ['wall.webp', 'image/webp'],
    ['wall.bmp', 'image/bmp'],
  ] as const)('通用 MIME application/octet-stream 时按扩展名补 MIME：%s', async (name, mime) => {
    const image = await readBackgroundImageFile(
      new File([PNG_CONTENT], name, { type: 'application/octet-stream' }),
    );
    expect(image.dataUrl).toBe(`data:${mime};base64,${PNG_BASE64}`);
    expect(isBackgroundDataUrl(image.dataUrl)).toBe(true);
  });

  it.each([
    {
      label: 'PNG',
      name: 'wall.png',
      type: 'image/png',
      content: PNG_CONTENT,
    },
    {
      label: 'JPEG',
      name: 'wall.jpg',
      type: 'image/jpeg',
      content: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]),
    },
    {
      label: 'GIF',
      name: 'wall.gif',
      type: 'image/gif',
      content: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]),
    },
    {
      label: 'WebP',
      name: 'wall.webp',
      type: 'image/webp',
      content: new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0, 0, 0,
      ]),
    },
    {
      label: 'BMP',
      name: 'wall.bmp',
      type: 'image/bmp',
      content: new Uint8Array([0x42, 0x4d, 0, 0, 0, 0]),
    },
  ])('$label 文件签名通过内容校验', async ({ name, type, content }) => {
    const image = await readBackgroundImageFile(new File([content], name, { type }));
    expect(isBackgroundDataUrl(image.dataUrl)).toBe(true);
  });

  it.each([
    {
      label: '伪装成 PNG 的 SVG',
      name: 'renamed.png',
      type: 'image/png',
      content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    },
    {
      label: '伪装成 JPG 的纯文本',
      name: 'notes.jpg',
      type: 'image/jpeg',
      content: 'not an image at all',
    },
    {
      label: '截断的 PNG 签名',
      name: 'broken.png',
      type: 'image/png',
      content: new Uint8Array([0x89, 0x50]),
    },
  ])('$label 按文件内容拒绝', async ({ name, type, content }) => {
    const error = await captureError(() =>
      readBackgroundImageFile(new File([content], name, { type })),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      '图片内容无效或已损坏，请选择 JPG、PNG、WebP、GIF 或 BMP 图片',
    );
    expect(error.message).toMatch(CHINESE);
  });

  it('空文件 reject 中文错误', async () => {
    const error = await captureError(() =>
      readBackgroundImageFile(new File([], 'empty.png', { type: 'image/png' })),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('图片文件为空，请重新选择');
    expect(error.message).toMatch(CHINESE);
  });

  it.each([
    ['SVG 文件', 'evil.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>', /SVG/],
    ['文本文件', 'note.txt', 'text/plain', 'hello', /不支持的图片格式/],
    ['无 MIME 且无扩展名', 'noext', '', 'hello', /不支持的图片格式/],
  ] as const)('%s reject 中文错误', async (_label, name, type, content, pattern) => {
    const error = await captureError(() =>
      readBackgroundImageFile(new File([content], name, { type })),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(pattern);
    expect(error.message).toMatch(CHINESE);
  });

  it('超过 8 MB 的文件在读取前即被拒绝', async () => {
    const oversized = {
      name: 'huge.png',
      type: 'image/png',
      size: MAX_BACKGROUND_IMAGE_BYTES + 1,
    } as unknown as File;
    const error = await captureError(() => readBackgroundImageFile(oversized));
    expect(error.message).toMatch(/8 MB/);
    expect(error.message).toMatch(CHINESE);
  });
});

// ---------------------------------------------------------------------------
// localStorage 元数据持久化
// ---------------------------------------------------------------------------

describe('localStorage 元数据持久化', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('初始无记录时 load 返回默认设置', () => {
    expect(loadBackgroundSettings()).toEqual(DEFAULT_BACKGROUND_SETTINGS);
    expect(window.localStorage.length).toBe(0);
  });

  it('save 归一化后写入约定 key，load 读回同一设置', () => {
    const saved = saveBackgroundSettings({
      version: 1,
      choice: 'aurora',
      blur: 30,
      transparency: 150,
      dim: 20,
      brightness: 10,
      saturation: 999,
    });
    expect(saved).toBe(true);
    expect(window.localStorage.length).toBe(1);
    expect(window.localStorage.getItem(BACKGROUND_SETTINGS_KEY)).toBe(
      JSON.stringify({
        version: 1,
        choice: 'aurora',
        blur: BACKGROUND_BLUR_MAX,
        transparency: BACKGROUND_TRANSPARENCY_MAX,
        dim: BACKGROUND_DIM_MIN,
        brightness: BACKGROUND_BRIGHTNESS_MIN,
        saturation: BACKGROUND_SATURATION_MAX,
      }),
    );
    expect(loadBackgroundSettings()).toEqual({
      version: 1,
      choice: 'aurora',
      blur: 24,
      transparency: 100,
      dim: 35,
      brightness: 50,
      saturation: 200,
    });
  });

  it('只持久化七个约定字段，忽略未知字段，不写入图片数据', () => {
    const dirty = {
      version: 9,
      choice: 'lake',
      blur: 6.6,
      transparency: 120.4,
      dim: 70.4,
      brightness: 10,
      saturation: 999,
      secret: 'x',
      dataUrl: VALID_DATA_URL,
    } as unknown as BackgroundSettings;
    expect(saveBackgroundSettings(dirty)).toBe(true);

    const raw = window.localStorage.getItem(BACKGROUND_SETTINGS_KEY) ?? '';
    expect(raw).not.toBe('');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      'blur',
      'brightness',
      'choice',
      'dim',
      'saturation',
      'transparency',
      'version',
    ]);
    expect(parsed).toEqual({
      version: 1,
      choice: 'lake',
      blur: 7,
      transparency: 100,
      dim: 70,
      brightness: 50,
      saturation: 200,
    });
    expect(raw).not.toContain('data:image');
  });

  it.each([
    '{不完整',
    'null',
    '"mist"',
    '[]',
    '{"choice":"neon","blur":"8","dim":true}',
    '{"choice":null,"blur":null,"dim":{}}',
  ])('损坏或非法的 localStorage 内容 %s 回退默认设置', (raw) => {
    window.localStorage.setItem(BACKGROUND_SETTINGS_KEY, raw);
    expect(loadBackgroundSettings()).toEqual(DEFAULT_BACKGROUND_SETTINGS);
  });

  it('旧 localStorage 记录（没有透明度 / 亮度 / 饱和度）可正常加载并补默认值', () => {
    const legacyRaw = '{"version":1,"choice":"mist","blur":8,"dim":64}';
    window.localStorage.setItem(BACKGROUND_SETTINGS_KEY, legacyRaw);
    expect(loadBackgroundSettings()).toEqual({
      version: 1,
      choice: 'mist',
      blur: 8,
      transparency: 0,
      dim: 64,
      brightness: 100,
      saturation: 100,
    });
    // 仅读取不写回，旧记录原文保持不变
    expect(window.localStorage.getItem(BACKGROUND_SETTINGS_KEY)).toBe(legacyRaw);
  });

  it('新字段类型非法时只回退对应默认值，不牵连旧字段', () => {
    window.localStorage.setItem(
      BACKGROUND_SETTINGS_KEY,
      '{"choice":"mist","blur":8,"dim":64,"transparency":"50","brightness":null,"saturation":{}}',
    );
    expect(loadBackgroundSettings()).toEqual({
      version: 1,
      choice: 'mist',
      blur: 8,
      transparency: 0,
      dim: 64,
      brightness: 100,
      saturation: 100,
    });
  });

  it('不信任 localStorage 中的越界值：load 归一化后再返回', () => {
    window.localStorage.setItem(
      BACKGROUND_SETTINGS_KEY,
      JSON.stringify({
        version: 7,
        choice: 'dusk',
        blur: 40.2,
        transparency: 150,
        dim: 10,
        brightness: 10,
        saturation: 999,
        extra: 'x',
      }),
    );
    expect(loadBackgroundSettings()).toEqual({
      version: 1,
      choice: 'dusk',
      blur: 24,
      transparency: 100,
      dim: 35,
      brightness: 50,
      saturation: 200,
    });
  });

  it('getItem 抛异常时 load 回退默认值且不抛出', () => {
    window.localStorage.setItem(
      BACKGROUND_SETTINGS_KEY,
      JSON.stringify({ version: 1, choice: 'mist', blur: 8, dim: 64 }),
    );
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    let result: BackgroundSettings | null = null;
    expect(() => {
      result = loadBackgroundSettings();
    }).not.toThrow();
    expect(result).toEqual(DEFAULT_BACKGROUND_SETTINGS);
    expect(spy).toHaveBeenCalledWith(BACKGROUND_SETTINGS_KEY);
    spy.mockRestore();
  });

  it('setItem 抛异常时 save 返回 false 且不抛出，旧值保持不变', () => {
    window.localStorage.setItem(BACKGROUND_SETTINGS_KEY, 'old-value');
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    let result: boolean | null = null;
    expect(() => {
      result = saveBackgroundSettings({ ...DEFAULT_BACKGROUND_SETTINGS, choice: 'dusk' });
    }).not.toThrow();
    expect(result).toBe(false);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(window.localStorage.getItem(BACKGROUND_SETTINGS_KEY)).toBe('old-value');
  });

  it('localStorage 不可用时 load 返回默认值、save 返回 false', () => {
    vi.stubGlobal('localStorage', undefined);
    try {
      expect(loadBackgroundSettings()).toEqual(DEFAULT_BACKGROUND_SETTINGS);
      expect(saveBackgroundSettings({ ...DEFAULT_BACKGROUND_SETTINGS, choice: 'mist' })).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// 轻量内存 IndexedDB fake
// ---------------------------------------------------------------------------

interface FakeDatabaseState {
  version: number;
  stores: Map<string, Map<string, unknown>>;
}

type FakeHandler = (() => void) | null;

/** 模拟 IDBRequest / IDBOpenDBRequest 的最小事件与结果字段。 */
class FakeRequest {
  result: unknown = undefined;
  error: Error | null = null;
  onsuccess: FakeHandler = null;
  onerror: FakeHandler = null;
  onupgradeneeded: FakeHandler = null;
  onblocked: FakeHandler = null;
  transaction: { abort: () => void } | null = null;
}

class FakeTransaction {
  oncomplete: FakeHandler = null;
  onerror: FakeHandler = null;
  onabort: FakeHandler = null;

  constructor(
    private readonly owner: FakeIndexedDb,
    private readonly data: Map<string, unknown>,
  ) {}

  objectStore(): FakeObjectStore {
    return new FakeObjectStore(this.owner, this, this.data);
  }
}

class FakeObjectStore {
  constructor(
    private readonly owner: FakeIndexedDb,
    private readonly transaction: FakeTransaction,
    private readonly data: Map<string, unknown>,
  ) {}

  private fail(request: FakeRequest): void {
    request.error = new Error('fake IndexedDB 操作失败');
    request.onerror?.();
    this.transaction.onerror?.();
    this.transaction.onabort?.();
  }

  get(key: string): FakeRequest {
    const request = new FakeRequest();
    queueMicrotask(() => {
      if (this.owner.failNextGet) {
        this.owner.failNextGet = false;
        this.fail(request);
        return;
      }
      request.result = this.data.get(key);
      request.onsuccess?.();
      this.transaction.oncomplete?.();
    });
    return request;
  }

  put(value: unknown, key: string): FakeRequest {
    const request = new FakeRequest();
    queueMicrotask(() => {
      if (this.owner.failNextPut) {
        this.owner.failNextPut = false;
        this.fail(request);
        return;
      }
      this.data.set(key, value);
      request.result = key;
      request.onsuccess?.();
      this.transaction.oncomplete?.();
    });
    return request;
  }

  delete(key: string): FakeRequest {
    const request = new FakeRequest();
    queueMicrotask(() => {
      if (this.owner.failNextDelete) {
        this.owner.failNextDelete = false;
        this.fail(request);
        return;
      }
      this.data.delete(key);
      request.result = undefined;
      request.onsuccess?.();
      this.transaction.oncomplete?.();
    });
    return request;
  }
}

class FakeDatabase {
  closed = false;
  readonly objectStoreNames: { contains: (name: string) => boolean };

  constructor(
    private readonly owner: FakeIndexedDb,
    private readonly state: FakeDatabaseState,
    readonly name: string,
    readonly version: number,
  ) {
    this.objectStoreNames = { contains: (storeName) => this.state.stores.has(storeName) };
  }

  createObjectStore(storeName: string): void {
    if (this.state.stores.has(storeName)) throw new Error(`fake store 已存在：${storeName}`);
    this.state.stores.set(storeName, new Map());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.owner.closeCount += 1;
  }

  transaction(storeName: string): FakeTransaction {
    if (this.closed) throw new Error('fake 数据库连接已关闭');
    if (this.owner.failNextTransaction) {
      this.owner.failNextTransaction = false;
      throw new Error('fake 事务创建失败');
    }
    const data = this.state.stores.get(storeName);
    if (data === undefined) throw new Error(`fake store 不存在：${storeName}`);
    return new FakeTransaction(this.owner, data);
  }
}

/**
 * 只实现本模块用到的 IndexedDB 子集：open（version=1，upgradeneeded 建 store）、
 * 单 store 事务的 get / put / delete、事件回调与 close；可注入打开失败、阻塞与各操作失败。
 */
class FakeIndexedDb {
  readonly databases = new Map<string, FakeDatabaseState>();
  openCount = 0;
  closeCount = 0;
  lastOpenedVersion = 0;
  failOpen = false;
  blockOpen = false;
  failNextGet = false;
  failNextPut = false;
  failNextDelete = false;
  failNextTransaction = false;

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }

  open(name: string, version = 1): FakeRequest {
    this.openCount += 1;
    this.lastOpenedVersion = version;
    const request = new FakeRequest();
    queueMicrotask(() => {
      if (this.blockOpen) {
        request.onblocked?.();
        return;
      }
      if (this.failOpen) {
        request.onerror?.();
        return;
      }

      let state = this.databases.get(name);
      const needsUpgrade = state === undefined || state.version < version;
      if (state === undefined) {
        state = { version: 0, stores: new Map<string, Map<string, unknown>>() };
        this.databases.set(name, state);
      }

      const db = new FakeDatabase(this, state, name, version);
      request.result = db;

      let upgradeAborted = false;
      request.transaction = {
        abort: () => {
          upgradeAborted = true;
        },
      };
      if (needsUpgrade) request.onupgradeneeded?.();
      request.transaction = null;
      if (upgradeAborted) {
        request.onerror?.();
        return;
      }
      if (needsUpgrade) state.version = version;
      request.onsuccess?.();
    });
    return request;
  }
}

/** 取 fake 中已初始化的 images store 数据表，便于断言 / 植入损坏记录。 */
function imageStore(fake: FakeIndexedDb): Map<string, unknown> {
  const state = fake.databases.get(BACKGROUND_IMAGE_DB_NAME);
  const store = state?.stores.get(BACKGROUND_IMAGE_STORE_NAME);
  if (store === undefined) throw new Error('测试 fake 中还没有 images store');
  return store;
}

// ---------------------------------------------------------------------------
// IndexedDB 图片存储（内存 fake）
// ---------------------------------------------------------------------------

describe('IndexedDB 图片存储（内存 fake）', () => {
  let fake: FakeIndexedDb;

  beforeEach(() => {
    fake = new FakeIndexedDb();
    vi.stubGlobal('indexedDB', fake.asFactory());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('没有 indexedDB 时 load 返回 null，save / delete reject 中文错误', async () => {
    vi.stubGlobal('indexedDB', undefined);

    await expect(loadBackgroundImage()).resolves.toBeNull();

    const saveError = await captureError(() => saveBackgroundImage(VALID_IMAGE));
    expect(saveError).toBeInstanceOf(Error);
    expect(saveError.message).toMatch(CHINESE);
    expect(saveError.message).toMatch(/不支持保存/);

    const deleteError = await captureError(() => deleteBackgroundImage());
    expect(deleteError).toBeInstanceOf(Error);
    expect(deleteError.message).toMatch(CHINESE);
    expect(deleteError.message).toMatch(/不支持删除/);

    expect(fake.openCount).toBe(0);
  });

  it('save 写入 images/custom，load 读回；每次打开都在操作后 close', async () => {
    await saveBackgroundImage(VALID_IMAGE);

    expect(fake.lastOpenedVersion).toBe(BACKGROUND_IMAGE_DB_VERSION);
    expect(fake.openCount).toBe(1);
    expect(fake.closeCount).toBe(1);
    const state = fake.databases.get(BACKGROUND_IMAGE_DB_NAME);
    expect(state?.version).toBe(1);
    const store = imageStore(fake);
    expect([...store.keys()]).toEqual([BACKGROUND_IMAGE_KEY]);
    expect(store.get(BACKGROUND_IMAGE_KEY)).toEqual(VALID_IMAGE);

    const loaded = await loadBackgroundImage();
    expect(loaded).toEqual(VALID_IMAGE);
    expect(fake.openCount).toBe(2);
    expect(fake.closeCount).toBe(2);
  });

  it('记录缺失时 load 返回 null，并初始化空的 images store', async () => {
    await expect(loadBackgroundImage()).resolves.toBeNull();
    expect(imageStore(fake).size).toBe(0);
    expect(fake.openCount).toBe(1);
    expect(fake.closeCount).toBe(1);
  });

  it('save 只写入 { dataUrl, name } 并清洗文件名，load 时再次清洗', async () => {
    const dirty = {
      dataUrl: VALID_DATA_URL,
      name: 'C:\\Users\\me\\Pictures\\壁纸 01.png',
      extra: '不应写入',
    } as StoredBackgroundImage;
    await saveBackgroundImage(dirty);
    expect(imageStore(fake).get(BACKGROUND_IMAGE_KEY)).toEqual({
      dataUrl: VALID_DATA_URL,
      name: '壁纸 01.png',
    });

    imageStore(fake).set(BACKGROUND_IMAGE_KEY, {
      dataUrl: VALID_DATA_URL,
      name: 'a\u0000b\u0007.png',
    });
    await expect(loadBackgroundImage()).resolves.toEqual({
      dataUrl: VALID_DATA_URL,
      name: 'ab.png',
    });
    expect(fake.closeCount).toBe(fake.openCount);
  });

  it('保留合法 width / height 像素尺寸（供裁剪换算），丢弃非法尺寸与多余字段', async () => {
    const sized = { dataUrl: VALID_DATA_URL, name: 'wall.png', width: 1600, height: 900, extra: 1 };
    await saveBackgroundImage(sized as StoredBackgroundImage);
    expect(imageStore(fake).get(BACKGROUND_IMAGE_KEY)).toEqual({
      dataUrl: VALID_DATA_URL,
      name: 'wall.png',
      width: 1600,
      height: 900,
    });
    await expect(loadBackgroundImage()).resolves.toEqual({
      dataUrl: VALID_DATA_URL,
      name: 'wall.png',
      width: 1600,
      height: 900,
    });

    for (const dims of [
      { width: 0, height: 900 },
      { width: 1600, height: 0 },
      { width: '1600', height: 900 },
      { width: 1600 },
      { width: NaN, height: 900 },
      { width: 1600.5, height: 900 },
      { width: 1600, height: 2_000_000 },
    ]) {
      imageStore(fake).set(BACKGROUND_IMAGE_KEY, { dataUrl: VALID_DATA_URL, name: 'wall.png', ...dims });
      await expect(loadBackgroundImage()).resolves.toEqual({ dataUrl: VALID_DATA_URL, name: 'wall.png' });
    }
  });

  it('记录缺失、结构损坏或 dataUrl 非法时 load 返回 null', async () => {
    const corruptRecords: unknown[] = [
      null,
      'not-a-record',
      42,
      [],
      {},
      { name: '只有名字.png' },
      { dataUrl: VALID_DATA_URL },
      { dataUrl: 'data:image/svg+xml;base64,AAAA', name: 'evil.svg' },
      { dataUrl: 'https://example.com/a.png', name: 'remote.png' },
      { dataUrl: VALID_DATA_URL, name: 123 },
      { dataUrl: `${VALID_DATA_URL}AAAA`, name: 'trailing.png' },
    ];

    await saveBackgroundImage(VALID_IMAGE); // 初始化数据库与 store
    const store = imageStore(fake);
    for (const record of corruptRecords) {
      store.set(BACKGROUND_IMAGE_KEY, record);
      await expect(loadBackgroundImage()).resolves.toBeNull();
    }
    expect(fake.closeCount).toBe(fake.openCount);
  });

  it('delete 移除 custom 记录且幂等；之后 load 返回 null', async () => {
    await saveBackgroundImage(VALID_IMAGE);
    expect(imageStore(fake).has(BACKGROUND_IMAGE_KEY)).toBe(true);

    await expect(deleteBackgroundImage()).resolves.toBeUndefined();
    expect(imageStore(fake).has(BACKGROUND_IMAGE_KEY)).toBe(false);

    await expect(deleteBackgroundImage()).resolves.toBeUndefined();
    expect(fake.openCount).toBe(3);
    expect(fake.closeCount).toBe(3);

    await expect(loadBackgroundImage()).resolves.toBeNull();
    expect(fake.openCount).toBe(4);
    expect(fake.closeCount).toBe(4);
  });

  it('dataUrl 非法时 save reject 中文错误，且不打开数据库', async () => {
    const invalidInputs: unknown[] = [
      { dataUrl: 'data:image/svg+xml;base64,AAAA', name: 'evil.svg' },
      { dataUrl: 'https://example.com/a.png', name: 'remote.png' },
      { dataUrl: `${VALID_DATA_URL}bad`, name: 'bad.png' },
      { dataUrl: '', name: 'empty.png' },
      null,
      'data:image/png;base64,AAAA',
    ];
    for (const candidate of invalidInputs) {
      const error = await captureError(() =>
        saveBackgroundImage(candidate as StoredBackgroundImage),
      );
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(CHINESE);
      expect(error.message).toMatch(/无效/);
    }
    expect(fake.openCount).toBe(0);
    expect(fake.databases.size).toBe(0);
  });

  it('写入失败时 reject 中文错误、关闭连接且不留下记录', async () => {
    fake.failNextPut = true;
    const error = await captureError(() => saveBackgroundImage(VALID_IMAGE));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(CHINESE);
    expect(error.message).toMatch(/保存/);
    expect(fake.openCount).toBe(1);
    expect(fake.closeCount).toBe(1);
    expect(imageStore(fake).has(BACKGROUND_IMAGE_KEY)).toBe(false);
  });

  it('读取失败时 reject 中文错误并关闭连接，已有记录不被破坏', async () => {
    await saveBackgroundImage(VALID_IMAGE);
    fake.failNextGet = true;
    const error = await captureError(() => loadBackgroundImage());
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(CHINESE);
    expect(error.message).toMatch(/读取/);
    expect(fake.openCount).toBe(2);
    expect(fake.closeCount).toBe(2);

    await expect(loadBackgroundImage()).resolves.toEqual(VALID_IMAGE);
    expect(fake.closeCount).toBe(fake.openCount);
  });

  it('删除失败时 reject 中文错误并保留已有记录', async () => {
    await saveBackgroundImage(VALID_IMAGE);
    fake.failNextDelete = true;
    const error = await captureError(() => deleteBackgroundImage());
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(CHINESE);
    expect(error.message).toMatch(/删除/);
    expect(imageStore(fake).has(BACKGROUND_IMAGE_KEY)).toBe(true);
    expect(fake.closeCount).toBe(fake.openCount);
  });

  it('打开数据库失败时 load / save reject 中文错误，无悬挂连接；恢复后可正常读取', async () => {
    fake.failOpen = true;
    const loadError = await captureError(() => loadBackgroundImage());
    expect(loadError).toBeInstanceOf(Error);
    expect(loadError.message).toMatch(CHINESE);
    expect(loadError.message).toMatch(/打开背景图片数据库失败/);

    const saveError = await captureError(() => saveBackgroundImage(VALID_IMAGE));
    expect(saveError).toBeInstanceOf(Error);
    expect(saveError.message).toMatch(CHINESE);
    expect(saveError.message).toMatch(/打开背景图片数据库失败/);

    expect(fake.openCount).toBe(2);
    expect(fake.closeCount).toBe(0);

    fake.failOpen = false;
    await expect(loadBackgroundImage()).resolves.toBeNull();
    expect(fake.openCount).toBe(3);
    expect(fake.closeCount).toBe(1);
  });

  it('打开被阻塞（onblocked）时 reject 中文错误', async () => {
    fake.blockOpen = true;
    const error = await captureError(() => loadBackgroundImage());
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(CHINESE);
    expect(error.message).toMatch(/占用|阻塞/);
    expect(fake.openCount).toBe(1);
    expect(fake.closeCount).toBe(0);
  });

  it('事务创建失败时 reject 中文错误并关闭连接', async () => {
    await saveBackgroundImage(VALID_IMAGE); // 先建库
    fake.failNextTransaction = true;
    const error = await captureError(() => loadBackgroundImage());
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(CHINESE);
    expect(error.message).toMatch(/读取/);
    expect(fake.openCount).toBe(2);
    expect(fake.closeCount).toBe(2);
  });
});
