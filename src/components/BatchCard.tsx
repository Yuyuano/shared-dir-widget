/** 批量变更：紧凑汇总行，默认折叠，展开只渲染样本前 20 条。 */
import { memo, useState } from 'react';
import { formatClock, formatCount, formatSize } from '../lib/format';
import type { BatchSummary } from '../lib/reducer';
import { ChevronDownIcon, ChevronRightIcon, FolderIcon, FileIcon } from './icons';

export interface BatchCardProps {
  batch: BatchSummary;
  receivedAt: number;
}

export const BatchCard = memo(function BatchCard({ batch, receivedAt }: BatchCardProps) {
  const [expanded, setExpanded] = useState(false);
  // 后端 sample 最多 20 条，这里再截一次，避免契约漂移导致 DOM 膨胀
  const sample = batch.sample.slice(0, 20);
  const remaining = Math.max(0, batch.count - sample.length);
  const title = batch.huge ? '大规模写入' : '批量变更';

  return (
    <article
      className={`batch-card${batch.huge ? ' batch-card--huge' : ''}`}
      aria-label={`${title} ${formatCount(batch.count)} 项`}
    >
      <button
        type="button"
        className="batch-card__head"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-label={expanded ? '收起样本' : '展开样本'}
      >
        <span className="batch-card__chevron" aria-hidden="true">
          {expanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        </span>
        <span className={`badge ${batch.huge ? 'badge--huge' : 'badge--batch'}`}>{title}</span>
        <span className="batch-card__count">{formatCount(batch.count)} 项</span>
        <span className="batch-card__spacer" />
        <time className="batch-card__time" dateTime={new Date(receivedAt).toISOString()}>
          {formatClock(receivedAt)}
        </time>
      </button>
      {expanded ? (
        <div className="batch-card__body">
          <ul className="batch-card__list">
            {sample.map((file, index) => (
              <li className="batch-card__item" key={`${file.path}#${index}`}>
                <span className="batch-card__icon" aria-hidden="true">
                  {file.isDir ? <FolderIcon size={11} /> : <FileIcon size={11} />}
                </span>
                <span className="batch-card__path" title={file.path}>
                  {file.path}
                </span>
                <span className="batch-card__size">{file.isDir ? '文件夹' : formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
          {remaining > 0 ? (
            <p className="batch-card__more">还有 {formatCount(remaining)} 项未展示</p>
          ) : null}
        </div>
      ) : (
        <p className="batch-card__hint">
          共 {formatCount(batch.count)} 项变更，样本 {sample.length} 条
        </p>
      )}
    </article>
  );
});
