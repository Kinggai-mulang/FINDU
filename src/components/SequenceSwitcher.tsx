import { useEffect } from 'react';
import { Button, Select, Tooltip } from 'antd';
import { LeftOutlined, RightOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';

export function SequenceSwitcher({
  item,
  context,
  options,
  current,
  onChange,
  busy = false,
  prominent = false,
  enableHotkeys = false,
  extra,
}: {
  item: string;
  context: string;
  options: { value: string; label: string }[];
  current: string;
  onChange: (id: string) => void;
  busy?: boolean;
  prominent?: boolean;
  enableHotkeys?: boolean;
  extra?: ReactNode;
}) {
  const index = options.findIndex((option) => option.value === current);
  const previous = index > 0 ? options[index - 1] : undefined;
  const next = index >= 0 && index < options.length - 1 ? options[index + 1] : undefined;

  useEffect(() => {
    if (!enableHotkeys || busy || index < 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (event.key === 'ArrowLeft' && previous) {
        event.preventDefault();
        onChange(previous.value);
      } else if (event.key === 'ArrowRight' && next) {
        event.preventDefault();
        onChange(next.value);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, enableHotkeys, index, next, onChange, previous]);

  if (index < 0) return null;
  const step = item === '结果' ? '项结果' : item;
  const controlSize = prominent ? 'middle' : 'small';
  return (
    <div
      className={`sequence-switcher ${prominent ? 'is-prominent' : ''}`}
      role="group"
      aria-label={`${item}快切`}
      aria-busy={busy}
    >
      {context && (
        <span className="sequence-context" title={context}>
          {context}
        </span>
      )}
      <Tooltip
        title={previous ? `上一${step}：${previous.label}${enableHotkeys ? ' (Alt+←)' : ''}` : `已是第一${step}`}
      >
        <Button
          size={controlSize}
          className="sequence-step-btn"
          aria-label={`上一${step}`}
          icon={<LeftOutlined />}
          disabled={busy || !previous}
          onClick={() => previous && onChange(previous.value)}
        />
      </Tooltip>
      <Select
        size={controlSize}
        className="sequence-select"
        aria-label={`当前${item}`}
        showSearch
        optionFilterProp="label"
        options={options}
        value={current}
        disabled={busy}
        onChange={onChange}
      />
      <Tooltip title={next ? `下一${step}：${next.label}${enableHotkeys ? ' (Alt+→)' : ''}` : `已是最后一${step}`}>
        <Button
          size={controlSize}
          className="sequence-step-btn"
          aria-label={`下一${step}`}
          icon={<RightOutlined />}
          disabled={busy || !next}
          onClick={() => next && onChange(next.value)}
        />
      </Tooltip>
      <span className="sequence-position" aria-live="polite">
        <strong>{index + 1}</strong> / {options.length}
      </span>
      {extra}
    </div>
  );
}
