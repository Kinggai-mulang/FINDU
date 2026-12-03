import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

await fs.mkdir('runtime/downloads-ui', { recursive: true });
await fs.writeFile(
  'runtime/downloads-ui/index.html',
  `<html><head><meta charset="UTF-8"></head><body><div id="root"></div><script type="module" src="./main.tsx?run=${Date.now()}"></script></body></html>`,
);
await fs.writeFile(
  'runtime/downloads-ui/main.tsx',
  `import React from 'react';import {createRoot} from 'react-dom/client';import {ConfigProvider,App} from 'antd';import DataDownloads from '/src/pages/DataDownloads';import {antdThemeConfig} from '/src/theme';import '/src/styles.css';import '/src/native-styles.css';createRoot(document.getElementById('root')!).render(<ConfigProvider theme={antdThemeConfig}><App><DataDownloads onPrepared={()=>{}}/></App></ConfigProvider>);`,
);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.calls = [];
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke: async (command, args) => {
        window.calls.push({ command, args });
        if (command === 'runtime_paths') return { root: 'D:/test/runtime' };
        if (command === 'validate_input_path') return args.path;
        if (command === 'plugin:dialog|open') return 'D:/local/igs20.atx';
        if (command === 'probe_product_mirrors')
          return {
            checkedAt: '2026-11-30T07:00:00Z',
            proxy: 'http://127.0.0.1:7890',
            mirrors: [
              { host: 'bdspride.com', label: '武大 PRIDE 国内镜像', ok: true, route: 'direct', latencyMs: 260 },
              { host: 'igs.bkg.bund.de', label: '德国 BKG HTTPS 中心', ok: true, route: 'proxy', latencyMs: 410 },
            ],
          };
        if (command === 'product_jobs')
          return [
            {
              job: {
                id: '0',
                name: 'ROVE_ALLOY.rtcm3',
                status: 'ready',
                request: { jobKind: 'prepare', centers: ['WHU'], grade: 'rapid', mode: 'ar', motion: 'static' },
              },
              manifest: { ready: true, results: [{ id: 'one', status: 'ready', opt: 'D:/test/one.opt' }] },
            },
            {
              job: {
                id: '1',
                name: '批量观测 · 5 站 · 2026-11-25 ~ 2026-11-26',
                status: 'incomplete',
                request: {
                  jobKind: 'batch_observations',
                  stations: ['WUH200CHN', 'JFNG00CHN'],
                  obsRate: '30s',
                  startDate: '2026-11-25',
                  endDate: '2026-11-26',
                  centers: ['WHU'],
                  grade: 'rapid',
                  mode: 'ar',
                  motion: 'static',
                },
              },
              manifest: {
                jobKind: 'batch_observations',
                ready: false,
                archiveRoot: 'D:/test/runtime/downloads/1/files',
                counts: { total: 10, ok: 8, failed: 2 },
                results: [],
              },
            },
            {
              job: {
                id: '2',
                name: '批量观测 · 105 站 · 2026-11-28',
                status: 'incomplete',
                request: {
                  jobKind: 'batch_observations',
                  stations: ['WUH200CHN', 'WTZR00DEU'],
                  obsRate: '30s',
                  startDate: '2026-11-28',
                  endDate: '2026-11-28',
                  preparePost: true,
                  centers: ['WHU'],
                  grade: 'rapid',
                  mode: 'ar',
                  motion: 'static',
                },
              },
              manifest: {
                jobKind: 'batch_observations',
                ready: false,
                archiveRoot: 'D:/test/runtime/downloads/2/files',
                obsRoot: 'D:/test/runtime/downloads/2/files/obs',
                sharedProductsRoot: 'D:/test/runtime/downloads/2/files/products',
                optsRoot: 'D:/test/runtime/downloads/2/files/opts',
                sharedProductCount: 5,
                counts: { total: 105, ok: 90, failed: 15 },
                results: Array.from({ length: 70 }, (_, i) => ({
                  id: `S${i}_2026-11-28_WHU_RAPID`,
                  status: 'ready',
                  opt: `D:/test/runtime/downloads/2/files/opts/S${i}.opt`,
                })),
              },
            },
            {
              job: {
                id: '3',
                name: '批量观测 · 20 站 · 2026-11-28',
                status: 'running',
                request: {
                  jobKind: 'batch_observations',
                  stations: ['WUH200CHN'],
                  obsRate: '30s',
                  startDate: '2026-11-28',
                  endDate: '2026-11-28',
                  preparePost: true,
                  centers: ['WHU'],
                  grade: 'rapid',
                  mode: 'ar',
                  motion: 'static',
                },
              },
              plan: {
                jobKind: 'batch_observations',
                tasks: { A: { kind: 'obs', day: '2026-11-28' }, B: { kind: 'obs', day: '2026-11-28' } },
              },
              progress: {
                phase: {
                  stage: 'downloading_products',
                  title: '阶段 2/3 · 正在下载并校验多站共用精密产品（4 / 5）',
                  detail: '星历、天线、轨道、钟差与相位 OSB 全天仅下载一份，供所有测站共享读取…',
                  done: 4,
                  total: 5,
                },
                transfers: { A: { id: 'A', status: 'ok' } },
              },
            },
          ];
        if (command === 'import_opts')
          return args.paths.map((p) => ({ sourcePath: p, name: p.split('/').at(-1), text: 'GNSS_PMode=3;' }));
        if (command.startsWith('plugin:')) return 1;
        return null;
      },
    };
  });
  await page.goto('http://127.0.0.1:1420/runtime/downloads-ui/index.html');
  await page.getByText(/下载与任务目录：D:\/test\/runtime\/downloads/).waitFor();
  await page.getByText(/全局复用缓存：D:\/test\/runtime\/cache\/products/).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'GNSS_DCBFile' }).count(), 0, 'DCB UI must be removed');
  await page.getByText('配置可用', { exact: true }).waitFor();
  await page.getByText('部分完成 · 已成功保存 8 / 10 项', { exact: true }).waitFor();
  await page
    .getByText('已生成 70 个测站解算方案（成功下载 90 / 105 站，15 站未发布已跳过）', { exact: true })
    .waitFor();
  await page.getByText('阶段 2/3 · 正在下载并校验多站共用精密产品（4 / 5）', { exact: true }).waitFor();
  await page.getByText('4 / 5', { exact: true }).waitFor();
  await page.getByText(/共用精密产品：products\/（共 5 份只读共享文件）/).waitFor();
  await page.getByRole('button', { name: '送入后处理 · 70 个方案', exact: true }).click();
  const importCalls = await page.evaluate(() => window.calls.filter((c) => c.command === 'import_opts'));
  assert.equal(importCalls.length, 3, '70 OPTs must be imported in chunks of <= 32');
  assert.deepEqual(
    importCalls.map((c) => c.args.paths.length),
    [32, 32, 6],
  );

  // Mirror probe strip
  await page.getByRole('button', { name: /测试镜像与测速/ }).click();
  await page.getByText(/武大 PRIDE 国内镜像/).waitFor();

  // Mode 1: Prepare by observation
  await page.getByRole('button', { name: '选择 GNSS_ATXFile', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="GNSS_ATXFile"]').value === 'D:/local/igs20.atx',
  );
  await page.getByRole('textbox', { name: '产品下载观测路径', exact: true }).fill('D:/local/obs.rnx');
  await page.getByRole('button', { name: /准备产品并生成 OPT/ }).click();
  const prepared = await page.evaluate(() => window.calls.find((c) => c.command === 'start_product').args.request);
  assert.equal(prepared.jobKind, 'prepare');
  assert.equal(prepared.antennaPath, 'D:/local/igs20.atx');
  await page.screenshot({ path: 'runtime/downloads-ui/mode1-prepare.png', fullPage: true });

  // Mode 2: Batch products (no antenna checkboxes!)
  await page.getByText('批量下载产品（按日期段）').click();
  await page.getByText('SP3 精密轨道').waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'GNSS_ATXFile' }).count(), 0, 'Batch products omits antenna');
  await page.getByRole('button', { name: '开始批量下载产品' }).click();
  const batchProd = await page.evaluate(
    () => window.calls.filter((c) => c.command === 'start_product').at(-1).args.request,
  );
  assert.equal(batchProd.jobKind, 'batch_products');
  assert.ok(batchProd.productTypes.includes('sp3') && batchProd.productTypes.includes('nav'));
  await page.screenshot({ path: 'runtime/downloads-ui/mode2-batch-products.png', fullPage: true });

  // Mode 3: Batch observations with station table (continent + A-Z + coordinates + multi/select-all)
  await page.getByText('批量下载观测数据（勾选测站）').click();
  await page.getByText(/30\.53°N, 114\.36°E/).waitFor();
  await page.getByRole('button', { name: /亚洲 \(/ }).click();
  await page.getByRole('button', { name: /全选当前筛选/ }).click();
  await page.getByText('按首字母 (A–Z) 排列').click();
  await page.getByRole('button', { name: 'W', exact: true }).click();
  await page.getByText('WTZR').waitFor();
  await page.getByRole('button', { name: /开始批量下载观测数据/ }).click();
  const batchObs = await page.evaluate(
    () => window.calls.filter((c) => c.command === 'start_product').at(-1).args.request,
  );
  assert.equal(batchObs.jobKind, 'batch_observations');
  assert.ok(batchObs.stations.includes('WUH200CHN') && batchObs.stations.includes('BJFS00CHN'));
  await page.screenshot({ path: 'runtime/downloads-ui/mode3-batch-obs.png', fullPage: true });

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  console.log('Product downloads UI: 3 modes, mirror speed probe, continent/A-Z station picker, no DCB, zero errors');
} finally {
  await browser.close();
}
