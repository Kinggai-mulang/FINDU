/**
 * Slim Actionable 4-Step Causal Chain Strip directly beneath the Scalpel Track:
 * [Cut Hit / Top Anomaly] -> [Float/QC] -> [AR / Base] -> [Position / Trajectory].
 * Clicking any node jumps directly to the matching diagnostic lens/drawer.
 */
import { useMemo } from 'react';
import { Tooltip } from 'antd';
import { ArrowRightOutlined } from '@ant-design/icons';
import type { LabTimelineEpoch } from '../../../contracts';
import { buildCausalHeadline, type CausalHeadline, type CausalStep } from '../../lab/causal';

interface CausalStripProps {
  hasReference: boolean;
  activeEpoch?: LabTimelineEpoch;
  compareEpoch?: LabTimelineEpoch;
  activeDetail: Record<string, unknown> | null;
  compareDetail: Record<string, unknown> | null;
  loading?: boolean;
  onStepClick?: (stage: CausalStep['stage'], headline: CausalHeadline) => void;
}

const CLICK_HINTS: Record<CausalStep['stage'], string> = {
  cut: '点击定位异常星或命中的干预规则',
  float: '点击直达当历元观测与残差表',
  ar: '点击直达 AR 视图并展开 PAR 明细',
  position: '点击切换上方波形至误差/轨迹',
};

export default function CausalStrip({
  hasReference,
  activeEpoch,
  compareEpoch,
  activeDetail,
  compareDetail,
  loading,
  onStepClick,
}: CausalStripProps) {
  const causal = useMemo(
    () =>
      buildCausalHeadline({
        activeEpoch,
        compareEpoch,
        activeDetail,
        compareDetail,
        hasReference,
      }),
    [activeEpoch, compareEpoch, activeDetail, compareDetail, hasReference],
  );

  return (
    <div className="lab-causal-card">
      <div className="lab-causal-strip">
        {causal.steps.map((step, i) => (
          <div key={step.stage} className="lab-causal-node-wrap">
            {i > 0 && <ArrowRightOutlined className="lab-causal-arrow" />}
            <Tooltip
              title={`${step.label}：${step.headline}${step.detail ? `（${step.detail}）` : ''} · ${CLICK_HINTS[step.stage]}`}
            >
              <button
                type="button"
                className={`lab-causal-node clickable pol-${step.polarity}`}
                onClick={() => onStepClick?.(step.stage, causal)}
              >
                <span className="lab-causal-stage">{step.label}</span>
                <strong className="lab-causal-text">{step.headline}</strong>
              </button>
            </Tooltip>
          </div>
        ))}
        {loading && <span className="lab-loading-tag">同步切片…</span>}
      </div>
    </div>
  );
}
