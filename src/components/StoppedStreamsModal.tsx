import { useCallback, useMemo, useRef, useState } from 'react';
import { App, Button, Modal, Space, Tag } from 'antd';
import { CloudServerOutlined } from '@ant-design/icons';
import type { StoppedStreamPromptItem } from '../../contracts';
import { roleNames } from '../pages/realtime/format';
import { workbenchEngine } from '../services/native-engine';

export class StartCancelledError extends Error {
  constructor() {
    super('USER_CANCELLED_START');
    this.name = 'StartCancelledError';
  }
}

interface GroupedStoppedStream {
  streamId: string;
  endpoint: string;
  casterHost: string;
  casterPort: number;
  mountpoint: string;
  roles: string[];
}

function groupStoppedStreams(items: StoppedStreamPromptItem[]): GroupedStoppedStream[] {
  const byEndpoint = new Map<string, GroupedStoppedStream>();
  for (const item of items) {
    const key = item.endpoint.toLowerCase();
    const roleLabel = roleNames[item.role] ?? item.role;
    const existing = byEndpoint.get(key);
    if (existing) {
      if (!existing.roles.includes(roleLabel)) existing.roles.push(roleLabel);
    } else {
      byEndpoint.set(key, {
        streamId: item.streamId,
        endpoint: item.endpoint,
        casterHost: item.casterHost,
        casterPort: item.casterPort,
        mountpoint: item.mountpoint,
        roles: [roleLabel],
      });
    }
  }
  return [...byEndpoint.values()];
}

export interface StoppedStreamsChoice {
  action: 'cancel' | 'solvers-only' | 'start-with-streams';
  streamIds: string[];
}

/**
 * Lightweight confirmation modal shown when starting a solver whose required stream(s) in `StreamPool`
 * are currently `STOPPED`. Preserves strict StreamPool/SolverPool separation: the engine never implicitly
 * dials stopped streams, while the user can explicitly start them in one click or start the solver waiting.
 */
export function useStoppedStreamsPrompt() {
  const { message } = App.useApp();
  const [promptState, setPromptState] = useState<{
    items: GroupedStoppedStream[];
    targetLabel?: string;
    deferred: boolean;
  } | null>(null);
  const [startingStreams, setStartingStreams] = useState(false);
  const resolverRef = useRef<((choice: StoppedStreamsChoice) => void) | null>(null);

  const settle = useCallback((choice: StoppedStreamsChoice) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setStartingStreams(false);
    setPromptState(null);
    resolve?.(choice);
  }, []);

  /**
   * Deferred mode: closes the modal immediately on confirmation and returns `streamIds`
   * so the caller can hand solvers + streams to `launchHubBulk` (solvers-first, streams-second).
   */
  const confirmStoppedStreamsChoice = useCallback(
    (rawItems: StoppedStreamPromptItem[], targetLabel?: string): Promise<StoppedStreamsChoice> => {
      const grouped = groupStoppedStreams(rawItems);
      if (grouped.length === 0) return Promise.resolve({ action: 'solvers-only', streamIds: [] });
      return new Promise<StoppedStreamsChoice>((resolve) => {
        resolverRef.current = resolve;
        setPromptState({ items: grouped, targetLabel, deferred: true });
      });
    },
    [],
  );

  const confirmStoppedStreams = useCallback((rawItems: StoppedStreamPromptItem[], targetLabel?: string) => {
    const grouped = groupStoppedStreams(rawItems);
    if (grouped.length === 0) return Promise.resolve(true);
    return new Promise<StoppedStreamsChoice>((resolve) => {
      resolverRef.current = resolve;
      setPromptState({ items: grouped, targetLabel, deferred: false });
    }).then((c) => c.action !== 'cancel');
  }, []);

  const modalElement = useMemo(() => {
    if (!promptState) return null;
    const { items, targetLabel, deferred } = promptState;
    const streamIds = [...new Set(items.map((i) => i.streamId))];
    return (
      <Modal
        open
        width={540}
        title={
          <Space size={8}>
            <CloudServerOutlined />
            <span>所需数据流尚未开启</span>
          </Space>
        }
        closable={!startingStreams}
        maskClosable={!startingStreams}
        onCancel={() => !startingStreams && settle({ action: 'cancel', streamIds: [] })}
        footer={
          <Space wrap style={{ width: '100%', justifyContent: 'flex-end' }}>
            <Button disabled={startingStreams} onClick={() => settle({ action: 'cancel', streamIds: [] })}>
              取消
            </Button>
            <Button disabled={startingStreams} onClick={() => settle({ action: 'solvers-only', streamIds: [] })}>
              仅启动解算（挂起等待流）
            </Button>
            <Button
              type="primary"
              loading={startingStreams}
              onClick={async () => {
                if (deferred) {
                  settle({ action: 'start-with-streams', streamIds });
                  return;
                }
                setStartingStreams(true);
                try {
                  await workbenchEngine.batchToggleHubStreams(streamIds, true);
                  settle({ action: 'start-with-streams', streamIds });
                } catch (err) {
                  setStartingStreams(false);
                  message.error(String(err));
                }
              }}
            >
              同步开启数据流并启动解算 ({items.length})
            </Button>
          </Space>
        }
      >
        <p style={{ margin: '4px 0 12px', color: 'var(--muted)', lineHeight: 1.55 }}>
          {targetLabel ? `「${targetLabel}」` : '所选解算'}
          依赖以下处于停用状态的数据流。引擎解算池不会越权隐式连接停用流，请选择开启方式：
        </p>
        <div
          style={{
            maxHeight: 240,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            marginBottom: 8,
          }}
        >
          {items.map((item) => (
            <div
              key={item.endpoint}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '8px 10px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'rgba(255, 255, 255, 0.02)',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <strong>{item.mountpoint}</strong>
                  {item.roles.map((r) => (
                    <Tag key={r} color="blue" style={{ margin: 0 }}>
                      {r}
                    </Tag>
                  ))}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {item.casterHost}:{item.casterPort}
                </div>
              </div>
              <Tag>未开启</Tag>
            </div>
          ))}
        </div>
      </Modal>
    );
  }, [message, promptState, settle, startingStreams]);

  return { confirmStoppedStreams, confirmStoppedStreamsChoice, modalElement };
}
