// 端到端冒烟：假 labelplus + 假 VLM → 解析链接 → 建批次（拉 2 段对话）→ 无头 Chrome 截图 → 单条评估 → 人工标注 → 导出 Excel / JSONL。
// 导出的 Excel 按图片锚点核对每轮截图是否归到对应行。需要本机装有 Google Chrome。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import * as fake from './fake-labelplus.mjs';
import { chatLink } from '../lib/labelplus.mjs';

// 建批次链接里的 ?qid= 只属于那一条对话，拼到别的 chat_id 上会打不开
assert.equal(chatLink({ link: 'https://x/labelplus/task/chat/query/1/9/0/132?qid=5#a', evaluationId: 9 }, 2), 'http://x/labelplus/task/chat/query/2/9/0/132');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const lp = await fake.start();
const port = 32000 + Math.floor(Math.random() * 1000);
const cfgFile = path.join(os.tmpdir(), `labelplus-smoke-${port}.json`);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'labelplus-profile-'));
// 用临时批次目录，避免和正在运行的服务同时读写真实批次
const batches = fs.mkdtempSync(path.join(os.tmpdir(), 'labelplus-batches-'));
fs.writeFileSync(cfgFile, JSON.stringify({ baseUrl: `http://127.0.0.1:${lp.port}/v1`, apiKey: 'k', model: 'fake-vlm', share: { enabled: true } }));
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), LABELPLUS_BASE: `http://127.0.0.1:${lp.port}/labelplusapi`, LABELPLUS_CONFIG: cfgFile, LABELPLUS_PROFILE: profile, LABELPLUS_BATCHES: batches, LABELPLUS_LOGIN_HEADLESS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stderr.on('data', (d) => process.stderr.write(d));
const base = `http://127.0.0.1:${port}`;
const call = async (method, url, body, status = 200) => {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  assert.equal(res.status, status, `${method} ${url} -> ${res.status} ${status === 200 ? await res.clone().text() : ''}`);
  return res;
};
const json = async (...a) => (await call(...a)).json();
const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};
let batchId;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('启动超时')), 10000);
    child.once('exit', (code) => reject(new Error(`服务退出 ${code}`)));
    child.stdout.on('data', (d) => String(d).includes('已启动') && (clearTimeout(timer), resolve()));
  });
  assert.match(await (await call('GET', '/')).text(), /labelplus 对比截图与评估/);

  // 没 Cookie 时解析会提示更新 Cookie
  const noCookie = await (await call('POST', '/api/parse', { link: lp.link }, 400)).json();
  assert.equal(noCookie.cookie, true);
  await call('POST', '/api/cookie', { cookie: 'not a cookie' }, 400);

  // 自动获取：专用 Chrome 打开登录页，登录完成后 Cookie 自动保存
  await json('POST', '/api/cookie/login', { link: lp.link });
  await until(async () => (await json('GET', '/api/status')).login.status === 'done', 30000, '自动登录');
  assert.equal((await json('POST', '/api/parse', { link: lp.link })).total, 3);
  // Cookie 失效后无头续期：复用专用资料目录里的登录会话
  await json('POST', '/api/cookie', { cookie: 'expired=1' });
  assert.equal((await (await call('POST', '/api/parse', { link: lp.link }, 400)).json()).cookie, true);
  await json('POST', '/api/cookie/refresh');
  assert.equal((await json('POST', '/api/parse', { link: lp.link })).total, 3);

  // 手动粘贴整段 cURL 也可以
  const saved = await json('POST', '/api/cookie', { cookie: `curl 'http://x' -H 'Accept: */*' -b '${fake.COOKIE}'`, link: lp.link });
  assert.equal(saved.verified, true);

  const parsed = await json('POST', '/api/parse', { link: lp.link });
  assert.equal(parsed.total, 3);
  // 末段 131/132 不是设备类型：默认按手机（WISE），PC 需手动指定
  assert.equal(parsed.device, 'mobile'); // 默认按手机（WISE）截
  assert.deepEqual(parsed.envs.map((e) => e.id), [11, 22]);
  const targetLink = lp.link.replace('/101/', '/102/');
  const beforeReads = { ...lp.reads };
  const [, lite] = await Promise.all([
    json('POST', '/api/parse', { link: lp.link, targets: `北京三日游攻略\t${lp.link}` }),
    json('POST', '/api/parse', { link: targetLink, turnsOnly: true, targets: `那价格呢\t${targetLink}\n那价格呢\t${targetLink}` }),
  ]);
  assert.deepEqual(lite.preview.map(r => r.turn), [2, 2]);
  assert.deepEqual([lp.reads.base - beforeReads.base, lp.reads.env - beforeReads.env], [2, 1]);
  const preview = (await json('POST', '/api/parse', { link: targetLink, targets: `那价格呢\t${targetLink}?qid=1021\n错字\t${targetLink}\n那价格呢\t${targetLink}?qid=1020` })).preview;
  assert.deepEqual(preview.map(r => r.turn), [2, 0, 0]);
  assert.equal(preview[1].candidates[1].prev, 'iPhone 17 和 16 有什么区别');
  const pick = { query: '那价格呢', url: targetLink, turn: 2, id: '1021' };
  const gapRows = [297, 653].map(line => ({ query: '今天天气怎么样', turn: 1, url: lp.link.replace('/101/', '/103/'), line }));
  const gap = await json('POST', '/api/batches', { mode: 'targets', link: targetLink, envIds: [22, 11], rows: gapRows });
  const gapPath = `/api/batches/${gap.id}`;
  const onlyB = await until(async () => {
    const [it] = (await json('GET', gapPath)).items;
    return it.status === 'done' && it;
  }, 90000, '缺 A 时只截 B');
  assert.deepEqual(onlyB.sourceLines, [297, 653]);
  assert.deepEqual(Object.keys(onlyB.images), ['11']);
  assert.equal((await json('POST', `${gapPath}/eval`, { ids: [onlyB.id] })).queued, 0);
  assert.equal((await json('POST', `${gapPath}/eval`, { ids: [onlyB.id], envId: 11 })).queued, 1);
  const gapBook = new ExcelJS.Workbook();
  await gapBook.xlsx.load(await (await call('GET', `${gapPath}/export?fields=img`)).arrayBuffer());
  const sheet = gapBook.worksheets[0];
  assert.deepEqual(sheet.getImages().map(im => im.range.tl.nativeCol + 1), [sheet.getRow(1).values.indexOf('截图_线上')]);
  const noEnv = await json('POST', '/api/batches', { mode: 'targets', link: targetLink, envIds: [22], rows: gapRows });
  const [blank] = (await json('GET', `/api/batches/${noEnv.id}`)).items;
  assert.deepEqual([blank.status, blank.error, blank.sourceLines], ['unavailable', '无可截图环境', [297, 653]]);
  await call('POST', '/api/batches', { mode: 'targets', link: targetLink, rows: [{ ...pick, id: '1020' }] }, 400);
  const target = { link: targetLink, mode: 'targets', fromFirst: true, targets: `那价格呢\t${targetLink}` };
  await call('POST', '/api/batches', { ...target, targets: `不匹配\t${lp.link}` }, 400);
  const createReads = { ...lp.reads };
  const sample = await json('POST', '/api/batches', { ...target, rows: [pick, pick] });
  assert.deepEqual([lp.reads.base - createReads.base, lp.reads.env - createReads.env], [0, 1]);
  const sampled = await until(async () => {
    const x = await json('GET', `/api/batches/${sample.id}`);
    return x.items[0]?.status === 'done' && x;
  }, 90000, '清单只截图第二轮');
  assert.deepEqual(sampled.items.map(i => [i.turn, i.query, i.context]), [[2, '那价格呢', ['iPhone 17 和 16 有什么区别']]]);
  assert.equal(sampled.counts.chats, 1);
  assert.equal(Object.keys(sampled.items[0].images).length, 2);
  assert.ok(!fs.readdirSync(path.join(batches, sample.id)).some(f => /_t1[_.]/.test(f)));

  // A=线上(11)，B=联调(22)；只取前 2 段对话（共 3 轮）
  batchId = (await json('POST', '/api/batches', { link: lp.link, envIds: [11, 22], limit: 2, trim: true })).id;
  const b = await until(async () => {
    const x = await json('GET', `/api/batches/${batchId}`);
    return x.enum.status === 'done' && x.items.length === 3 && x.items.every((i) => ['done', 'failed'].includes(i.status)) && x;
  }, 90000, '截图完成');
  for (const it of b.items) assert.equal(it.status, 'done', `${it.query}: ${it.error}`);
  const second = b.items.find((i) => i.turn === 2);
  assert.deepEqual(second.context, ['iPhone 17 和 16 有什么区别']);
  assert.ok(second.images['11'] && second.images['22'] && second.compareImage);
  assert.equal((await call('GET', second.images['22'])).headers.get('content-type'), 'image/png');
  // 截图时同步提取各环境的回答 markdown（正文转 markdown 文本）
  assert.ok(second.markdown?.['11'] && second.markdown?.['22'], '截图时同步提取各环境 markdown');
  assert.match(second.markdown['22'], /策略-genui-联调/);
  assert.match(second.markdown['11'], /要点一/);

  // 单条评估：偏好 B，总分 A 7 / B 9
  await json('POST', `/api/batches/${batchId}/eval`, { ids: [second.id] });
  const ev = await until(async () => (await json('GET', `/api/batches/${batchId}`)).items.find((i) => i.id === second.id).eval?.status === 'done' &&
    (await json('GET', `/api/batches/${batchId}`)).items.find((i) => i.id === second.id).eval, 20000, '评估完成');
  assert.equal(ev.pref, 'B');
  // 对比评估以模型给的 GSB 为准，不再自动算总分；展示时偏好、结论在前，其余字段（含自定义字段）按模型输出顺序
  assert.equal(ev.gsb, 0.5);
  assert.ok(ev.data && ev.data.gsb === 0.5);
  assert.equal(ev.scores, null);
  assert.match(ev.text, /^\*\*偏好\*\*：\+0\.5，B（策略-genui-联调）略好\n\n\*\*结论\*\*：B 更好/);
  assert.ok(ev.text.indexOf('risk_note') > ev.text.indexOf('意图') && ev.text.indexOf('risk_note') < ev.text.indexOf('维度明细'));
  // 改字段映射 / 显示名：已有评估立即按新设置重新排版，不重新调用模型
  const calls = lp.calls();
  const re = await json('POST', '/api/config', { field_gsb: 'my_gsb', fieldLabels: 'risk_note=风险提示' });
  assert.ok(re.rerendered >= 1);
  const ev2 = (await json('GET', `/api/batches/${batchId}`)).items.find((i) => i.id === second.id).eval;
  assert.deepEqual([ev2.gsb, ev2.pref], [null, 'B']); // gsb 字段对不上时退回 preference
  assert.match(ev2.text, /\*\*风险提示\*\*：无明显风险/);
  await json('POST', '/api/config', { field_gsb: '', fieldLabels: '' });
  assert.equal((await json('GET', `/api/batches/${batchId}`)).items.find((i) => i.id === second.id).eval.gsb, 0.5);
  assert.equal(lp.calls(), calls);
  // 思考强度：默认不加参数；high 发 reasoning_effort；off 发 thinking disabled
  assert.equal(lp.payloads.at(-1).reasoning_effort, undefined);
  await json('POST', '/api/config', { reasoningEffort: 'high' });
  await json('POST', `/api/batches/${batchId}/eval`, { ids: [second.id], envId: 11 });
  await until(async () => lp.payloads.at(-1)?.reasoning_effort === 'high', 20000, 'reasoning_effort=high');
  assert.equal(lp.payloads.at(-1).thinking, undefined);
  await json('POST', '/api/config', { reasoningEffort: 'off' });
  await json('POST', `/api/batches/${batchId}/eval`, { ids: [second.id], envId: 11 });
  await until(async () => lp.payloads.at(-1)?.thinking?.type === 'disabled', 20000, 'thinking disabled');
  assert.equal(lp.payloads.at(-1).reasoning_effort, undefined);
  await json('POST', '/api/config', { reasoningEffort: 'auto' });
  await call('PATCH', `/api/batches/${batchId}/items/${second.id}`, { manual: { gsb: 0.5, note: 'smoke' } });
  await call('PATCH', `/api/batches/${batchId}/items/${b.items[0].id}`, { manual: { gsb: 0.3 } }); // 不在五档里的值视为清空

  // 单环境评估：只评 B（env 22），结果另存在 envEvals，不覆盖对比评估
  await json('POST', `/api/batches/${batchId}/eval`, { ids: [second.id], envId: 22 });
  const single = await until(async () => {
    const it = (await json('GET', `/api/batches/${batchId}`)).items.find((i) => i.id === second.id);
    return it.envEvals?.['22']?.status === 'done' && it;
  }, 20000, '单环境评估完成');
  assert.equal(single.envEvals['22'].score, 7);
  assert.equal(single.eval.pref, 'B');
  await call('POST', `/api/batches/${batchId}/eval`, { ids: [second.id], envId: 999 }, 400);

  // Excel：表头 + 每轮一行，两列截图锚在本行
  const buf = Buffer.from(await (await call('GET', `/api/batches/${batchId}/export?quality=preview&fields=context,status,img,model,dims,eval,single,manual`)).arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.worksheets[0];
  const header = ws.getRow(1).values.slice(1);
  assert.ok(header.includes('query') && header.includes('截图_线上') && header.includes('截图_策略-genui-联调') && header.includes('上文'));
  assert.ok(header.includes('单评总分(/10)_策略-genui-联调') && header.includes('人工打分(B相对A,-1~1)'));
  const linkCol = header.indexOf('labelplus链接') + 1;
  assert.ok(linkCol > 0);
  assert.match(String(ws.getRow(2).getCell(linkCol).hyperlink), /\/query\/\d+\/\d+/);
  // 每张图按左上角锚点归属单元格（「自动评估」就是这样把图片归到行的）：第 2 轮那一行应正好有两个环境的截图
  const headerOf = (c) => ws.getRow(1).getCell(c).text;
  const rowOfQuery = (q) => { let n = 0; ws.eachRow((row, i) => { if (row.getCell(4).text === q) n = i; }); return n; };
  const r2 = rowOfQuery('那价格呢');
  const images = ws.getImages();
  const owned = images.filter((im) => Math.floor(im.range.tl.row) + 1 === r2).map((im) => headerOf(Math.floor(im.range.tl.col) + 1)).sort();
  assert.deepEqual(owned, ['截图_策略-genui-联调', '截图_线上']);
  assert.equal(images.length, 6);
  const jsonl = (await (await call('GET', `/api/batches/${batchId}/export.jsonl`)).text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(jsonl.length, 3);
  assert.ok(jsonl.every((x) => x.link.includes(`/query/${x.chat_id}/`)));
  assert.ok(fs.existsSync(jsonl[1].envs[1].image));
  assert.ok(jsonl[1].envs.every((e) => typeof e.markdown === 'string' && e.markdown.length), 'JSONL 导出含各环境 markdown');
  assert.deepEqual([jsonl.find((x) => x.turn === 2).manual.gsb, jsonl.find((x) => x.turn === 2).manual.pref, jsonl[0].manual.gsb], [0.5, 'B', null]);

  // 补充截图：接着上次往后取 → 拿到第 3 段；再从第 1 条的链接开始补 → 已截过的全部跳过，不重复
  await json('POST', `/api/batches/${batchId}/extend`, { more: 5 });
  const ext = await until(async () => {
    const x = await json('GET', `/api/batches/${batchId}`);
    return x.enum.status === 'done' && x.items.length === 4 && x.items.every((i) => i.status === 'done') && x;
  }, 60000, '补充截图完成');
  assert.equal(ext.items.find((i) => i.id === second.id).manual.gsb, 0.5); // 原有标注不受影响
  await json('POST', `/api/batches/${batchId}/extend`, { link: lp.link, more: 0 });
  const again = await until(async () => {
    const x = await json('GET', `/api/batches/${batchId}`);
    return x.enum.status === 'done' && x;
  }, 20000, '从头补充');
  assert.equal(again.items.length, 4);
  const otherEval = lp.link.replace('/1258076/', '/999/');
  assert.match((await (await call('POST', `/api/batches/${batchId}/extend`, { link: otherEval }, 400)).json()).error, /不是同一个评估/);

  // 从评估第 1 条开始：链接给的是第 3 条，也应顺着「上一条」回到第 1 条
  const b2 = (await json('POST', '/api/batches', { link: lp.link.replace('/101/', '/103/'), envIds: [11], limit: 1, fromFirst: true })).id;
  const first = await until(async () => (await json('GET', `/api/batches/${b2}`)).items[0], 20000, '从第 1 条建批次');
  assert.equal(first.chatId, 101);
  // 手动指定 PC 建批次：设备类型要存进批次
  const b3 = (await json('POST', '/api/batches', { link: lp.link, envIds: [11], limit: 1, device: 'pc' })).id;
  assert.equal((await (await call('GET', `/api/batches/${b3}`)).json()).source.device, 'pc');
  await call('DELETE', `/api/batches/${b2}`);

  // 协作者链接：名字和权限绑在链接上；可撤销；还能生成只读链接
  const c1 = await json('POST', '/api/collaborators', { name: '张三', canEdit: true });
  const c2 = await json('POST', '/api/collaborators', { name: '李四', canEdit: false });
  const u = new URL(c1.link);
  const lan = `${u.protocol}//${u.host}`;
  const tok = (link) => new URL(link).searchParams.get('s');
  const as = (link, name) => (p, o = {}) => fetch(lan + p + (p.includes('?') ? '&' : '?') + 's=' + tok(link), {
    ...o, headers: { 'Content-Type': 'application/json', ...(name ? { 'X-Labeler': encodeURIComponent(name) } : {}), ...(o.headers || {}) },
  });
  const g1 = as(c1.link), g2 = as(c2.link);
  assert.equal((await (await g1('/api/status')).json()).role, 'guest');
  assert.equal((await (await g1('/api/status')).json()).canWrite, true);
  assert.equal((await (await g2('/api/status')).json()).canWrite, false); // 只读协作者
  assert.equal((await g1(`/api/batches/${batchId}`)).status, 200);
  // 张三能标，且名字由链接决定（不认请求头）
  const pr = await (await g1(`/api/batches/${batchId}/items/${second.id}`, { method: 'PATCH', body: JSON.stringify({ manual: { gsb: -1 } }) })).json();
  assert.deepEqual([pr.manuals['张三'].gsb, pr.manuals['发起人'].note, pr.manual.gsb], [-1, 'smoke', -0.25]);
  // 只读协作者不能标，也不能建批次/改设置
  assert.equal((await g2(`/api/batches/${batchId}/items/${second.id}`, { method: 'PATCH', body: JSON.stringify({ manual: { gsb: 1 } }) })).status, 403);
  assert.equal((await g1('/api/batches', { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await g1('/api/collaborators')).status, 403);
  // 撤销李四：他的链接立刻失效（本机模式下不带有效口令一律 401）
  await call('DELETE', '/api/collaborators/' + encodeURIComponent('李四'));
  assert.equal((await g2('/api/status')).status, 401);
  // 只读链接
  const ro = (await json('GET', '/api/collaborators')).viewLink;
  assert.ok(ro);
  const g3 = as(ro);
  assert.equal((await (await g3('/api/status')).json()).canWrite, false);
  // 协作时能看到谁在线
  assert.ok((await json('GET', '/api/status')).share.online.some((p) => p.name === '张三'));
  // 「正在看」连批次一起记：不同批次的同号条目不能互相提示
  await g1('/api/status', { headers: { 'X-Viewing': '1', 'X-Viewing-Batch': encodeURIComponent(batchId) } });
  const zs = (await json('GET', '/api/status')).share.online.find((p) => p.name === '张三');
  assert.deepEqual([zs.batchId, zs.itemId], [batchId, 1]);
  console.log('冒烟通过：Cookie 校验、解析、拉取 2 段对话、截图 3 轮 × 2 环境 + 拼图、单条对比评估、人工偏好、Excel（截图按行归属）、JSONL、局域网协作');
} finally {
  if (batchId) await call('DELETE', `/api/batches/${batchId}`).catch(() => {});
  child.kill();
  lp.server.close();
  fs.rmSync(cfgFile, { force: true });
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(batches, { recursive: true, force: true });
}
