/**
 * 诊断面板：每个共享根的运行状况。
 *
 * 数据来自 `get_status`（后端 `RootStatus`），只在面板打开时轮询，避免常驻 IPC。
 * 用途是让用户自己判断“这个共享是不是在实时监控、下次何时重试、有没有被跳过删除”,
 * 而不是让用户去翻日志。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getStatus,
  probeRoots,
  readableError,
  rescanNow,
  type RootProbe,
  type RootStatus,
  type ScanStatus,
} from '../lib/api';
import { formatClock } from '../lib/format';

/** 面板打开时的状态刷新间隔。 */
const REFRESH_MS = 3_000;

const STATE_LABEL: Record<string, string> = {
  online: '在线',
  offline: '离线',
  indexing: '索引中',
  idle: '空闲',
};

export interface DiagnosticsPanelProps {
  onError: (message: string) => void;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${(ms / 1_000).toFixed(1)} s`;
}

function formatTime(iso: string | null): string {
  if (iso === null) return '—';
  const time = Date.parse(iso);
  return Number.isFinite(time) ? formatClock(time) : '—';
}

export function DiagnosticsPanel({ onError }: DiagnosticsPanelProps) {
  const [status, setStatus] = useState<ScanStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [probes, setProbes] = useState<RootProbe[] | null>(null);
  const [rescanningRoot, setRescanningRoot] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await getStatus();
      if (!mountedRef.current) return;
      setStatus(next);
      setError(null);
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(readableError(caught));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, REFRESH_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const roots = status?.roots ?? [];
  const rootKey = useMemo(() => roots.map((root) => root.root).join('\u0000'), [roots]);

  const runProbe = useCallback(async () => {
    if (roots.length === 0) return;
    setProbing(true);
    try {
      const result = await probeRoots(roots.map((root) => root.root));
      if (!mountedRef.current) return;
      setProbes(result);
    } catch (caught) {
      if (mountedRef.current) onError(readableError(caught));
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  }, [onError, rootKey, roots]);

  const rescanRoot = useCallback(
    async (root: RootStatus) => {
      setRescanningRoot(root.root);
      try {
        await rescanNow(root.root);
      } catch (caught) {
        onError(readableError(caught));
      } finally {
        if (mountedRef.current) setRescanningRoot(null);
      }
    },
    [onError],
  );

  if (loading && status === null) {
    return (
      <section className="diagnostics" aria-label="诊断">
        <p className="diagnostics__empty">正在读取状态…</p>
      </section>
    );
  }

  if (status === null) {
    return (
      <section className="diagnostics" aria-label="诊断">
        <p className="field__error" role="alert">
          {error ?? '尚未读取到状态，请点击刷新重试。'}
        </p>
      </section>
    );
  }

  const pendingDropped = roots.reduce((total, root) => Math.max(total, root.pendingDropped), 0);

  return (
    <section className="diagnostics" aria-label="诊断">
      <div className="diagnostics__head">
        <div>
          <h3 className="diagnostics__title">共享根状态</h3>
          <p className="diagnostics__hint">
            只读诊断信息：信号模式、最近校验、跳过的删除判定与错误计数。
          </p>
        </div>
        <div className="diagnostics__actions">
          <button
            type="button"
            className="btn btn--tiny"
            onClick={() => void runProbe()}
            disabled={probing || roots.length === 0}
          >
            {probing ? '检测中…' : '检测可达性'}
          </button>
          <button type="button" className="btn btn--tiny" onClick={() => void refresh()}>
            刷新
          </button>
        </div>
      </div>

      {error !== null ? (
        <p className="field__error" role="alert">
          {error}
        </p>
      ) : null}

      {status.historyError !== null && status.historyError !== undefined ? (
        <p className="field__error" role="alert">
          变更历史：{status.historyError}
        </p>
      ) : null}

      {pendingDropped > 0 ? (
        <p className="diagnostics__root-detail is-warn">
          Pending 淘汰（全引擎累计）：{pendingDropped}
        </p>
      ) : null}

      {probes !== null ? (
        <ul className="diagnostics__probes" aria-label="可达性检测结果">
          {probes.map((probe) => (
            <li
              key={probe.root}
              className={`diagnostics__probe${probe.ok ? ' is-ok' : ' is-bad'}`}
              title={probe.detail}
            >
              <span aria-hidden="true">{probe.ok ? '✓' : '✕'}</span>
              <span className="diagnostics__probe-path">{probe.root}</span>
              <span className="diagnostics__probe-detail">{probe.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {roots.length === 0 ? (
        <p className="diagnostics__empty">尚未配置共享目录。</p>
      ) : (
        <ul className="diagnostics__list">
          {roots.map((root) => (
            <li key={root.root} className="diagnostics__root">
              <div className="diagnostics__root-head">
                <span className={`statusbar__dot statusbar__dot--${root.state}`} aria-hidden="true" />
                <span className="diagnostics__root-path" title={root.root}>
                  {root.root}
                </span>
                <span className="diagnostics__root-state">{STATE_LABEL[root.state] ?? root.state}</span>
                <button
                  type="button"
                  className="btn btn--tiny"
                  onClick={() => void rescanRoot(root)}
                  disabled={rescanningRoot === root.root}
                >
                  {rescanningRoot === root.root ? '校验中…' : '校验'}
                </button>
              </div>

              {root.detail !== null ? (
                <p className="diagnostics__root-detail">{root.detail}</p>
              ) : null}

              <dl className="diagnostics__grid">
                <div>
                  <dt>信号</dt>
                  <dd className={root.signalMode === 'pollOnly' ? 'is-warn' : undefined}>
                    {root.signalMode === 'pollOnly' ? '仅轮询（非实时）' : '实时通知'}
                  </dd>
                </div>
                <div>
                  <dt>条目 / 待确认</dt>
                  <dd>
                    {root.totalEntries} / {root.pending}
                  </dd>
                </div>
                <div>
                  <dt>最近校验</dt>
                  <dd>{formatTime(root.lastFullScanAt)}</dd>
                </div>
                <div>
                  <dt>耗时</dt>
                  <dd>{formatDuration(root.lastScanMs)}</dd>
                </div>
                <div>
                  <dt>下次重试</dt>
                  <dd>
                    {root.nextRetrySecs === null ? '—' : `${root.nextRetrySecs} s 后`}
                  </dd>
                </div>
                <div>
                  <dt>跳过删除</dt>
                  <dd>{root.skippedDeletes}</dd>
                </div>
                <div>
                  <dt>读取失败</dt>
                  <dd>{root.readdirFailures}</dd>
                </div>
                <div>
                  <dt>通知异常</dt>
                  <dd>{root.untrustedCount}</dd>
                </div>
                <div>
                  <dt>降级次数</dt>
                  <dd>{root.degradedCount}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
