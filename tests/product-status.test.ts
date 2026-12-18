import { describe, expect, it } from 'vitest';
import type { ProductRecord } from '../contracts/products';
import { productBusy, productStatus } from '../src/services/product-status';

const record = (patch: Partial<ProductRecord> = {}): ProductRecord => ({
  job: {
    id: 'one',
    name: 'one',
    status: 'ready',
    createdAt: '',
    directory: '',
    request: { jobKind: 'prepare' } as ProductRecord['job']['request'],
  },
  manifest: { ready: true, results: [{ id: 'one', status: 'ready', opt: 'one.opt' }] },
  ...patch,
});

describe('product readiness, batch isolation, and freshness', () => {
  it('tracks active queue state cleanly without legacy DCB coupling', () => {
    const running = record({
      job: { ...record().job, status: 'running' },
      manifest: undefined,
    });
    expect(productBusy(running)).toBe(true);
    expect(productStatus(running).type).toBe('info');
  });

  it('surfaces live multi-stage phase title and detail while batch job is running', () => {
    const runningPhase = record({
      job: {
        ...record().job,
        status: 'running',
        request: { jobKind: 'batch_observations', preparePost: true } as ProductRecord['job']['request'],
      },
      progress: {
        phase: {
          stage: 'downloading_products',
          title: '阶段 2/3 · 正在下载并校验多站共用精密产品（4 / 5）',
          detail: '已完成 GCRE_WHU_R_clk:2026-11-28（ok）；多站共用同一份只读产品目录 products/。',
          done: 4,
          total: 5,
        },
        transfers: {},
      },
      manifest: undefined,
    });
    expect(productBusy(runningPhase)).toBe(true);
    expect(productStatus(runningPhase)).toEqual({
      type: 'info',
      title: '阶段 2/3 · 正在下载并校验多站共用精密产品（4 / 5）',
      detail: '已完成 GCRE_WHU_R_clk:2026-11-28（ok）；多站共用同一份只读产品目录 products/。',
    });
  });

  it('reports ready station OPTs as success even when some stations were unpublished', () => {
    const partialWithOpts = record({
      job: {
        ...record().job,
        status: 'incomplete',
        request: { jobKind: 'batch_observations', preparePost: true } as ProductRecord['job']['request'],
      },
      manifest: {
        jobKind: 'batch_observations',
        ready: false,
        counts: { total: 105, ok: 90, failed: 15 },
        results: Array.from({ length: 90 }, (_, i) => ({
          id: `SITE_${i}`,
          status: 'ready',
          opt: `D:/archive/opts/SITE_${i}.opt`,
        })),
      },
    });
    expect(productBusy(partialWithOpts)).toBe(false);
    expect(productStatus(partialWithOpts).type).toBe('success');
    expect(productStatus(partialWithOpts).title).toContain(
      '已生成 90 个测站解算方案（成功下载 90 / 105 站，15 站未发布已跳过）',
    );
  });

  it('reports partial batch completion clearly without discarding succeeded files', () => {
    const partial = record({
      job: {
        ...record().job,
        status: 'incomplete',
        request: { jobKind: 'batch_observations' } as ProductRecord['job']['request'],
      },
      manifest: {
        jobKind: 'batch_observations',
        ready: false,
        counts: { total: 10, ok: 8, failed: 2 },
        results: [],
      },
    });
    expect(productBusy(partial)).toBe(false);
    expect(productStatus(partial).title).toContain('部分完成 · 已成功保存 8 / 10 项');
  });

  it('distinguishes confirmed source-missing items from retryable network errors', () => {
    const missingOnly = record({
      job: {
        ...record().job,
        status: 'incomplete',
        request: { jobKind: 'batch_products' } as ProductRecord['job']['request'],
      },
      manifest: {
        jobKind: 'batch_products',
        ready: false,
        counts: { total: 244, ok: 239, missing: 5, network: 0, failed: 5 },
        results: [],
      },
    });
    expect(productStatus(missingOnly).title).toContain('5 项源端确认未发布');

    const mixed = record({
      job: {
        ...record().job,
        status: 'incomplete',
        request: { jobKind: 'batch_products' } as ProductRecord['job']['request'],
      },
      manifest: {
        jobKind: 'batch_products',
        ready: false,
        counts: { total: 100, ok: 90, missing: 4, network: 6, failed: 10 },
        results: [],
      },
    });
    expect(productStatus(mixed).title).toContain('源端无数据 4 · 网络/限流 6');
  });

  it('reports full batch product completion as success', () => {
    const batchOk = record({
      job: {
        ...record().job,
        status: 'ready',
        request: { jobKind: 'batch_products' } as ProductRecord['job']['request'],
      },
      manifest: {
        jobKind: 'batch_products',
        ready: true,
        counts: { total: 6, ok: 6, failed: 0 },
        results: [],
      },
    });
    expect(productStatus(batchOk).type).toBe('success');
    expect(productStatus(batchOk).title).toContain('批量下载全部完成');
  });

  it('does not call valid but unconfirmed antenna current', () => {
    const antenna = { frame: 'IGS20', sha256: 'abc', versionChecked: false, explicit: false };
    expect(productStatus(record({ progress: { transfers: { atx: { id: 'atx', status: 'ok', antenna } } } })).type).toBe(
      'warning',
    );
  });

  it('does not claim readiness without a generated OPT in prepare mode', () => {
    expect(productStatus(record({ manifest: { ready: false, results: [] } })).title).toBe('尚无可用配置');
  });
});
