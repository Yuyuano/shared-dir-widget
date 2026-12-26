/** 配置校验表驱动测试：与 Rust ScanConfig::validate 保持一致的边界。 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_CONFIG } from './events';
import {
  draftFromConfig,
  isAbsoluteWindowsPath,
  isNestedRoot,
  normalizeRootInput,
  requiresRestart,
  sameRootSet,
  validateDraft,
  type ConfigDraft,
} from './config';

const ROOT = '\\\\server\\share';

function makeDraft(overrides: Partial<ConfigDraft> = {}): ConfigDraft {
  return { ...draftFromConfig({ ...DEFAULT_SCAN_CONFIG, roots: [ROOT] }), ...overrides };
}

describe('config：路径规范化与嵌套判断', () => {
  it.each([
    { input: '\\\\server\\share\\', expected: '\\\\server\\share' },
    { input: '  //server/share  ', expected: '\\\\server\\share' },
    { input: '\\\\?\\UNC\\server\\share', expected: '\\\\server\\share' },
    { input: '\\\\?\\C:\\data', expected: 'C:\\data' },
    { input: 'C:', expected: 'C:\\' },
  ])('normalizeRootInput($input) = $expected', ({ input, expected }) => {
    expect(normalizeRootInput(input)).toBe(expected);
  });

  it.each([
    { path: '\\\\server\\share', absolute: true },
    { path: 'C:\\data', absolute: true },
    { path: 'relative\\path', absolute: false },
    { path: '\\server\\share', absolute: false },
    { path: '', absolute: false },
  ])('isAbsoluteWindowsPath($path) = $absolute', ({ path, absolute }) => {
    expect(isAbsoluteWindowsPath(path)).toBe(absolute);
  });

  it.each([
    { parent: '\\\\server\\share', child: '\\\\server\\share\\sub', nested: true },
    { parent: '\\\\server\\share', child: '\\\\server\\share2\\sub', nested: false },
    { parent: '\\\\server\\share', child: '\\\\server\\share', nested: false },
  ])('isNestedRoot($parent, $child) = $nested', ({ parent, child, nested }) => {
    expect(isNestedRoot(parent, child)).toBe(nested);
  });
});

describe('config：validateDraft 边界', () => {
  const INVALID_CASES: ReadonlyArray<{ name: string; overrides: Partial<ConfigDraft>; field: keyof ConfigDraft }> = [
    { name: '根目录为空', overrides: { roots: [''] }, field: 'roots' },
    { name: '相对路径', overrides: { roots: ['relative\\path'] }, field: 'roots' },
    { name: '设备路径', overrides: { roots: ['\\\\.\\PhysicalDrive0'] }, field: 'roots' },
    {
      name: '嵌套根目录',
      overrides: { roots: ['\\\\server\\share', '\\\\server\\share\\sub'] },
      field: 'roots',
    },
    { name: '全量周期过小', overrides: { pollFullIntervalSecs: '29' }, field: 'pollFullIntervalSecs' },
    { name: '全量周期非整数', overrides: { pollFullIntervalSecs: '300.5' }, field: 'pollFullIntervalSecs' },
    { name: '稳定性次数为 0', overrides: { stabilityChecks: '0' }, field: 'stabilityChecks' },
    { name: '批量阈值过小', overrides: { batchThreshold: '19' }, field: 'batchThreshold' },
    { name: '超大阈值小于批量阈值', overrides: { hugeBatchThreshold: '100' }, field: 'hugeBatchThreshold' },
    { name: '聚合窗口过大', overrides: { emitWindowMs: '5001' }, field: 'emitWindowMs' },
    { name: '单根上限过小', overrides: { maxEntriesPerRoot: '999' }, field: 'maxEntriesPerRoot' },
    { name: '退避序列为空', overrides: { offlineBackoff: '' }, field: 'offlineBackoff' },
    { name: '退避序列递减', overrides: { offlineBackoff: '60,5' }, field: 'offlineBackoff' },
    { name: '退避序列含 0', overrides: { offlineBackoff: '0,5' }, field: 'offlineBackoff' },
  ];

  it.each(INVALID_CASES)('$name 时报错在 $field', ({ overrides, field }) => {
    const result = validateDraft(makeDraft(overrides));
    expect(result.ok).toBe(false);
    expect(result.errors[field]).toBeTruthy();
    expect(result.config).toBeUndefined();
  });

  it('合法草稿规范化根目录、去重并生成配置', () => {
    const result = validateDraft(
      makeDraft({
        roots: ['\\\\server\\share\\', ' //server/share ', '  ', 'C:\\data'],
        offlineBackoff: '5, 10, 20,40,60',
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual({});
    expect(result.config?.roots).toEqual(['\\\\server\\share', 'C:\\data']);
    expect(result.config?.offlineBackoff).toEqual([5, 10, 20, 40, 60]);
  });

  it('默认值透传', () => {
    const result = validateDraft(makeDraft());
    expect(result.config).toMatchObject({
      schemaVersion: DEFAULT_SCAN_CONFIG.schemaVersion,
      pollFullIntervalSecs: DEFAULT_SCAN_CONFIG.pollFullIntervalSecs,
      stabilityChecks: DEFAULT_SCAN_CONFIG.stabilityChecks,
      batchThreshold: DEFAULT_SCAN_CONFIG.batchThreshold,
      hugeBatchThreshold: DEFAULT_SCAN_CONFIG.hugeBatchThreshold,
      emitWindowMs: DEFAULT_SCAN_CONFIG.emitWindowMs,
      maxEntriesPerRoot: DEFAULT_SCAN_CONFIG.maxEntriesPerRoot,
    });
  });
});

describe('config：重启判定', () => {
  it('roots 或 maxEntriesPerRoot 变化才需要重启', () => {
    const base = { ...DEFAULT_SCAN_CONFIG, roots: ['\\\\server\\share'] };
    expect(requiresRestart(base, { ...base, pollFullIntervalSecs: 600 })).toBe(false);
    expect(requiresRestart(base, { ...base, batchThreshold: 500 })).toBe(false);
    expect(requiresRestart(base, { ...base, maxEntriesPerRoot: 1_000_000 })).toBe(true);
    expect(requiresRestart(base, { ...base, roots: ['\\\\server\\other'] })).toBe(true);
    expect(requiresRestart(base, { ...base, roots: ['\\\\SERVER\\SHARE\\'] })).toBe(false);
    expect(requiresRestart(null, base)).toBe(true);
  });

  it('sameRootSet 大小写与尾部分隔符不敏感', () => {
    expect(sameRootSet(['\\\\server\\share'], ['\\\\SERVER\\SHARE\\'])).toBe(true);
    expect(sameRootSet(['\\\\server\\share'], ['\\\\server\\share', 'C:\\data'])).toBe(false);
    expect(sameRootSet([], [])).toBe(true);
  });
});

describe('config：排除规则解析', () => {
  it('按换行与逗号拆分、去空、大小写不敏感去重', () => {
    const result = validateDraft(
      makeDraft({ excludePatterns: '*.tmp, ~$*.docx\n*.TMP\n\n  node_modules\\**  ' }),
    );
    expect(result.ok).toBe(true);
    expect(result.config?.excludePatterns).toEqual([
      '*.tmp',
      '~$*.docx',
      'node_modules\\**',
    ]);
  });

  it('字符类里的逗号不被拆成两条规则', () => {
    const result = validateDraft(makeDraft({ excludePatterns: '[a,b].tmp\n*.log' }));
    expect(result.ok).toBe(true);
    expect(result.config?.excludePatterns).toEqual(['[a,b].tmp', '*.log']);
  });

  it('非法规则（未闭合字符类、过长、过多）被拒绝', () => {
    expect(validateDraft(makeDraft({ excludePatterns: '[unclosed' })).ok).toBe(false);
    expect(validateDraft(makeDraft({ excludePatterns: 'x'.repeat(201) })).ok).toBe(false);
    const tooMany = Array.from({ length: 65 }, (_, index) => `f${index}.tmp`).join('\n');
    expect(validateDraft(makeDraft({ excludePatterns: tooMany })).ok).toBe(false);
  });
});
