// 真实 Chrome 的离线前端回归：拦截页面资源，不启动服务、不访问实际批次或模型。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchOptions } from '../lib/chrome.mjs';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const startup = source.indexOf('// ---------- 启动 ----------');
assert.ok(startup > 0, '启动标记应存在，测试不能启动真实轮询');
const app = source.slice(0, startup);
let browser;
let page;

before(async () => {
  browser = await chromium.launch(launchOptions());
});
after(async () => {
  await browser?.close();
});
beforeEach(async () => {
  page = await browser.newPage();
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === 'http://labelplus.test' && url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (url.origin === 'http://labelplus.test' && url.pathname === '/app.js') {
      return route.fulfill({ contentType: 'text/javascript', body: app });
    }
    return route.abort();
  });
  await page.goto('http://labelplus.test/');
  await page.evaluate(() => {
    S.me = '我';
    S.cur = {
      id: 'viewer-test',
      source: { link: 'http://labelplus.test/query/101/9', evaluationId: 9 },
      envs: [{ id: 11, name: 'A 环境' }, { id: 22, name: 'B 环境' }],
      items: [1, 2].map((id) => ({
        id, chatId: 100 + id, turn: 1, pos: id, query: `测试问题 ${id}`,
        status: 'done', images: {},
        markdown: id === 1 ? { 11: '**加粗**正文\n\n- 列表项', 22: 'B 环境的正文' } : {},
        manuals: { 我: { gsb: 0 }, 同事: { gsb: 1, note: '初始备注' } },
      })),
    };
    openViewer(1);
  });
});
afterEach(async () => {
  await page?.close();
});

const others = () => page.locator('details').filter({ has: page.locator('summary', { hasText: '其他人也标了' }) });
const isOpen = () => others().evaluate((details) => details.open);
const redraw = (note = '更新后的备注') => page.evaluate((value) => {
  curItem().manuals.同事.note = value;
  renderViewer(false);
}, note);

test('展开后连续刷新仍保持展开，并显示最新标注', async () => {
  assert.equal(await isOpen(), false);
  await others().locator('summary').click();
  assert.equal(await isOpen(), true);
  for (let i = 1; i <= 3; i++) {
    const note = `第 ${i} 次同步`;
    await redraw(note);
    assert.equal(await isOpen(), true);
    assert.ok((await others().textContent()).includes(note));
  }
});

test('主动收起后，刷新不会再次展开', async () => {
  await others().locator('summary').click();
  await redraw();
  await others().locator('summary').click();
  assert.equal(await isOpen(), false);
  await redraw('收起后同步');
  assert.equal(await isOpen(), false);
});

test('切换记录和重新打开查看器时默认收起', async () => {
  await others().locator('summary').click();
  await page.locator('#vNext').click();
  assert.equal(await isOpen(), false);
  await others().locator('summary').click();
  await page.evaluate(() => openViewer(1));
  assert.equal(await isOpen(), false);
});

test('toggle 事件尚未派发时的即时重绘也保留当前状态', async () => {
  const states = await page.evaluate(() => {
    const details = () => [...document.querySelectorAll('details')].find((d) => d.querySelector('summary')?.textContent.includes('其他人也标了'));
    details().open = true;
    renderViewer(false);
    const opened = details().open;
    details().open = false;
    renderViewer(false);
    return [opened, details().open];
  });
  assert.deepEqual(states, [true, false]);
});

test('没有其他人标注时可正常重绘，后续新增标注默认收起', async () => {
  await page.evaluate(() => {
    delete curItem().manuals.同事;
    renderViewer(false);
  });
  assert.equal(await others().count(), 0);
  await page.evaluate(() => {
    curItem().manuals.同事 = { gsb: 1, note: '新标注' };
    renderViewer(false);
  });
  assert.equal(await isOpen(), false);
});

test('回答正文 markdown 展示并可复制', async () => {
  const sec = page.locator('details').filter({ has: page.locator('summary', { hasText: '回答正文' }) });
  assert.equal(await sec.count(), 1);
  const body = await sec.textContent();
  assert.ok(body.includes('加粗'));
  assert.ok(body.includes('列表项'));
  assert.ok(body.includes('B 环境的正文'));
  assert.equal(await sec.locator('[data-copy-md="11"]').count(), 1);
});
