import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const folder = 'runtime/product-month';
await fs.mkdir(folder, { recursive: true });
await fs.writeFile(
  `${folder}/index.html`,
  '<html><meta charset="utf-8"><div id="root"></div><script type="module" src="./main.tsx"></script></html>',
);
await fs.writeFile(
  `${folder}/main.tsx`,
  `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {App,ConfigProvider} from 'antd';
import * as echarts from 'echarts/core';import {ProductResults} from '/src/pages/ProductCompare';import {antdThemeConfig} from '/src/theme';
import '/src/styles.css';import '/src/native-styles.css';window.charts=echarts;
const files=await Promise.all(['WHU','CHC','HAS','B2B'].map(async name=>({...((await (await fetch('./after-'+name+'.json')).json())[0]),name})));
function Demo(){const [data,setData]=useState(files);const [key,setKey]=useState(0);
window.makeMonth=(step,products=1)=>{const times=Array.from({length:30*86400/step},(_,i)=>Date.UTC(2026,9,1)+i*step*1000);const source=files[1];
const sats=['G','E','C'].flatMap(sys=>Array.from({length:32},(_,i)=>sys+String(i+1).padStart(2,'0')));
const results=Array.from({length:products},(_,p)=>({...source,name:'Month'+p,epochs:times,stepSeconds:step,availability:[],satellites:sats.map((sat,k)=>{const values=times.map((_,i)=>i===1234 ? 9 : i>=2200&&i<2220 ? null : Math.sin(i/83+k)*0.03+k*0.0001);return {...source.satellites[0],sat,system:sat[0],rSeries:values,aSeries:values,cSeries:values,clockSeries:values};})}));setData(results);setKey(k=>k+1);};
return <div style={{padding:20}}><ProductResults key={key} results={data}/></div>;}
createRoot(document.getElementById('root')!).render(<ConfigProvider theme={antdThemeConfig}><App><Demo/></App></ConfigProvider>);`,
);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const report = { scenarios: [], errors: [] };
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(60000);
  page.on('pageerror', (e) => report.errors.push(e.message));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await page.goto(`http://127.0.0.1:1420/${folder}/index.html`);
  await page.getByRole('tab', { name: '时间序列', exact: true }).click();
  await page.getByText('多星 · 按产品分图', { exact: true }).click();
  const waitChart = async (name) => {
    const el = page.getByRole('img', { name, exact: true });
    await el.scrollIntoViewIfNeeded();
    await page.waitForFunction((label) => {
      const el = document.querySelector('[aria-label="' + label + '"]');
      const chart = el && window.charts.getInstanceByDom(el);
      return (
        chart
          ?.getModel()
          ?.getSeries()
          .some((s) => s.getData().count() > 0) && !el.parentElement.textContent.includes('正在后台准备')
      );
    }, name);
    return el;
  };
  for (const name of ['WHU', 'CHC', 'HAS', 'B2B']) {
    const el = await waitChart(name + ' 多星时间序列');
    const box = await el.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const lines = await el.evaluate((el) =>
      window.charts
        .getInstanceByDom(el)
        .getZr()
        .storage.getDisplayList()
        .filter((s) => s.type === 'ec-polyline' && s.shape.points?.length > 4)
        .map((s) => ({ stroke: s.style.stroke, points: s.shape.points.length, opacity: s.style.opacity })),
    );
    assert.ok(
      lines.length > 5 && lines.every((s) => typeof s.stroke === 'string' && s.stroke !== 'none' && s.opacity === 1),
      JSON.stringify(lines),
    );
    await el.screenshot({ path: folder + '/' + name + '-hover.png' });
  }
  await page.getByRole('tab', { name: '连续性 / 可用性', exact: true }).click();
  await page.getByText('当前窗口每星应有 73', { exact: false }).first().waitFor();
  await page
    .getByRole('img', { name: 'WHU 产品连续性', exact: true })
    .screenshot({ path: folder + '/availability-product.png' });
  await page.getByText('参考时段覆盖率', { exact: true }).click();
  await page
    .getByRole('img', { name: 'WHU 产品连续性', exact: true })
    .screenshot({ path: folder + '/availability-reference.png' });
  for (const [step, products] of [
    [300, 3],
    [30, 1],
  ]) {
    await page.evaluate(([step, products]) => window.makeMonth(step, products), [step, products]);
    await page.getByRole('tab', { name: '时间序列', exact: true }).click();
    const begin = Date.now();
    await page.getByText('多星 · 按产品分图', { exact: true }).click();
    const el = await waitChart('Month0 多星时间序列');
    const counts = await el.evaluate((el) =>
      window.charts
        .getInstanceByDom(el)
        .getModel()
        .getSeries()
        .map((s) => s.getData().count()),
    );
    assert.equal(counts.length, 96);
    assert.ok(counts.reduce((a, b) => a + b, 0) < 180000);
    const ms = Date.now() - begin;
    await el.evaluate((el) =>
      window.charts
        .getInstanceByDom(el)
        .dispatchAction({ type: 'dataZoom', dataZoomId: 'time-inside', start: 10, end: 10.5 }),
    );
    await page.waitForTimeout(500);
    await waitChart('Month0 多星时间序列');
    await page.getByText('全部历元', { exact: true }).click();
    await waitChart('Month0 多星时间序列');
    const state = await page.locator('[role="status"]').allTextContents();
    assert.ok(state.some((s) => s.includes('全部历元')));
    await el.screenshot({ path: folder + '/month-' + step + '-zoom.png' });
    if (step === 300) {
      const fullStart = Date.now();
      await el.evaluate((el) =>
        window.charts
          .getInstanceByDom(el)
          .dispatchAction({ type: 'dataZoom', dataZoomId: 'time-inside', start: 0, end: 100 }),
      );
      await page.waitForTimeout(500);
      await waitChart('Month0 多星时间序列');
      const full = await el.evaluate((el) =>
        window.charts
          .getInstanceByDom(el)
          .getModel()
          .getSeries()
          .reduce((n, s) => n + s.getData().count(), 0),
      );
      assert.equal(full, 8640 * 96);
      report.scenarios.push({ kind: 'month-all', products, step, points: full, ms: Date.now() - fullStart });
    }
    const metrics = await cdp.send('Performance.getMetrics');
    report.scenarios.push({
      kind: 'month-auto',
      products,
      step,
      rawPerProduct: ((30 * 86400) / step) * 96,
      drawn: counts.reduce((a, b) => a + b, 0),
      ms,
      heapMiB: Math.round(metrics.metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1048576),
    });
  }
  assert.deepEqual(report.errors, []);
} finally {
  await fs.writeFile(folder + '/browser-validation.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  await browser.close();
}
