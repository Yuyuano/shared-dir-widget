/**
 * 自定义窗口背景：预设模型、图片校验、设置归一化与本地持久化。
 *
 * 存储分两层：
 * - localStorage 保存外观元数据
 *   `{ version, choice, blur, transparency, dim, brightness, saturation }` 与独立的裁剪选区
 *   （`shareddir.widget.background.crop`），内容损坏或不可用时回退默认值；
 * - IndexedDB 单独保存自定义图片的 data URL（固定 key = `custom`），避免 8 MB 图片撑爆 localStorage。
 *
 * 模块不发起任何网络请求，不记录图片数据与文件名；所有持久化读出的内容都视为不可信输入，
 * 先用纯函数归一化 / 校验再交给 UI。
 */

export const BACKGROUND_PRESET_IDS = ['default', 'mist', 'aurora', 'dusk', 'lake'] as const;
export type BackgroundPresetId = (typeof BACKGROUND_PRESET_IDS)[number];
export type BackgroundChoice = BackgroundPresetId | 'custom';

export interface BackgroundPreset {
  id: BackgroundPresetId;
  label: string;
}

/** 预设背景；`default` 表示不叠加图片，继续使用 Windows Acrylic 默认材质。 */
export const BACKGROUND_PRESETS: readonly BackgroundPreset[] = [
  { id: 'default', label: '默认材质' },
  { id: 'mist', label: '晨雾' },
  { id: 'aurora', label: '极光' },
  { id: 'dusk', label: '暮色' },
  { id: 'lake', label: '湖光' },
];

/** 设置面板可选项：五个内置预设 + 自定义图片。 */
export const BACKGROUND_CHOICES: readonly BackgroundChoice[] = [...BACKGROUND_PRESET_IDS, 'custom'];

export const BACKGROUND_BLUR_MIN = 0;
export const BACKGROUND_BLUR_MAX = 24;
export const BACKGROUND_BLUR_DEFAULT = 0;
export const BACKGROUND_DIM_MIN = 35;
export const BACKGROUND_DIM_MAX = 85;
export const BACKGROUND_DIM_DEFAULT = 55;
export const BACKGROUND_TRANSPARENCY_MIN = 0;
export const BACKGROUND_TRANSPARENCY_MAX = 100;
export const BACKGROUND_TRANSPARENCY_DEFAULT = 0;
export const BACKGROUND_BRIGHTNESS_MIN = 50;
export const BACKGROUND_BRIGHTNESS_MAX = 150;
export const BACKGROUND_BRIGHTNESS_DEFAULT = 100;
export const BACKGROUND_SATURATION_MIN = 0;
export const BACKGROUND_SATURATION_MAX = 200;
export const BACKGROUND_SATURATION_DEFAULT = 100;
export const BACKGROUND_SETTINGS_KEY = 'shareddir.widget.background';
export const BACKGROUND_CROP_KEY = 'shareddir.widget.background.crop';
export const BACKGROUND_IMAGE_DB_NAME = 'shareddir-widget-background';
export const BACKGROUND_IMAGE_STORE_NAME = 'images';
export const BACKGROUND_IMAGE_KEY = 'custom';
export const MAX_BACKGROUND_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB

/** data URL 字符串长度上限（约 12 MB，足以容纳 8 MB 原图的 base64 编码）。 */
export const MAX_BACKGROUND_DATA_URL_LENGTH = 12 * 1024 * 1024;
/** IndexedDB 数据库版本；库结构或 key 变更时递增。 */
export const BACKGROUND_IMAGE_DB_VERSION = 1;

/**
 * 裁剪选区的坐标系：相对原始图片宽高归一化（0–1），与窗口尺寸无关。
 * 大窗与便签各有独立选区；`large === null` 表示整图自动 cover（旧行为）。
 * `noteMode === 'auto'` 保留原来的自动缩小画面；`custom` 时使用 `note` 选区。
 */
export interface CropRect {
  /** 左边缘（0–1，相对图片宽度） */
  x: number;
  /** 上边缘（0–1，相对图片高度） */
  y: number;
  /** 选区宽度（0–1，相对图片宽度） */
  width: number;
  /** 选区高度（0–1，相对图片高度） */
  height: number;
}

export type CropTarget = 'large' | 'note';
export type NoteCropMode = 'auto' | 'custom';

export interface BackgroundCrop {
  /** 大窗裁剪；null 表示整图自动铺满（cover，居中）。 */
  large: CropRect | null;
  /** 便签显示方式：auto = 原来自动缩小画面；custom = 使用 note 选区。 */
  noteMode: NoteCropMode;
  /** 便签选区；noteMode 为 auto 时保留但不参与显示。 */
  note: CropRect | null;
}

export const DEFAULT_BACKGROUND_CROP: BackgroundCrop = {
  large: null,
  noteMode: 'auto',
  note: null,
};

/** 两种窗口形态的逻辑尺寸比（与 Rust `WindowMode::size()` 的 760×560 / 340×430 保持一致）。 */
export const CROP_TARGET_ASPECT: Readonly<Record<CropTarget, number>> = {
  large: 760 / 560,
  note: 340 / 430,
};

/**
 * 归一化选区“较长一边”的最小跨度；拖动或键盘缩放不会把选区缩成不可操作的点。
 * 不能要求两个归一化轴都 ≥ 该值：极端宽高比图片（如 4000×200 全景）上按窗口比例
 * 得到的合法选区，其短轴归一化值必然小于 0.05。因此只约束 max(width, height)。
 */
export const MIN_CROP_SPAN = 0.05;

export type CropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface BackgroundSettings {
  version: 1;
  choice: BackgroundChoice;
  blur: number;
  /** 透明度百分比（0–100）：数值越高背景越透明，100 = 完全透出默认材质。 */
  transparency: number;
  dim: number;
  /** 亮度百分比（50–150）：CSS filter brightness = brightness / 100。 */
  brightness: number;
  /** 饱和度百分比（0–200）：CSS filter saturate = saturation / 100。 */
  saturation: number;
}

export const DEFAULT_BACKGROUND_SETTINGS: BackgroundSettings = {
  version: 1,
  choice: 'default',
  blur: BACKGROUND_BLUR_DEFAULT,
  transparency: BACKGROUND_TRANSPARENCY_DEFAULT,
  dim: BACKGROUND_DIM_DEFAULT,
  brightness: BACKGROUND_BRIGHTNESS_DEFAULT,
  saturation: BACKGROUND_SATURATION_DEFAULT,
};

export interface StoredBackgroundImage {
  dataUrl: string;
  name: string;
  /** 原始图片像素尺寸（来自 `<img>` 的 naturalWidth/naturalHeight），用于裁剪比例换算；旧记录可缺省。 */
  width?: number;
  height?: number;
}

const FALLBACK_IMAGE_NAME = '自定义背景';
const MAX_IMAGE_NAME_LENGTH = 80;

const CHOICE_SET: ReadonlySet<string> = new Set<string>(BACKGROUND_CHOICES);

/** 允许的 MIME 白名单；SVG / SVG+XML 不在其中，且会在类型识别阶段单独拒绝。 */
const ALLOWED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/x-ms-bmp',
]);

/** 浏览器无法给出具体 MIME 时的通用二进制类型，按扩展名回退判定。 */
const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/octet-stream',
  'binary/octet-stream',
]);

/** 扩展名（小写、不含点）到标准 MIME 的映射。 */
const EXTENSION_TO_MIME: ReadonlyMap<string, string> = new Map([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['bmp', 'image/bmp'],
]);

const FILE_EMPTY_MESSAGE = '图片文件为空，请重新选择';
const FILE_INVALID_SIZE_MESSAGE = '图片文件大小无效，请重新选择';
const FILE_TOO_LARGE_MESSAGE = '图片大小不能超过 8 MB';
const FILE_SVG_MESSAGE = '不支持 SVG 图片，请选择 JPG、PNG、WebP、GIF 或 BMP 格式';
const FILE_UNSUPPORTED_MESSAGE = '不支持的图片格式，请选择 JPG、PNG、WebP、GIF 或 BMP 格式';
const FILE_CONTENT_INVALID_MESSAGE =
  '图片内容无效或已损坏，请选择 JPG、PNG、WebP、GIF 或 BMP 图片';
// 用 `(?![\s\S])` 而不是 `$` 锚定结尾：JS 的 `$` 会放过末尾换行，严格校验不能接受尾部空白。
const DATA_URL_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}(?![\s\S])/;

type UnknownRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultSettings(): BackgroundSettings {
  // 返回新对象，避免调用方修改共享的默认值。
  return { ...DEFAULT_BACKGROUND_SETTINGS };
}

/** 有限数字先四舍五入再夹到闭区间；非数字（含 NaN / Infinity）回退默认值。 */
function roundAndClamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function isBackgroundChoice(value: unknown): value is BackgroundChoice {
  return typeof value === 'string' && CHOICE_SET.has(value);
}

/**
 * 把任意不可信输入归一化为合法设置：
 * choice 非法回退 default；blur / transparency / dim / brightness / saturation 为有限数字时
 * 四舍五入并夹到各自闭区间，否则回退默认；忽略未知字段。旧记录缺少的新字段自动补默认值。
 */
export function normalizeBackgroundSettings(value: unknown): BackgroundSettings {
  const source: UnknownRecord = isPlainRecord(value) ? value : {};
  const rawChoice = source.choice;
  const choice: BackgroundChoice = isBackgroundChoice(rawChoice)
    ? rawChoice
    : DEFAULT_BACKGROUND_SETTINGS.choice;
  return {
    version: 1,
    choice,
    blur: roundAndClamp(
      source.blur,
      BACKGROUND_BLUR_MIN,
      BACKGROUND_BLUR_MAX,
      BACKGROUND_BLUR_DEFAULT,
    ),
    transparency: roundAndClamp(
      source.transparency,
      BACKGROUND_TRANSPARENCY_MIN,
      BACKGROUND_TRANSPARENCY_MAX,
      BACKGROUND_TRANSPARENCY_DEFAULT,
    ),
    dim: roundAndClamp(
      source.dim,
      BACKGROUND_DIM_MIN,
      BACKGROUND_DIM_MAX,
      BACKGROUND_DIM_DEFAULT,
    ),
    brightness: roundAndClamp(
      source.brightness,
      BACKGROUND_BRIGHTNESS_MIN,
      BACKGROUND_BRIGHTNESS_MAX,
      BACKGROUND_BRIGHTNESS_DEFAULT,
    ),
    saturation: roundAndClamp(
      source.saturation,
      BACKGROUND_SATURATION_MIN,
      BACKGROUND_SATURATION_MAX,
      BACKGROUND_SATURATION_DEFAULT,
    ),
  };
}

function roundCropNumber(value: number): number {
  return Math.round(value * 100_000) / 100_000;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 归一化单个裁剪选区：四项必须是有限数字，宽高为正；越界时夹回图片范围（0–1）。
 * 夹取后宽或高非正、或较长一边仍小于 `MIN_CROP_SPAN` 的退化选区视为无效
 * （返回 null → 回退自动布局）。不要求两轴都达到下限，否则极端宽高比图片的
 * 合法窗口比例选区会被误判。
 */
export function normalizeCropRect(value: unknown): CropRect | null {
  if (!isPlainRecord(value)) return null;
  const { x, y, width, height } = value;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  let nx = roundCropNumber(clampNumber(x, 0, 1));
  let ny = roundCropNumber(clampNumber(y, 0, 1));
  let nw = roundCropNumber(Math.min(width, 1 - nx));
  let nh = roundCropNumber(Math.min(height, 1 - ny));
  // 四舍五入可能把边缘推出 1，再夹一次。
  nw = Math.min(nw, roundCropNumber(1 - nx));
  nh = Math.min(nh, roundCropNumber(1 - ny));
  if (nw <= 0 || nh <= 0 || Math.max(nw, nh) < MIN_CROP_SPAN) return null;
  return { x: nx, y: ny, width: nw, height: nh };
}

/**
 * 归一化裁剪偏好：无效的 large/note 选区回退 null；
 * `custom` 但缺少合法 note 选区时回退 `auto`（不会让便签出现空白取景）。
 */
export function normalizeBackgroundCrop(value: unknown): BackgroundCrop {
  const source: UnknownRecord = isPlainRecord(value) ? value : {};
  const large = normalizeCropRect(source.large);
  const note = normalizeCropRect(source.note);
  const noteMode: NoteCropMode = source.noteMode === 'custom' && note !== null ? 'custom' : 'auto';
  return { large, noteMode, note };
}

/** 解析 localStorage 里的裁剪原文；空值、非法 JSON、非法结构回退默认（整图自动缩放）。 */
export function parseBackgroundCrop(raw: string | null): BackgroundCrop {
  if (typeof raw !== 'string' || raw.trim() === '') return normalizeBackgroundCrop(DEFAULT_BACKGROUND_CROP);
  try {
    return normalizeBackgroundCrop(JSON.parse(raw) as unknown);
  } catch {
    return normalizeBackgroundCrop(DEFAULT_BACKGROUND_CROP);
  }
}

/** 序列化前先归一化，只写入 large / noteMode / note 三个字段。 */
export function serializeBackgroundCrop(crop: BackgroundCrop): string {
  return JSON.stringify(normalizeBackgroundCrop(crop));
}

/** 解析 localStorage 原文；空值、非法 JSON、非对象一律回退默认设置，不抛出。 */
export function parseBackgroundSettings(raw: string | null): BackgroundSettings {
  if (typeof raw !== 'string' || raw.trim() === '') return defaultSettings();
  try {
    return normalizeBackgroundSettings(JSON.parse(raw) as unknown);
  } catch {
    return defaultSettings();
  }
}

/**
 * 序列化前先归一化，保证写入的永远只有
 * version / choice / blur / transparency / dim / brightness / saturation 七个合法字段。
 */
export function serializeBackgroundSettings(settings: BackgroundSettings): string {
  return JSON.stringify(normalizeBackgroundSettings(settings));
}

function normalizeMimeType(type: string): string {
  const withoutParameters = type.split(';')[0] ?? '';
  return withoutParameters.trim().toLowerCase();
}

function extractExtension(name: string): string {
  const baseName = name.split(/[\\/]/).pop() ?? '';
  const trimmed = baseName.trim().toLowerCase();
  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex < 0 || dotIndex === trimmed.length - 1) return '';
  return trimmed.slice(dotIndex + 1);
}

/**
 * 校验用户选择的图片文件；合法返回 null，否则返回可直接展示的中文错误。
 *
 * 规则：非空、≤ 8 MB；MIME 或扩展名属于 JPG / JPEG / PNG / WebP / GIF / BMP；
 * SVG / SVG+XML 以及其它类型一律拒绝。MIME 为空或为通用二进制类型（application/octet-stream）
 * 时按扩展名判定；扩展名或 MIME 任一指向 SVG 都拒绝，避免矢量图绕过白名单。
 */
export function validateBackgroundFile(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (file === null || typeof file !== 'object') return FILE_UNSUPPORTED_MESSAGE;

  const name = typeof file.name === 'string' ? file.name : '';
  const type = typeof file.type === 'string' ? file.type : '';
  const size = file.size;

  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    return FILE_INVALID_SIZE_MESSAGE;
  }
  if (size === 0) return FILE_EMPTY_MESSAGE;
  if (size > MAX_BACKGROUND_IMAGE_BYTES) return FILE_TOO_LARGE_MESSAGE;

  const mime = normalizeMimeType(type);
  const extension = extractExtension(name);

  if (mime.includes('svg') || extension === 'svg' || extension === 'svgz') {
    return FILE_SVG_MESSAGE;
  }

  if (mime === '' || GENERIC_MIME_TYPES.has(mime)) {
    return EXTENSION_TO_MIME.has(extension) ? null : FILE_UNSUPPORTED_MESSAGE;
  }
  return ALLOWED_IMAGE_MIME_TYPES.has(mime) ? null : FILE_UNSUPPORTED_MESSAGE;
}

/**
 * 当前设置是否会渲染出覆盖窗口的 `BackgroundBackdrop` 图层
 * （与 `BackgroundBackdrop` 的提前 return 条件保持一致）。
 */
export function hasVisibleBackdrop(
  settings: BackgroundSettings,
  image: StoredBackgroundImage | null,
): boolean {
  if (settings.choice === 'default' || settings.transparency >= 100) return false;
  if (settings.choice === 'custom') {
    return image !== null && isBackgroundDataUrl(image.dataUrl);
  }
  return true;
}

/**
 * 严格校验背景图片 data URL：
 * 仅接受 `data:image/(png|jpeg|jpg|webp|gif|bmp|x-ms-bmp);base64,<合法 base64>`；
 * 拒绝 SVG、非 base64、带空白 / 非法填充的载荷，字符串长度不超过约 12 MB，
 * 且 base64 解码后的字节数不超过 8 MB 原图上限。
 */
export function isBackgroundDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length > MAX_BACKGROUND_DATA_URL_LENGTH) return false;

  const prefix = 'data:image/';
  if (!value.startsWith(prefix)) return false;
  const headerEnd = value.indexOf(';base64,');
  if (headerEnd < 0) return false;

  const subtype = value.slice(prefix.length, headerEnd);
  if (!ALLOWED_IMAGE_MIME_TYPES.has(`image/${subtype}`)) return false;

  const payload = value.slice(headerEnd + ';base64,'.length);
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  if (!DATA_URL_BASE64_PATTERN.test(payload)) return false;

  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const dataChars = payload.length - padding;
  if (dataChars <= 0) return false;
  // 只有 2 个或 3 个有效字符结尾时才允许补位；dataChars % 4 === 1 不是合法 base64。
  const remainder = dataChars % 4;
  if (remainder === 1) return false;
  if (remainder === 2 && padding !== 2) return false;
  if (remainder === 3 && padding !== 1) return false;
  if (remainder === 0 && padding !== 0) return false;

  const decodedBytes = Math.floor(dataChars / 4) * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
  return decodedBytes <= MAX_BACKGROUND_IMAGE_BYTES;
}

/**
 * 清洗图片展示名：去路径（/、\、Windows 盘符）、去控制字符、trim，最长 80 个字符；
 * 空值或非法值回退为“自定义背景”。清洗结果只用于展示与存储，不作为任何路径使用。
 */
export function sanitizeImageName(value: unknown): string {
  if (typeof value !== 'string') return FALLBACK_IMAGE_NAME;

  // 同时去掉 C0/C1、行分隔符与 Bidi 格式控制字符，避免文件名在 UI 中伪装显示顺序。
  const withoutControls = value.replace(
    /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/g,
    '',
  );
  const segments = withoutControls.split(/[\\/]/);
  const baseName = segments[segments.length - 1] ?? '';
  const withoutDrive = baseName.replace(/^[A-Za-z]:/, '');
  const trimmed = withoutDrive.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return FALLBACK_IMAGE_NAME;

  // 按 Unicode 码点截断，避免把代理对（emoji）切成半个字符。
  const shortened = Array.from(trimmed).slice(0, MAX_IMAGE_NAME_LENGTH).join('').trim();
  return shortened === '' ? FALLBACK_IMAGE_NAME : shortened;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('当前环境不支持读取本地图片'));
      return;
    }
    let reader: FileReader;
    try {
      reader = new FileReader();
    } catch {
      reject(new Error('读取图片失败，请重新选择该图片'));
      return;
    }

    reader.onload = () => {
      const result: unknown = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('读取到的图片数据无效，请重新选择图片'));
        return;
      }
      resolve(result);
    };
    reader.onerror = () => reject(new Error('读取图片失败，请重新选择该图片'));
    reader.onabort = () => reject(new Error('读取图片被中断，请重新选择'));

    try {
      reader.readAsDataURL(blob);
    } catch {
      reject(new Error('读取图片失败，请重新选择该图片'));
    }
  });
}

/** 给 Blob 补上正确的图片 MIME：空 MIME 或通用类型按扩展名推断，其余情况沿用已校验的 MIME。 */
function blobWithResolvedMime(file: File): Blob {
  const mime = normalizeMimeType(file.type);
  const resolved = ALLOWED_IMAGE_MIME_TYPES.has(mime)
    ? mime
    : EXTENSION_TO_MIME.get(extractExtension(file.name));
  if (resolved === undefined) return file;
  if (file.type === resolved) return file;
  // slice 返回同内容的新 Blob，只替换 type，不重新编码字节。
  return file.slice(0, file.size, resolved);
}

/** 解码 data URL 开头的一小段 base64（足以判断文件签名），不解码整张大图。 */
function decodeDataUrlPrefix(dataUrl: string, bytesNeeded: number): Uint8Array | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const payload = dataUrl.slice(comma + 1);
  const chars = Math.min(payload.length, Math.ceil(bytesNeeded / 3) * 4);
  const prefix = payload.slice(0, chars - (chars % 4));
  if (prefix === '') return null;
  try {
    const binary = atob(prefix);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 按文件签名（魔数）确认内容属于允许的位图格式。
 * 挡住“SVG / 任意字节改名成 .png 并声明 image/png”的伪装，也拒绝明显损坏的文件。
 */
function hasSupportedImageSignature(dataUrl: string): boolean {
  const bytes = decodeDataUrlPrefix(dataUrl, 16);
  if (bytes === null) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  // BMP: BM
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  return false;
}

/**
 * 把用户选择的图片读成 data URL。先走 validateBackgroundFile，失败时 reject 中文可读 Error；
 * 读取结果还会再过一遍 isBackgroundDataUrl 与文件签名校验，避免异常 FileReader 结果或
 * 改名伪装的 SVG / 损坏字节进入存储。
 */
export async function readBackgroundImageFile(file: File): Promise<StoredBackgroundImage> {
  const problem = validateBackgroundFile(file);
  if (problem !== null) throw new Error(problem);

  const dataUrl = await readBlobAsDataUrl(blobWithResolvedMime(file));
  if (!isBackgroundDataUrl(dataUrl)) {
    throw new Error('读取到的图片数据无效，请重新选择图片');
  }
  if (!hasSupportedImageSignature(dataUrl)) {
    throw new Error(FILE_CONTENT_INVALID_MESSAGE);
  }
  return { dataUrl, name: sanitizeImageName(file.name) };
}

function getLocalStorage(): Storage | null {
  try {
    const candidate: unknown = globalThis.localStorage;
    if (candidate === null || candidate === undefined) return null;
    return candidate as Storage;
  } catch {
    return null;
  }
}

/** 读取背景元数据；缺省、损坏、localStorage 不可用或 getItem 抛错时回退默认设置。 */
export function loadBackgroundSettings(): BackgroundSettings {
  try {
    const storage = getLocalStorage();
    if (storage === null) return defaultSettings();
    return parseBackgroundSettings(storage.getItem(BACKGROUND_SETTINGS_KEY));
  } catch {
    return defaultSettings();
  }
}

/** 归一化后写入 localStorage；不可用或 setItem 抛错时返回 false，不向上抛出。 */
export function saveBackgroundSettings(settings: BackgroundSettings): boolean {
  try {
    const storage = getLocalStorage();
    if (storage === null) return false;
    storage.setItem(BACKGROUND_SETTINGS_KEY, serializeBackgroundSettings(settings));
    return true;
  } catch {
    return false;
  }
}

/** 读取裁剪偏好；缺省、损坏或 localStorage 不可用时回退整图自动缩放。 */
export function loadBackgroundCrop(): BackgroundCrop {
  try {
    const storage = getLocalStorage();
    if (storage === null) return normalizeBackgroundCrop(DEFAULT_BACKGROUND_CROP);
    return parseBackgroundCrop(storage.getItem(BACKGROUND_CROP_KEY));
  } catch {
    return normalizeBackgroundCrop(DEFAULT_BACKGROUND_CROP);
  }
}

/** 归一化后写入 localStorage；不可用或 setItem 抛错时返回 false。 */
export function saveBackgroundCrop(crop: BackgroundCrop): boolean {
  try {
    const storage = getLocalStorage();
    if (storage === null) return false;
    storage.setItem(BACKGROUND_CROP_KEY, serializeBackgroundCrop(crop));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 裁剪几何（纯函数）
// ---------------------------------------------------------------------------

/** 图片像素尺寸是否可用于裁剪比例换算。 */
export function isValidImageSize(width: unknown, height: unknown): boolean {
  return (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  );
}

function tidyCropRect(rect: CropRect): CropRect {
  const x = roundCropNumber(clampNumber(rect.x, 0, 1));
  const y = roundCropNumber(clampNumber(rect.y, 0, 1));
  return {
    x,
    y,
    width: roundCropNumber(Math.min(Math.max(rect.width, 0), 1 - x)),
    height: roundCropNumber(Math.min(Math.max(rect.height, 0), 1 - y)),
  };
}

/**
 * 整图按目标宽高比居中 `cover` 的选区。旧行为（未裁剪）在便签里就是
 * 这张图对应便签宽高比的居中区域；返回 null 表示参数非法（调用方回退 CSS cover）。
 */
export function cropRectForCover(
  imageWidth: number,
  imageHeight: number,
  targetAspect: number,
): CropRect | null {
  if (!isValidImageSize(imageWidth, imageHeight)) return null;
  if (!(targetAspect > 0 && Number.isFinite(targetAspect))) return null;
  const imageAspect = imageWidth / imageHeight;
  let width = 1;
  let height = 1;
  if (imageAspect > targetAspect) {
    height = 1;
    width = targetAspect / imageAspect;
  } else {
    width = 1;
    height = imageAspect / targetAspect;
  }
  return tidyCropRect({ x: (1 - width) / 2, y: (1 - height) / 2, width, height });
}

/**
 * 在已有选区内做居中 `cover`：保留完整的一边，另一边按目标比例收缩并居中。
 * 用于「便签：自动缩放」——沿用大窗裁剪后的画面，自动缩放到便签窗口比例。
 */
export function coverCropRectWithin(
  rect: CropRect,
  imageWidth: number,
  imageHeight: number,
  targetAspect: number,
): CropRect | null {
  if (!isValidImageSize(imageWidth, imageHeight)) return null;
  if (!(targetAspect > 0 && Number.isFinite(targetAspect))) return null;
  if (!(rect.width > 0 && rect.height > 0)) return null;
  const normalizedAspect = targetAspect / (imageWidth / imageHeight);
  let width: number;
  let height: number;
  if (rect.width / rect.height > normalizedAspect) {
    height = rect.height;
    width = height * normalizedAspect;
  } else {
    width = rect.width;
    height = width / normalizedAspect;
  }
  return tidyCropRect({
    x: rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  });
}

/** 平移选区（dx / dy 为图片归一化坐标增量），自动夹在图片范围内。 */
export function moveCropRect(rect: CropRect, dx: number, dy: number): CropRect {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  return tidyCropRect({
    ...rect,
    x: clampNumber(rect.x + safeDx, 0, Math.max(0, 1 - rect.width)),
    y: clampNumber(rect.y + safeDy, 0, Math.max(0, 1 - rect.height)),
  });
}

/**
 * 拖动边缘 / 角点缩放选区。保持目标宽高比（不拉伸图片）、不小于最小尺寸、不越出图片。
 * dx / dy 是图片归一化坐标增量：向右/向下为正。
 */
export function resizeCropRect(
  rect: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  imageWidth: number,
  imageHeight: number,
  targetAspect: number,
): CropRect {
  if (
    !isValidImageSize(imageWidth, imageHeight) ||
    !(targetAspect > 0 && Number.isFinite(targetAspect))
  ) {
    return { ...rect };
  }
  const normalizedAspect = targetAspect / (imageWidth / imageHeight);
  if (!(normalizedAspect > 0)) return { ...rect };
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  // 只约束较长归一化边 ≥ MIN_CROP_SPAN，兼容极端宽高比图片。
  const minHeight = Math.min(MIN_CROP_SPAN, MIN_CROP_SPAN / normalizedAspect);
  const minWidth = minHeight * normalizedAspect;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;

  const fromCorner = (
    anchorX: number,
    anchorY: number,
    availWidth: number,
    availHeight: number,
    corner: 'se' | 'sw' | 'ne' | 'nw',
  ): CropRect => {
    const horizontalDelta = corner === 'se' || corner === 'ne' ? safeDx : -safeDx;
    const verticalDelta = (corner === 'se' || corner === 'sw' ? safeDy : -safeDy) * normalizedAspect;
    const delta =
      Math.abs(horizontalDelta) >= Math.abs(verticalDelta) ? horizontalDelta : verticalDelta;
    const maxWidth = Math.min(availWidth, availHeight * normalizedAspect);
    const width = clampNumber(rect.width + delta, minWidth, maxWidth);
    const height = width / normalizedAspect;
    return tidyCropRect({
      x: corner === 'sw' || corner === 'nw' ? anchorX - width : anchorX,
      y: corner === 'ne' || corner === 'nw' ? anchorY - height : anchorY,
      width,
      height,
    });
  };

  switch (handle) {
    case 'e':
    case 'w': {
      const maxWidth = handle === 'e' ? 1 - rect.x : right;
      const delta = handle === 'e' ? safeDx : -safeDx;
      let width = clampNumber(rect.width + delta, minWidth, maxWidth);
      let height = width / normalizedAspect;
      const maxHeight = 2 * Math.min(centerY, 1 - centerY);
      if (height > maxHeight) {
        height = Math.max(minHeight, maxHeight);
        width = height * normalizedAspect;
      }
      const x = handle === 'e' ? rect.x : right - width;
      return tidyCropRect({ x, y: centerY - height / 2, width, height });
    }
    case 's':
    case 'n': {
      const maxHeight = handle === 's' ? 1 - rect.y : bottom;
      const delta = handle === 's' ? safeDy : -safeDy;
      let height = clampNumber(rect.height + delta, minHeight, maxHeight);
      let width = height * normalizedAspect;
      const maxWidth = 2 * Math.min(centerX, 1 - centerX);
      if (width > maxWidth) {
        width = Math.max(minWidth, maxWidth);
        height = width / normalizedAspect;
      }
      const y = handle === 's' ? rect.y : bottom - height;
      return tidyCropRect({ x: centerX - width / 2, y, width, height });
    }
    case 'se':
      return fromCorner(rect.x, rect.y, 1 - rect.x, 1 - rect.y, 'se');
    case 'sw':
      return fromCorner(right, rect.y, right, 1 - rect.y, 'sw');
    case 'ne':
      return fromCorner(rect.x, bottom, 1 - rect.x, bottom, 'ne');
    case 'nw':
      return fromCorner(right, bottom, right, bottom, 'nw');
    default:
      return { ...rect };
  }
}

/**
 * 以「在图片上拖出一个矩形」的方式得到目标宽高比的选区：
 * 结果完全落在拖拽框内、居中，宽高比锁定到窗口比例；过长边小于最小尺寸返回 null。
 */
export function cropRectFromDrag(
  start: { x: number; y: number },
  end: { x: number; y: number },
  imageWidth: number,
  imageHeight: number,
  targetAspect: number,
): CropRect | null {
  if (!isValidImageSize(imageWidth, imageHeight)) return null;
  if (!(targetAspect > 0 && Number.isFinite(targetAspect))) return null;
  const sx = clampNumber(Number.isFinite(start.x) ? start.x : 0, 0, 1);
  const sy = clampNumber(Number.isFinite(start.y) ? start.y : 0, 0, 1);
  const ex = clampNumber(Number.isFinite(end.x) ? end.x : 0, 0, 1);
  const ey = clampNumber(Number.isFinite(end.y) ? end.y : 0, 0, 1);
  const dragWidth = Math.abs(ex - sx);
  const dragHeight = Math.abs(ey - sy);
  if (dragWidth <= 0 || dragHeight <= 0) return null;
  const normalizedAspect = targetAspect / (imageWidth / imageHeight);
  let width: number;
  let height: number;
  if (dragWidth / dragHeight > normalizedAspect) {
    height = dragHeight;
    width = height * normalizedAspect;
  } else {
    width = dragWidth;
    height = width / normalizedAspect;
  }
  if (width <= 0 || height <= 0 || Math.max(width, height) < MIN_CROP_SPAN) return null;
  const centerX = (sx + ex) / 2;
  const centerY = (sy + ey) / 2;
  return tidyCropRect({
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
  });
}

/**
 * 某个窗口形态实际使用的裁剪选区：
 * - large：crop.large；null = 整图自动 cover（旧行为）。
 * - note + custom：crop.note。
 * - note + auto：保留原来自动行为。没有大窗裁剪时返回 null（交给 CSS cover 整图）；
 *   有大窗裁剪时取其中的居中 cover（需要图片像素尺寸换算宽高比，缺尺寸回退整图 cover）。
 */
export function cropRectForMode(
  crop: BackgroundCrop | null | undefined,
  target: CropTarget,
  imageWidth?: number | null,
  imageHeight?: number | null,
): CropRect | null {
  const normalized = normalizeBackgroundCrop(crop);
  if (target === 'large') return normalized.large;
  if (normalized.noteMode === 'custom') return normalized.note;
  if (normalized.large === null) return null;
  if (
    typeof imageWidth !== 'number' ||
    typeof imageHeight !== 'number' ||
    !isValidImageSize(imageWidth, imageHeight)
  ) {
    return null;
  }
  return coverCropRectWithin(normalized.large, imageWidth, imageHeight, CROP_TARGET_ASPECT.note);
}

// ---------------------------------------------------------------------------
// IndexedDB 图片存储
// ---------------------------------------------------------------------------

const DB_OPEN_FAILED_MESSAGE = '打开背景图片数据库失败，请稍后重试';
const DB_BLOCKED_MESSAGE = '背景图片数据库被其他窗口占用，请关闭后重试';
const IMAGE_READ_FAILED_MESSAGE = '读取背景图片失败，请稍后重试';
const IMAGE_SAVE_FAILED_MESSAGE = '保存背景图片失败，请稍后重试';
const IMAGE_DELETE_FAILED_MESSAGE = '删除背景图片失败，请稍后重试';
const IMAGE_INVALID_MESSAGE = '背景图片数据无效，请重新选择图片';
const IMAGE_SAVE_UNSUPPORTED_MESSAGE = '当前环境不支持保存背景图片';
const IMAGE_DELETE_UNSUPPORTED_MESSAGE = '当前环境不支持删除背景图片';

/** 预览环境可能没有 indexedDB；访问本身抛错也按“不可用”处理。 */
function getIndexedDbFactory(): IDBFactory | null {
  try {
    const candidate: unknown = globalThis.indexedDB;
    if (candidate === null || candidate === undefined) return null;
    return candidate as IDBFactory;
  } catch {
    return null;
  }
}

/**
 * 每次操作都重新打开数据库，不复用可能已被关闭的连接。
 * 打开成功时 resolve 一个尚未关闭的连接，由调用方在事务结束后 close()；
 * 打开失败、被阻塞一律 reject 中文 Error。
 */
function openBackgroundDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const factory = getIndexedDbFactory();
    if (factory === null) {
      reject(new Error(DB_OPEN_FAILED_MESSAGE));
      return;
    }

    let request: IDBOpenDBRequest;
    try {
      request = factory.open(BACKGROUND_IMAGE_DB_NAME, BACKGROUND_IMAGE_DB_VERSION);
    } catch {
      reject(new Error(DB_OPEN_FAILED_MESSAGE));
      return;
    }

    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    };

    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        const storeNames: unknown = db.objectStoreNames;
        // 首次创建或以后升级版本时保证 images store 存在。
        const hasStore =
          storeNames !== null &&
          storeNames !== undefined &&
          typeof (storeNames as DOMStringList).contains === 'function' &&
          (storeNames as DOMStringList).contains(BACKGROUND_IMAGE_STORE_NAME);
        if (!hasStore) db.createObjectStore(BACKGROUND_IMAGE_STORE_NAME);
      } catch {
        try {
          request.transaction?.abort();
        } catch {
          // 中止失败时由 request.onerror 统一收尾
        }
      }
    };
    request.onblocked = () => fail(DB_BLOCKED_MESSAGE);
    request.onerror = () => fail(DB_OPEN_FAILED_MESSAGE);
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        // onblocked 已 reject；若连接随后才打开，立即关闭，避免泄漏。
        try {
          db.close();
        } catch {
          // 关闭失败无需处理
        }
        return;
      }
      settled = true;
      resolve(db);
    };
  });
}

/**
 * 在单个读写事务中执行 store 操作，并严格等 transaction.oncomplete 后才 resolve：
 * 请求成功只记录结果，事务提交完成才算写入成功；任一环节出错 reject 中文 Error 并关闭连接。
 */
function performImageTransaction<T>(
  mode: IDBTransactionMode,
  operationFailedMessage: string,
  execute: (store: IDBObjectStore) => IDBRequest,
  mapResult: (result: unknown) => T,
): Promise<T> {
  // 打开失败 / 被阻塞时原样透传 openBackgroundDatabase 给出的中文错误。
  return openBackgroundDatabase().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let settled = false;
        let hasResult = false;
        let result: T | undefined;

        const closeDatabase = () => {
          try {
            db.close();
          } catch {
            // 关闭失败不影响本次操作结论
          }
        };
        const fail = (message: string) => {
          if (settled) return;
          settled = true;
          closeDatabase();
          reject(new Error(message));
        };
        const succeed = () => {
          if (settled) return;
          settled = true;
          closeDatabase();
          if (hasResult) resolve(result as T);
          else reject(new Error(operationFailedMessage));
        };

        let transaction: IDBTransaction | null = null;
        try {
          transaction = db.transaction(BACKGROUND_IMAGE_STORE_NAME, mode);
          transaction.oncomplete = () => succeed();
          transaction.onerror = () => fail(operationFailedMessage);
          transaction.onabort = () => fail(operationFailedMessage);

          const store = transaction.objectStore(BACKGROUND_IMAGE_STORE_NAME);
          const request = execute(store);
          request.onsuccess = () => {
            try {
              result = mapResult(request.result);
              hasResult = true;
            } catch {
              hasResult = false;
              fail(operationFailedMessage);
            }
          };
          request.onerror = () => fail(operationFailedMessage);
        } catch {
          try {
            transaction?.abort();
          } catch {
            // 事务可能尚未创建或已结束，忽略
          }
          fail(operationFailedMessage);
        }
      }),
  );
}

/** 校验从 IndexedDB 读出的记录；缺失、结构损坏或 dataUrl 不合法的记录一律视为 null。 */
function parseStoredBackgroundImage(value: unknown): StoredBackgroundImage | null {
  if (!isPlainRecord(value)) return null;
  const { dataUrl, name, width, height } = value;
  if (!isBackgroundDataUrl(dataUrl)) return null;
  if (typeof name !== 'string') return null;
  const image: StoredBackgroundImage = { dataUrl, name: sanitizeImageName(name) };
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= 1_000_000 &&
    height <= 1_000_000
  ) {
    image.width = width;
    image.height = height;
  }
  return image;
}

/**
 * 读取已保存的自定义图片。
 * - 环境没有 indexedDB：resolve(null)，不把预览环境当作错误；
 * - 记录缺失或损坏：resolve(null)；
 * - 真正打开 / 读取失败：reject 中文可读 Error。
 */
export function loadBackgroundImage(): Promise<StoredBackgroundImage | null> {
  if (getIndexedDbFactory() === null) return Promise.resolve(null);
  return performImageTransaction<StoredBackgroundImage | null>(
    'readonly',
    IMAGE_READ_FAILED_MESSAGE,
    (store) => store.get(BACKGROUND_IMAGE_KEY),
    (result) => parseStoredBackgroundImage(result),
  );
}

/**
 * 保存自定义图片（固定 key = `custom`，只写 { dataUrl, name }）。
 * dataUrl 非法、IndexedDB 不可用或写入失败时 reject 中文可读 Error。
 */
export function saveBackgroundImage(image: StoredBackgroundImage): Promise<void> {
  const recordSource: unknown = image;
  const dataUrl: unknown = isPlainRecord(recordSource) ? recordSource.dataUrl : null;
  if (!isBackgroundDataUrl(dataUrl)) return Promise.reject(new Error(IMAGE_INVALID_MESSAGE));
  const rawName: unknown = isPlainRecord(recordSource) ? recordSource.name : undefined;
  const record: StoredBackgroundImage = { dataUrl, name: sanitizeImageName(rawName) };
  if (isPlainRecord(recordSource)) {
    const { width, height } = recordSource;
    if (
      typeof width === 'number' &&
      typeof height === 'number' &&
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      width > 0 &&
      height > 0 &&
      width <= 1_000_000 &&
      height <= 1_000_000
    ) {
      record.width = width;
      record.height = height;
    }
  }

  if (getIndexedDbFactory() === null) return Promise.reject(new Error(IMAGE_SAVE_UNSUPPORTED_MESSAGE));

  return performImageTransaction<void>(
    'readwrite',
    IMAGE_SAVE_FAILED_MESSAGE,
    (store) => store.put(record, BACKGROUND_IMAGE_KEY),
    () => undefined,
  );
}

/**
 * 删除已保存的自定义图片；key 不存在也视为成功（幂等）。
 * IndexedDB 不可用或删除失败时 reject 中文可读 Error。
 */
export function deleteBackgroundImage(): Promise<void> {
  if (getIndexedDbFactory() === null) {
    return Promise.reject(new Error(IMAGE_DELETE_UNSUPPORTED_MESSAGE));
  }
  return performImageTransaction<void>(
    'readwrite',
    IMAGE_DELETE_FAILED_MESSAGE,
    (store) => store.delete(BACKGROUND_IMAGE_KEY),
    () => undefined,
  );
}
