/**
 * 设置面板（挂件内抽屉）。
 *
 * 流程（docs/agent-guides/frontend-ui.md §5、tauri-shell.md §3）：
 * 1. 前端按与 Rust 相同的规则校验；
 * 2. `update_config` 落盘 + 热更新；
 * 3. 若 roots / maxEntriesPerRoot 变化，提示需要重启并自动执行 `stop_scan` → `start_scan(新 roots, 新 config)`；
 * 4. 错误统一归一为可读文案展示，不静默吞错。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { BackgroundController } from '../hooks/useBackground';
import type { NotificationController } from '../hooks/useNotifications';
import {
  clearHistory,
  exportConfig,
  getAutostart,
  importConfig,
  probeRoots,
  readableError,
  setAutostart,
  startScan,
  stopScan,
  updateConfig,
  type RootProbe,
} from '../lib/api';
import {
  draftFromConfig,
  requiresRestart,
  validateDraft,
  type ConfigDraft,
  type ConfigErrors,
  type NumericField,
  type TextField,
} from '../lib/config';
import type { ScanConfig } from '../lib/events';
import { BackgroundSettings } from './BackgroundSettings';

export interface SettingsPanelProps {
  config: ScanConfig;
  background: BackgroundController;
  notifications: NotificationController;
  onClose: () => void;
  onSaved: (config: ScanConfig) => void;
  onError: (message: string) => void;
  /** 清除时间线与历史后的回调（App 负责重置内存时间线）。 */
  onClearedHistory?: () => void;
  /** 来自右键菜单“忽略此类文件”的待追加规则。 */
  pendingExclude?: string | null;
  /** 规则被消费后通知 App 清空。 */
  onConsumePendingExclude?: () => void;
}

interface NumericFieldSpec {
  field: NumericField;
  label: string;
  hint: string;
  restart: boolean;
}

const NUMERIC_FIELDS: ReadonlyArray<NumericFieldSpec> = [
  { field: 'pollFullIntervalSecs', label: '全量校验周期（秒）', hint: '30–86400', restart: false },
  { field: 'stabilityChecks', label: '稳定性判定次数', hint: '1–10，连续稳定才上报', restart: false },
  { field: 'batchThreshold', label: '批量阈值（条）', hint: '20–100000，超过转 batch 事件', restart: false },
  {
    field: 'hugeBatchThreshold',
    label: '超大写入阈值（条）',
    hint: '不小于批量阈值，最大 5000000',
    restart: false,
  },
  { field: 'emitWindowMs', label: '事件聚合窗口（毫秒）', hint: '100–5000', restart: false },
  {
    field: 'maxEntriesPerRoot',
    label: '单根条目上限',
    hint: '1000–5000000，超限停止建树',
    restart: true,
  },
];

export function SettingsPanel({
  config,
  background,
  notifications,
  onClose,
  onSaved,
  onError,
  onClearedHistory,
  pendingExclude,
  onConsumePendingExclude,
}: SettingsPanelProps) {
  const [draft, setDraft] = useState<ConfigDraft>(() => draftFromConfig(config));
  const [errors, setErrors] = useState<ConfigErrors>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [probes, setProbes] = useState<RootProbe[] | null>(null);
  const [probing, setProbing] = useState(false);
  const [autostart, setAutostartState] = useState<boolean | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // 右键菜单“忽略此类文件”：把规则追加进草稿，用户仍可在保存前编辑 / 删除。
  useEffect(() => {
    if (pendingExclude === null || pendingExclude === undefined) return;
    setDraft((current) => {
      const lines = current.excludePatterns
        .split(String.fromCharCode(10))
        .map((line) => line.trim())
        .filter((line) => line !== '');
      if (lines.some((line) => line.toLowerCase() === pendingExclude.toLowerCase())) {
        return current;
      }
      return {
        ...current,
        excludePatterns: [...lines, pendingExclude].join(String.fromCharCode(10)),
      };
    });
    onConsumePendingExclude?.();
  }, [pendingExclude, onConsumePendingExclude]);

  // 打开设置时读取开机自启状态（非 Tauri 预览环境会失败，静默忽略）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const enabled = await getAutostart();
        if (!cancelled) setAutostartState(enabled);
      } catch {
        if (!cancelled) setAutostartState(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const clearError = useCallback((field: keyof ConfigDraft) => {
    setErrors((current) => {
      if (current[field] === undefined) return current;
      const next: ConfigErrors = { ...current };
      delete next[field];
      return next;
    });
  }, []);

  const updateText = useCallback(
    (field: TextField, value: string) => {
      setDraft((current) => {
        const next: ConfigDraft = { ...current };
        next[field] = value;
        return next;
      });
      clearError(field);
    },
    [clearError],
  );

  const setRoot = useCallback(
    (index: number, value: string) => {
      setDraft((current) => ({
        ...current,
        roots: current.roots.map((root, i) => (i === index ? value : root)),
      }));
      clearError('roots');
    },
    [clearError],
  );

  const addRoot = useCallback(() => {
    setDraft((current) => ({ ...current, roots: [...current.roots, ''] }));
  }, []);

  const removeRoot = useCallback(
    (index: number) => {
      setDraft((current) => {
        const roots = current.roots.filter((_, i) => i !== index);
        return { ...current, roots: roots.length > 0 ? roots : [''] };
      });
      clearError('roots');
    },
    [clearError],
  );

  // 实时提示：当前草稿保存后是否需要重启监控
  const pendingRestart = useMemo(() => {
    const result = validateDraft(draft);
    if (!result.ok || result.config === undefined) return false;
    return requiresRestart(config, result.config);
  }, [config, draft]);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setNotice(null);
      setSaveError(null);

      const result = validateDraft(draft);
      if (!result.ok || result.config === undefined) {
        setErrors(result.errors);
        return;
      }
      const next = result.config;
      setErrors({});
      setSaving(true);
      const restart = requiresRestart(config, next);
      try {
        await updateConfig(next);
        if (restart) {
          setNotice('配置已保存；根目录或索引上限已变更，正在重启监控…');
          await stopScan();
          if (next.roots.length > 0) {
            await startScan(next.roots, next);
          }
          setNotice('配置已保存，监控已重启');
        } else {
          setNotice('配置已保存，已热更新');
        }
        onSaved(next);
      } catch (error) {
        const message = readableError(error);
        setSaveError(message);
        onError(message);
      } finally {
        setSaving(false);
      }
    },
    [config, draft, onError, onSaved],
  );

  return (
    <div className="settings" role="dialog" aria-label="设置">
      <div className="settings__head">
        <h2 className="settings__title">设置</h2>
        <button type="button" className="btn btn--tiny" onClick={onClose} aria-label="关闭设置">
          关闭
        </button>
      </div>

      <form
        className="settings__form"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        noValidate
      >
        <BackgroundSettings
          settings={background.settings}
          crop={background.crop}
          customImage={background.customImage}
          busy={background.busy}
          error={background.error}
          onChoice={background.setChoice}
          onBlurChange={background.setBlur}
          onTransparencyChange={background.setTransparency}
          onDimChange={background.setDim}
          onBrightnessChange={background.setBrightness}
          onSaturationChange={background.setSaturation}
          onChooseImage={(file) => {
            void background.applyImageFile(file);
          }}
          onApplyCrop={background.applyCrop}
          onRemoveImage={background.removeImage}
          onReset={background.reset}
          onClearError={background.clearError}
        />

        <fieldset className="field">
          <legend className="field__legend">
            监控根目录
            <span className="tag tag--restart">需重启生效</span>
          </legend>
          <p className="field__hint">
            UNC 形式，例如 \\server\share；尾部分隔符会被自动去掉，多个根不能相互嵌套。
          </p>
          {draft.roots.map((root, index) => (
            <div className="root-row" key={`root-${index}`}>
              <input
                className="input"
                type="text"
                spellCheck={false}
                autoComplete="off"
                value={root}
                placeholder="\\\\server\\share"
                aria-label={`根目录 ${index + 1}`}
                aria-invalid={errors.roots !== undefined}
                onChange={(event) => setRoot(index, event.target.value)}
              />
              <button
                type="button"
                className="btn btn--tiny"
                onClick={() => removeRoot(index)}
                aria-label={`删除根目录 ${index + 1}`}
              >
                删除
              </button>
            </div>
          ))}
          <button type="button" className="btn btn--tiny" onClick={addRoot}>
            添加根目录
          </button>
          <div className="settings__inline">
            <button
              type="button"
              className="btn btn--tiny"
              disabled={probing || draft.roots.every((root) => root.trim() === '')}
              onClick={() => {
                setProbing(true);
                void (async () => {
                  try {
                    const result = await probeRoots(
                      draft.roots.filter((root) => root.trim() !== ''),
                    );
                    setProbes(result);
                  } catch (error) {
                    onError(readableError(error));
                  } finally {
                    setProbing(false);
                  }
                })();
              }}
            >
              {probing ? '检测中…' : '检测共享目录可达性'}
            </button>
          </div>
          {probes !== null ? (
            <ul className="settings__probes" aria-label="可达性检测结果">
              {probes.map((probe) => (
                <li key={probe.root} className={probe.ok ? 'is-ok' : 'is-bad'} title={probe.detail}>
                  {probe.ok ? '✓' : '✕'} {probe.root} — {probe.detail}
                </li>
              ))}
            </ul>
          ) : null}
          {errors.roots !== undefined ? (
            <p className="field__error" role="alert">
              {errors.roots}
            </p>
          ) : null}
        </fieldset>

        <div className="settings__grid">
          {NUMERIC_FIELDS.map(({ field, label, hint, restart }) => (
            <label className="field" key={field} htmlFor={`field-${field}`}>
              <span className="field__label">
                {label}
                {restart ? <span className="tag tag--restart">需重启生效</span> : null}
              </span>
              <input
                id={`field-${field}`}
                className="input"
                type="text"
                inputMode="numeric"
                value={draft[field]}
                aria-invalid={errors[field] !== undefined}
                aria-describedby={`hint-${field}`}
                onChange={(event) => updateText(field, event.target.value)}
              />
              <span className="field__hint" id={`hint-${field}`}>
                {hint}
              </span>
              {errors[field] !== undefined ? (
                <span className="field__error" role="alert">
                  {errors[field]}
                </span>
              ) : null}
            </label>
          ))}

          <label className="field" htmlFor="field-offlineBackoff">
            <span className="field__label">离线退避序列（秒）</span>
            <input
              id="field-offlineBackoff"
              className="input"
              type="text"
              inputMode="numeric"
              value={draft.offlineBackoff}
              placeholder="5,10,20,40,60"
              aria-invalid={errors.offlineBackoff !== undefined}
              aria-describedby="hint-offlineBackoff"
              onChange={(event) => updateText('offlineBackoff', event.target.value)}
            />
            <span className="field__hint" id="hint-offlineBackoff">
              逗号分隔、非递减，每项 1–3600
            </span>
            {errors.offlineBackoff !== undefined ? (
              <span className="field__error" role="alert">
                {errors.offlineBackoff}
              </span>
            ) : null}
          </label>
        </div>

        <fieldset className="field">
          <legend className="field__legend">排除规则</legend>
          <p className="field__hint">
            每行一条 glob（大小写不敏感；也兼容逗号分隔，字符类 `[a,b]` 内不拆），
            命中的条目不进索引、不发提醒。例如 ~$*.docx（Office 临时文件）、*.tmp、
            node_modules\**。
          </p>
          <textarea
            id="field-excludePatterns"
            className="input settings__textarea"
            rows={4}
            spellCheck={false}
            value={draft.excludePatterns}
            placeholder={'~$*\n*.tmp\nnode_modules\\**'}
            aria-invalid={errors.excludePatterns !== undefined}
            onChange={(event) => updateText('excludePatterns', event.target.value)}
          />
          {errors.excludePatterns !== undefined ? (
            <p className="field__error" role="alert">
              {errors.excludePatterns}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="field">
          <legend className="field__legend">提醒方式</legend>
          <label className="settings__check">
            <input
              type="checkbox"
              checked={notifications.settings.enabled}
              onChange={(event) => notifications.setEnabled(event.target.checked)}
            />
            <span>窗口不在前台时发送桌面通知</span>
          </label>
          <div className="settings__checks">
            {(
              [
                ['changes', '新增 / 修改'],
                ['batch', '批量 / 大拷贝'],
                ['status', '离线与恢复'],
              ] as const
            ).map(([key, label]) => (
              <label className="settings__check" key={key}>
                <input
                  type="checkbox"
                  checked={notifications.settings[key]}
                  disabled={!notifications.settings.enabled}
                  onChange={(event) => {
                    const patch: Partial<Record<'changes' | 'batch' | 'status', boolean>> = {
                      [key]: event.target.checked,
                    };
                    notifications.setKinds(patch);
                  }}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
          {notifications.granted === false ? (
            <p className="field__hint">
              系统通知权限未授予；请在 Windows 设置 → 系统 → 通知中允许本应用。
            </p>
          ) : null}
          {notifications.error !== null ? (
            <p className="field__error" role="alert">
              {notifications.error}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="field">
          <legend className="field__legend">启动与数据</legend>
          <label className="settings__check">
            <input
              type="checkbox"
              checked={autostart === true}
              disabled={autostart === null || busyAction === 'autostart'}
              onChange={(event) => {
                const enabled = event.target.checked;
                setBusyAction('autostart');
                void (async () => {
                  try {
                    await setAutostart(enabled);
                    setAutostartState(enabled);
                  } catch (error) {
                    onError(readableError(error));
                  } finally {
                    setBusyAction(null);
                  }
                })();
              }}
            />
            <span>开机自动启动（静默驻留托盘）</span>
          </label>
          <div className="settings__inline">
            <button
              type="button"
              className="btn btn--tiny"
              onClick={() => {
                void (async () => {
                  try {
                    const text = await exportConfig();
                    const blob = new Blob([text], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = 'shareddir-config.json';
                    link.click();
                    // 延迟回收：立即 revoke 可能打断 WebView 尚未开始的下载。
                    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
                    setNotice('配置已导出');
                  } catch (error) {
                    onError(readableError(error));
                  }
                })();
              }}
            >
              导出配置
            </button>
            <button type="button" className="btn btn--tiny" onClick={() => importRef.current?.click()}>
              导入配置
            </button>
            <input
              ref={importRef}
              type="file"
              accept="application/json,.json"
              className="settings__file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file === undefined) return;
                void (async () => {
                  try {
                    const text = await file.text();
                    const imported = await importConfig(text);
                    setDraft(draftFromConfig(imported));
                    setErrors({});
                    setProbes(null);
                    setNotice('配置已导入到草稿，请点击“保存”应用（根目录变化会自动重启监控）');
                  } catch (error) {
                    onError(readableError(error));
                  }
                })();
              }}
            />
            <button
              type="button"
              className="btn btn--tiny"
              disabled={busyAction === 'history'}
              onClick={() => {
                setBusyAction('history');
                void (async () => {
                  try {
                    await clearHistory();
                    onClearedHistory?.();
                    setNotice('变更历史已清除');
                  } catch (error) {
                    onError(readableError(error));
                  } finally {
                    setBusyAction(null);
                  }
                })();
              }}
            >
              清除变更历史
            </button>
          </div>
        </fieldset>

        {pendingRestart ? (
          <p className="feedback feedback--hint" role="status">
            保存后将自动重启监控（stop_scan → start_scan）以应用根目录 / 索引上限变更。
          </p>
        ) : null}
        {saveError !== null ? (
          <p className="feedback feedback--error" role="alert">
            保存失败：{saveError}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="feedback feedback--ok" role="status">
            {notice}
          </p>
        ) : null}

        <div className="settings__actions">
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </div>
  );
}
