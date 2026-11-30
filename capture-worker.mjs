// 截图工人：在 Mac（有 Google Chrome）上跑，把开发机上的批次「待截对话」拉到本地截图，再回传。
// 开发机负责数据、标注、模型评估、导出；Mac 只负责渲染。
//
// 用法：
//   node capture-worker.mjs --server http://10.24.0.22:3230 --owner <口令> --batch 20261116-205951 \
//        [--cookie '粘贴的Cookie' | --config ./config.json] [--once] [--poll 30] [--limit 5] [--dry-run]
//
// --once      取一批就跑（默认：一次跑完所有待截对话后退出）
// --poll 30   待截队列空了之后每 30 秒再看一次，长期挂机用
// --dry-run   只打印待截列表，不截图、不回传
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);

const SERVER = String(arg('server', '')).replace(/\/+$/, '');
const OWNER = arg('owner', '');
const BATCH = arg('batch', '');
const CONFIG = arg('config', path.join(process.cwd(), 'config.json'));
let COOKIE = arg('cookie', '');
const POLL = Number(arg('poll', 0)) * 1000;
const LIMIT = Number(arg('limit', 0)) || 0;
const ONCE = flag('once');
const DRY = flag('dry-run');

if (!SERVER || !OWNER || !BATCH) {
  console.error('用法: node capture-worker.mjs --server http://<开发机>:3230 --owner <口令> --batch <批次ID> [--cookie ...] [--once] [--poll 30] [--limit 5] [--dry-run]');
  process.exit(1);
}
if (!DRY && !COOKIE) {
  try {
    COOKIE = JSON.parse(fs.readFileSync(CONFIG, 'utf8')).cookie || '';
  } catch {}
}
if (!DRY && !COOKIE) {
  console.error(`没有 Cookie：用 --cookie 传，或确保 ${CONFIG} 里有 cookie 字段（Mac 上的 labelplus/config.json 即可）`);
  process.exit(1);
}

// store.mjs 在导入时读取 batch 根目录；worker 只在本地起一个临时目录存截图，不碰开发机的数据
const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'labelplus-worker-'));
process.env.LABELPLUS_BATCHES = WORK_DIR;
const capture = await import('./lib/capture.mjs');
const lp = await import('./lib/labelplus.mjs');
const { chromium } = await import('playwright-core');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const res = await fetch(`${SERVER}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: `lp_owner=${encodeURIComponent(OWNER)}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${p} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`${p} 失败（HTTP ${res.status}）：${data.error || text.slice(0, 200)}`);
  return data;
}

// 一段对话：按环境逐页渲染 → 按轮裁剪 → 多环境时拼一张对比图。返回可直接 POST 的 base64 载荷
async function shoot(ctx, chat, meta) {
  const dir = path.join(WORK_DIR, `chat-${chat.chatId}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // 借 composeAll 需要「批次 / 对话 / 条目」这三个壳子，这里造一份临时的，落到上面的临时目录
  const fakeBatch = { id: `chat-${chat.chatId}`, source: { device: meta.device }, envs: chat.pages };
  const fakeChat = { chatId: chat.chatId, pages: chat.pages };
  // 拼图标题用真实问题，和服务器自己截的图保持一致
  const fakeItems = (chat.queries || []).map((q, i) => ({ turn: chat.turnNumbers?.[i] ?? i + 1, query: q }));

  const page = await ctx.newPage();
  const shots = {}; // turn -> { envId: file }
  try {
    for (const p of chat.pages) {
      await capture.prepare(page, lp.pageUrl(meta.evaluationId, p));
      // 和服务器截图一致：环境报错页（HTTP 200 但内容是「出了点小问题」）不回传，免得污染评估
      const envErr = await page.evaluate(() => /出了点小问题|请稍后重试|系统繁忙|服务异常/.test(document.body.innerText || ''));
      if (envErr) throw new Error(`${p.envName} 返回了错误页（环境异常，需要 labelplus 重新抓取这条）`);
      const rects = await page.evaluate(capture.RECT_JS, meta.trim !== false);
      if (!rects.length) throw new Error(`${p.envName} 页面里没找到对话内容（可能尚未抓取完成）`);
      for (const { turn, ...clip } of rects) {
        if (chat.turnNumbers && !chat.turnNumbers.includes(turn)) continue;
        const file = capture.shotName(chat.chatId, p.envId, turn);
        await page.screenshot({ path: path.join(dir, file), fullPage: true, clip });
        (shots[turn] ??= {})[p.envId] = file;
      }
    }
    if (chat.pages.length > 1 && chat.completeEnvs !== false) await capture.composeAll(page, fakeBatch, fakeChat, fakeItems, shots);
  } finally {
    await page.close().catch(() => {});
  }

  const b64 = (file) => fs.readFileSync(path.join(dir, file)).toString('base64');
  const payload = { chatId: chat.chatId, shots: {} };
  for (const [turn, perEnv] of Object.entries(shots)) {
    payload.shots[turn] = Object.fromEntries(Object.entries(perEnv).map(([envId, file]) => [envId, b64(file)]));
    const cmp = path.join(dir, capture.compareName(chat.chatId, Number(turn)));
    if (fs.existsSync(cmp)) (payload.compare ??= {})[turn] = b64(capture.compareName(chat.chatId, Number(turn)));
  }
  return payload;
}

async function runBatch(browser, meta) {
  const { chats } = meta;
  if (!chats.length) return 0;
  console.log(`待截 ${chats.length} 段对话（批次 ${BATCH}，${meta.device}）：${chats.map((c) => c.chatId).join(', ')}`);
  if (DRY) return 0;

  const dev = capture.DEVICES[meta.device] || capture.DEVICES.mobile;
  const ctx = await browser.newContext({ viewport: dev.viewport, userAgent: dev.ua, deviceScaleFactor: dev.dpr, ignoreHTTPSErrors: true });
  await ctx.addCookies(lp.browserCookies(COOKIE));
  let done = 0;
  try {
    for (const chat of chats) {
      const t0 = Date.now();
      try {
        const payload = await shoot(ctx, chat, meta);
        const r = await api('POST', `/api/batches/${encodeURIComponent(BATCH)}/import-shots`, payload);
        console.log(`✓ chat ${chat.chatId}（第 ${chat.pos} 条）：${r.turns} 轮 / ${r.files} 张，${((Date.now() - t0) / 1000).toFixed(1)}s`);
        done++;
      } catch (e) {
        console.error(`✗ chat ${chat.chatId} 失败：${e.message}`);
        // 单条失败不影响后面的，下次再跑会重新出现在待截列表里
      }
    }
  } finally {
    await ctx.close().catch(() => {});
  }
  return done;
}

// dry-run 只是看列表，不必启动浏览器（Linux 上没 Chrome 也能跑）
const browser = DRY ? null : await chromium.launch((await import('./lib/chrome.mjs')).launchOptions());
let stopped = false;
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  stopped = true;
  await browser.close().catch(() => {});
  process.exit(0);
});

const pendingPath = `/api/batches/${encodeURIComponent(BATCH)}/pending-chats${LIMIT ? `?limit=${LIMIT}` : ''}`;
let total = 0;
try {
  for (;;) {
    const meta = await api('GET', pendingPath);
    if (!meta.chats.length) {
      if (DRY || ONCE || !POLL) break;
      console.log(`待截队列为空，${POLL / 1000}s 后再看…`);
      await sleep(POLL);
      continue;
    }
    total += await runBatch(browser, meta);
    if (DRY || ONCE) break;
    if (stopped) break;
  }
} catch (e) {
  // 口令错、批次不存在、跑一半断网之类：给一行能看懂的结论，不甩整段堆栈
  console.error(`失败：${e.message}`);
} finally {
  await browser?.close().catch(() => {});
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
}
console.log(DRY ? 'dry-run 结束（未截图、未回传）' : `共回传 ${total} 段对话`);
