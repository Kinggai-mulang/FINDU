import { useRef, useState } from 'react';
import { Segmented, Tooltip } from 'antd';
import type {
  DomainTier,
  DynamicsTier,
  EnvironmentTier,
  HubSolverMode,
  ObsQualityTier,
  SolverPModeCode,
} from '../../contracts';
import {
  AR_MODES,
  POST_SOLVER_MODES,
  SOLVER_MODES,
  SOLVER_TIER_DIMENSIONS,
  type SolverTiersValue,
} from '../services/solver-meta';
import { SATELLITE_SYSTEM_REGISTRY, formatSatSysLetters, formatSatSysOpt, parseSatSys } from '../services/satellites';

export function SolverModePicker({
  value,
  onChange,
  includeRecord = false,
  disabled = false,
  useHubNames = false,
  size = 'middle',
}: {
  value: string;
  onChange: (next: string) => void;
  includeRecord?: boolean;
  disabled?: boolean;
  /** When true, value & onChange use HubSolverMode strings ('SPP'|'PPP'|'PPP-RTK'|'RTD'|'RTK'); otherwise PMode codes ('0'..'6'). */
  useHubNames?: boolean;
  size?: 'small' | 'middle';
}) {
  const modes = includeRecord ? SOLVER_MODES : POST_SOLVER_MODES;
  const normalizedVal = useHubNames && value === 'PPP-AR' ? 'PPP' : value;
  return (
    <div className={`solver-mode-bar ${size === 'small' ? 'compact' : ''}`} role="radiogroup" aria-label="解算模式">
      {modes.map((m) => {
        const key = useHubNames ? m.hubMode : m.code;
        const active = normalizedVal === key;
        const isDisabled = disabled || Boolean(m.disabled);
        const btn = (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={isDisabled}
            className={`solver-mode-pill ${active ? 'active' : ''} ${m.disabled ? 'unsupported' : ''}`}
            onClick={() => {
              if (!isDisabled) onChange(key);
            }}
          >
            <span>{m.label}</span>
            {m.disabled && <em>{m.disabledReason ?? '暂不支持'}</em>}
          </button>
        );
        return (
          <Tooltip key={key} title={m.disabled ? `${m.label}：${m.shortDesc}` : m.shortDesc}>
            {btn}
          </Tooltip>
        );
      })}
    </div>
  );
}

export function SatSysPicker({
  value,
  onChange,
  format = 'opt',
  disabled = false,
}: {
  value?: string;
  onChange: (next: string) => void;
  /** 'opt' emits 'SYSGPS|SYSGAL|SYSBDS|SYSQZS'; 'letters' emits 'G,E,C,J'. */
  format?: 'opt' | 'letters';
  disabled?: boolean;
}) {
  const selected = new Set(parseSatSys(value));
  const toggle = (key: string) => {
    if (disabled) return;
    const next = new Set(selected);
    if (next.has(key as never)) {
      if (next.size <= 1) return;
      next.delete(key as never);
    } else {
      next.add(key as never);
    }
    const list = [...next];
    onChange(format === 'letters' ? formatSatSysLetters(list) : formatSatSysOpt(list));
  };

  return (
    <div className="sat-sys-chips" role="group" aria-label="卫星系统">
      {SATELLITE_SYSTEM_REGISTRY.map((sys) => {
        const active = sys.engineSupported && selected.has(sys.key);
        const chipDisabled = disabled || !sys.engineSupported;
        return (
          <Tooltip
            key={sys.key}
            title={sys.engineSupported ? `${sys.label} (${sys.letter})` : (sys.note ?? '暂未启用')}
          >
            <button
              type="button"
              disabled={chipDisabled}
              className={`sat-sys-chip ${active ? 'active' : ''} ${!sys.engineSupported ? 'reserved' : ''}`}
              style={active ? { borderColor: sys.color, background: `${sys.color}22`, color: '#f2f7ff' } : undefined}
              onClick={() => toggle(sys.key)}
            >
              <i className="sat-sys-dot" style={{ background: sys.color, opacity: sys.engineSupported ? 1 : 0.45 }} />
              <span>{sys.label}</span>
              {!sys.engineSupported && <em>预留</em>}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function ArModePicker({
  value,
  onChange,
  disabled = false,
  disabledReason,
  size = 'middle',
}: {
  value?: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  disabledReason?: string;
  size?: 'small' | 'middle';
}) {
  const effective = disabled ? '0' : value || '2';
  const control = (
    <Segmented
      size={size}
      block
      disabled={disabled}
      aria-label="模糊度固定模式"
      value={effective}
      onChange={(v) => onChange(String(v))}
      options={AR_MODES.map((m) => ({ value: m.value, label: m.short }))}
    />
  );
  return disabled && disabledReason ? <Tooltip title={disabledReason}>{control}</Tooltip> : control;
}

export function SolverTierSliders({
  value,
  onChange,
  disabled = false,
  compact = false,
}: {
  value: SolverTiersValue;
  onChange: (patch: Partial<SolverTiersValue>) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const trackRefs = useRef<Record<string, HTMLDivElement | null>>({});

  return (
    <div className={`solver-tier-grid ${compact ? 'compact' : ''}`} aria-label="四维解算档位">
      {SOLVER_TIER_DIMENSIONS.map((dim) => {
        const current = value[dim.key] ?? dim.defaultValue;
        const activeIdx = Math.max(
          0,
          dim.stops.findIndex((s) => s.value === current),
        );
        const maxIdx = dim.stops.length - 1;
        const pct = maxIdx > 0 ? (activeIdx / maxIdx) * 100 : 0;
        const currentStop = dim.stops[activeIdx] ?? dim.stops[0];

        const handlePick = (stopValue: string) => {
          if (disabled) return;
          if (dim.key === 'obsQuality') onChange({ obsQuality: stopValue as ObsQualityTier });
          else if (dim.key === 'dynamics') onChange({ dynamics: stopValue as DynamicsTier });
          else if (dim.key === 'domain') onChange({ domain: stopValue as DomainTier });
          else onChange({ environment: stopValue as EnvironmentTier });
        };

        const pickFromClientX = (clientX: number) => {
          const el = trackRefs.current[dim.key];
          if (!el || maxIdx <= 0) return;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
          const idx = Math.round(ratio * maxIdx);
          const stop = dim.stops[idx];
          if (stop && stop.value !== current) handlePick(stop.value);
        };

        const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
          if (disabled || e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDraggingKey(dim.key);
          pickFromClientX(e.clientX);
        };

        const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
          if (disabled || draggingKey !== dim.key) return;
          pickFromClientX(e.clientX);
        };

        const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
          if (draggingKey !== dim.key) return;
          setDraggingKey(null);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        };

        return (
          <div key={dim.key} className={`solver-tier-row ${disabled ? 'is-disabled' : ''}`}>
            <div className="solver-tier-head">
              <span className="solver-tier-label">{dim.label}</span>
              <Tooltip title={currentStop?.hint}>
                <span className={`solver-tier-current ${current === dim.defaultValue ? 'is-default' : ''}`}>
                  {currentStop?.label ?? '默认'}
                </span>
              </Tooltip>
            </div>
            <div
              ref={(el) => {
                trackRefs.current[dim.key] = el;
              }}
              className={`solver-tier-track-wrap ${draggingKey === dim.key ? 'is-dragging' : ''}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
            >
              <div className="solver-tier-rail">
                <div className="solver-tier-rail-fill" style={{ width: `${pct}%` }} />
              </div>
              <input
                type="range"
                className="solver-tier-range"
                aria-label={dim.label}
                min={0}
                max={maxIdx}
                step={1}
                disabled={disabled}
                value={activeIdx}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  const stop = dim.stops[idx];
                  if (stop) handlePick(stop.value);
                }}
              />
              <div className="solver-tier-stops">
                {dim.stops.map((stop, idx) => {
                  const isActive = idx === activeIdx;
                  const isDefault = stop.value === dim.defaultValue;
                  const leftPct = maxIdx > 0 ? (idx / maxIdx) * 100 : 0;
                  return (
                    <Tooltip key={stop.value} title={stop.hint}>
                      <button
                        type="button"
                        tabIndex={-1}
                        disabled={disabled}
                        className={`solver-tier-stop ${isActive ? 'active' : ''} ${isDefault ? 'is-default' : ''}`}
                        style={{ left: `${leftPct}%` }}
                      >
                        <i />
                        <span>{stop.label}</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export type { HubSolverMode, SolverPModeCode };
