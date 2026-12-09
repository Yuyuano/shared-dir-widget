/** 离线恢复分隔线：标记一次 recovered 补报，补报条目会归入同一分组。 */
import { formatClock } from '../lib/format';
import { CheckIcon } from './icons';

export interface RecoveryDividerProps {
  root: string;
  missedCount: number;
  receivedAt: number;
}

export function RecoveryDivider({ root, missedCount, receivedAt }: RecoveryDividerProps) {
  const detail =
    missedCount > 0 ? `错过 ${missedCount} 项变更，已补报` : '未发现遗漏，已完成一致性校验';
  return (
    <div className="recovery-divider" role="separator" aria-label={`离线恢复：${root}，${detail}`}>
      <span className="recovery-divider__line" aria-hidden="true" />
      <span className="recovery-divider__badge" aria-hidden="true">
        <CheckIcon size={11} />
      </span>
      <span className="recovery-divider__text">
        离线恢复 · <span className="recovery-divider__root" title={root}>{root}</span> · {detail}
      </span>
      <time className="recovery-divider__time" dateTime={new Date(receivedAt).toISOString()}>
        {formatClock(receivedAt)}
      </time>
      <span className="recovery-divider__line" aria-hidden="true" />
    </div>
  );
}
