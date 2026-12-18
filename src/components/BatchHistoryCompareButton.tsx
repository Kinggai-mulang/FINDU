import { useState } from 'react';
import { App, Button, Input, Popover, Space } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import capacity from '../../contracts/capacity.json';
import type { HubBatchHistoryItem } from '../../contracts';
import { workbenchEngine } from '../services/native-engine';
import { isDesktop } from '../services/files';

function utcDateOffset(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export function BatchHistoryCompareButton({
  items,
  onResults,
  size = 'middle',
  label,
}: {
  items: HubBatchHistoryItem[];
  onResults?: (ids: string[]) => void;
  size?: 'small' | 'middle';
  label?: string;
}) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');

  const run = async (sinceDate?: string, untilDate?: string) => {
    if (!isDesktop()) {
      message.info('请使用桌面客户端加载历史解算日志');
      return;
    }
    if (!items.length) {
      message.info('请先勾选至少 1 个测站');
      return;
    }
    setOpen(false);
    setLoading(true);
    try {
      const prepared = await workbenchEngine.prepareHubBatchHistoryLogs(items, sinceDate, untilDate);
      const ids = await workbenchEngine.importResults(prepared.paths);
      if (!ids.length) {
        message.warning('所选历史日志未解析出有效定位历元');
        return;
      }
      const activeIds = ids.slice(0, capacity.comparisonResults);
      const skippedText = prepared.skipped.length ? `（跳过 ${prepared.skipped.length} 个暂无日志测站）` : '';
      if (ids.length > capacity.comparisonResults) {
        message.success(
          `已导入全部 ${ids.length} 站历史日志至结果工作区，默认对比前 ${capacity.comparisonResults} 路，其余可在工作区随时切换${skippedText}`,
        );
      } else {
        message.success(`已载入 ${ids.length} 站历史日志并跳转至分析对比${skippedText}`);
      }
      onResults?.(activeIds);
    } catch (e) {
      message.error(String(e));
    } finally {
      setLoading(false);
    }
  };

  const disabled = !isDesktop() || !items.length || !onResults;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!disabled && !loading) setOpen(next);
      }}
      trigger="click"
      placement="bottomLeft"
      title={`历史对比 · 已选 ${items.length} 站`}
      content={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: 268 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.45 }}>
            各站多天日志将分别按时间合并并全部送入结果工作区，默认对比前 {capacity.comparisonResults} 路。
          </div>
          <Space wrap size={6}>
            <Button size="small" type="primary" onClick={() => void run()}>
              全部历史
            </Button>
            <Button size="small" onClick={() => void run(utcDateOffset(1), undefined)}>
              最近 1 天
            </Button>
            <Button size="small" onClick={() => void run(utcDateOffset(3), undefined)}>
              最近 3 天
            </Button>
            <Button size="small" onClick={() => void run(utcDateOffset(7), undefined)}>
              最近 7 天
            </Button>
          </Space>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              paddingTop: 6,
              borderTop: '1px solid var(--line)',
            }}
          >
            <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>自定义 UTC 日期范围（可选）</span>
            <Space size={6}>
              <Input size="small" placeholder="YYYY-MM-DD" value={since} onChange={(e) => setSince(e.target.value)} />
              <span style={{ color: 'var(--muted)' }}>至</span>
              <Input size="small" placeholder="YYYY-MM-DD" value={until} onChange={(e) => setUntil(e.target.value)} />
            </Space>
            <Button
              size="small"
              block
              disabled={!since.trim() && !until.trim()}
              onClick={() => void run(since.trim() || undefined, until.trim() || undefined)}
            >
              按指定日期范围载入
            </Button>
          </div>
        </div>
      }
    >
      <Button size={size} icon={<HistoryOutlined />} loading={loading} disabled={disabled}>
        {label ?? `历史对比 (${items.length} 站)`}
      </Button>
    </Popover>
  );
}
