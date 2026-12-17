// 截图：顺着 next_chat_id 拉取 chat 列表（enumerate），再用本机 Chrome（无头）渲染各环境答案页，按轮裁剪。
// 多个环境时每轮再拼一张左右对比图。Cookie 失效时整体暂停，更新 Cookie 后自动继续。
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import * as lp from './labelplus.mjs';
import * as store from './store.mjs';
import { launchOptions } from './chrome.mjs';

export const VIEWPORT = { width: 430, height: 932 };
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const PC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
// 页面对 UA 和视口宽度敏感：PC 版（131）必须用桌面 UA 和 1440 宽度渲染，否则布局会挤成一团
export const DEVICES = {
  mobile: { viewport: VIEWPORT, ua: MOBILE_UA, dpr: 2, colW: 430, label: '手机（WISE）' },
  // PC 版页面在 1440 以下会把对话列挤窄、右侧内容被裁，1920 才是完整的 808 宽正文列
  pc: { viewport: { width: 1920, height: 1080 }, ua: PC_UA, dpr: 1.5, colW: 720, label: 'PC 网页' },
};
const deviceOf = (b) => DEVICES[b.source.device] || DEVICES.mobile;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const queue = []; // [{ batchId, chatId }]
export const state = { running: false, paused: false, pauseReason: '', active: 0 };
let getConfig = () => ({});
let refreshCookie = async () => false;
let browser = null;
let context = null;
let idleTimer = null;
const enumerating = new Set();

// refresh：Cookie 失效时调用，返回 true 表示已自动换上新 Cookie
export function init(configGetter, { refresh } = {}) {
  getConfig = configGetter;
  if (refresh) refreshCookie = refresh;
}

export const pending = (batchId) => queue.filter((q) => !batchId || q.batchId === batchId).length;
export const shotName = (chatId, envId, turn) => `c${chatId}_e${envId}_t${turn}.png`;
export const compareName = (chatId, turn) => `c${chatId}_t${turn}_cmp.png`;
export const mdName = (chatId, envId, turn) => `c${chatId}_e${envId}_t${turn}.md`;

function pause(reason) {
  state.paused = true;
  state.pauseReason = reason;
}

// Cookie 失效：先暂停，再尝试自动续期；续上了就接着跑，续不上保持暂停等用户登录
let refreshing = false;
function cookieExpired(reason) {
  pause(reason);
  if (refreshing) return;
  refreshing = true;
  state.pauseReason = `${reason}，正在自动续期…`;
  refreshCookie()
    .then((ok) => (ok ? resume() : (state.pauseReason = `${reason}，自动续期失败，请点「登录获取」`)))
    .catch(() => (state.pauseReason = reason))
    .finally(() => (refreshing = false));
}

// 更新 Cookie 或手动点「继续」后：恢复截图队列，并把因 Cookie 暂停的拉取接着跑
export function resume() {
  state.paused = false;
  state.pauseReason = '';
  for (const b of store.all()) if (b.enum?.status === 'paused' && b.enum.cookie) startEnumerate(b.id);
  pump();
}

// ---------- 拉取 chat 列表 ----------
// enum.remaining：本次还要新增多少段对话（null=一直取到链尾）；已在批次里的对话直接跳过，不占名额
export function startEnumerate(batchId) {
  const b = store.get(batchId);
  if (!b || enumerating.has(batchId) || !b.enum.next) return;
  if (b.enum.remaining === undefined) b.enum.remaining = b.source.limit ? Math.max(0, b.source.limit - b.enum.count) : null; // 旧批次
  if (b.enum.remaining === 0) return;
  b.enum = { ...b.enum, status: 'running', error: null, cookie: false };
  store.save(b);
  enumerating.add(batchId);
  enumerate(b).finally(() => enumerating.delete(batchId));
}

// 补充截图：从指定对话（默认接着上次的位置）再往后取 more 段，more=0 表示取到链尾
export function extend(batchId, { chatId, more }) {
  const b = store.get(batchId);
  if (!b) throw new Error('批次不存在');
  if (enumerating.has(batchId)) throw new Error('正在拉取中，请先停止拉取或等它完成');
  const next = chatId || b.enum.next;
  if (!next) throw new Error('已经取到最后一条了；要补其它对话，请粘贴那一条的链接');
  b.enum = { ...b.enum, next, remaining: more > 0 ? more : null };
  store.save(b);
  startEnumerate(batchId);
}

async function enumerate(b) {
  const { evaluationId, envIds } = b.source;
  const seen = new Set(); // 本次经过的对话，用于发现链表成环
  let fails = 0;
  while (store.get(b.id) === b && b.enum.status === 'running' && b.enum.next && b.enum.remaining !== 0) {
    const cid = b.enum.next;
    if (seen.has(cid)) {
      b.enum.next = null;
      break;
    }
    seen.add(cid);
    try {
      const exist = b.chats.find((c) => c.chatId === cid);
      if (exist) {
        // 已截过：跳过，只取它的下一条（旧批次没存 next，查一次接口）
        exist.next ??= (await lp.baseInfo(getConfig().cookie, cid, evaluationId)).next_chat_id || null;
        b.enum.next = exist.next;
        store.save(b);
        continue;
      }
      const info = await lp.chatInfo(getConfig().cookie, cid, evaluationId);
      fails = 0;
      if (envIds?.length) info.pages = info.pages.filter((p) => envIds.includes(p.envId));
      store.addChat(b, info);
      b.enum.count++;
      if (b.enum.remaining) b.enum.remaining--;
      b.enum.total = info.total;
      b.enum.next = info.next;
      store.save(b);
      enqueue(b.id, [info.chatId]);
    } catch (e) {
      seen.delete(cid);
      if (e instanceof lp.CookieError) {
        b.enum = { ...b.enum, status: 'paused', error: e.message, cookie: true };
        store.save(b);
        cookieExpired(e.message);
        return;
      }
      if (++fails > 2) {
        b.enum = { ...b.enum, status: 'failed', error: e.message };
        store.save(b);
        return;
      }
      await sleep(2000 * fails);
    }
  }
  if (store.get(b.id) === b && b.enum.status === 'running') {
    b.enum = { ...b.enum, status: 'done', error: null };
    store.save(b);
  }
}

export function stopEnumerate(batchId) {
  const b = store.get(batchId);
  if (b?.enum.status === 'running') {
    b.enum = { ...b.enum, status: 'paused', error: '已手动停止拉取' };
    store.save(b);
  }
}

// ---------- 截图队列 ----------
export function enqueue(batchId, chatIds) {
  const b = store.get(batchId);
  if (!b) throw new Error('批次不存在');
  let n = 0;
  for (const c of b.chats) {
    if (!chatIds.includes(c.chatId) || ['queued', 'shooting', 'unavailable'].includes(c.status)) continue;
    c.status = 'queued';
    c.tries = 0;
    c.error = null;
    for (const it of store.chatItems(b, c.chatId)) {
      store.upd(it);
      it.status = 'queued';
      it.error = null;
    }
    queue.push({ batchId, chatId: c.chatId });
    n++;
  }
  if (n) b.summary = null;
  store.save(b);
  pump();
  return n;
}

export function cancel(batchId, chatIds) {
  const hit = (q) => q.batchId === batchId && (!chatIds || chatIds.includes(q.chatId));
  for (let i = queue.length - 1; i >= 0; i--) if (hit(queue[i])) queue.splice(i, 1);
  const b = store.get(batchId);
  if (!b) return;
  for (const c of b.chats) {
    if (c.status !== 'queued' || (chatIds && !chatIds.includes(c.chatId))) continue;
    c.status = c.shotAt ? 'done' : 'pending';
    for (const it of store.chatItems(b, c.chatId)) store.upd(it).status = it.shotAt ? 'done' : 'pending';
  }
  store.save(b);
}

// 每种设备一个浏览器上下文（UA、视口、像素比不同），按需创建
const contexts = {};

// 浏览器可能被 OOM / 渲染崩溃 / 外部 kill 干掉。Chromium 一死，缓存的 browser 和 context
// 就全是「死引用」，后续每个任务都会抛 "Target page, context or browser has been closed"，
// 一条都截不成。所以每次用之前先确认连接还在，断了就清空缓存、下次自动重启
function dropBrowser() {
  browser = null;
  context = null;
  for (const k of Object.keys(contexts)) delete contexts[k];
}

async function launchBrowser() {
  const b = await chromium.launch(launchOptions(['--allow-running-insecure-content', '--disable-web-security', '--ignore-certificate-errors']));
  b.on('disconnected', () => {
    // 进程真的挂了才会触发；这里只清引用，具体重启交给下一个任务
    if (browser === b) {
      console.error('[capture] 浏览器连接断开，等下一个任务自动重启');
      dropBrowser();
    }
  });
  return b;
}

// 开发机出网白名单里没有 img*/gips*.baidu.com，答案配图会超时成空框；
// 同一个 /it/u=... 地址换到 t14.baidu.com（可达）能取到同一张图
const IMG_HOST_RE = /^https?:\/\/(?:img\d+|gips\d+)\.baidu\.com\/it\//;
// 图标字体（cos-icon_*）所在的 ms.bdstatic.com 同样不通，也没有可达镜像，渲染成 ▯ 方块。
// 从能上公网的机器下载后放进 assets/fonts/，这里按文件名直接返回本地文件
const FONT_RE = /^https?:\/\/ms\.bdstatic\.com\/se\/static\/font\//;
const FONT_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'assets', 'fonts');
const FONT_MIME = { '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
const missingFonts = new Set();
// 其余实测连不上、也没有镜像的域名（头像、引导 gif、统计/监控脚本）：直接放弃请求。
// 结果和超时一样是空的，但 waitUntil:'load' 不用每页干等连接超时
const DEAD_HOST_RE = /^https?:\/\/(?:pic\.rmb\.bdstatic\.com|psstatic\.cdn\.bcebos\.com|code\.bdstatic\.com|hector(?:static)?\.baidu\.com|sp1\.baidu\.com|mbd\.baidu\.com)\//;
async function rewriteImages(ctx) {
  // 以上都是开发机网络受限才需要的；Mac 等能上公网的机器上原样加载，不拦截
  if (!process.env.LABELPLUS_CHROME) return ctx;
  await ctx.route(DEAD_HOST_RE, (route) => route.abort());
  await ctx.route(IMG_HOST_RE, (route) =>
    route.continue({ url: route.request().url().replace(/^https?:\/\/[^/]+/, 'https://t14.baidu.com') }));
  await ctx.route(FONT_RE, (route) => {
    const url = route.request().url();
    const name = path.basename(new URL(url).pathname);
    const file = path.join(FONT_DIR, name);
    if (fs.existsSync(file)) {
      return route.fulfill({ path: file, contentType: FONT_MIME[path.extname(name)] || 'application/octet-stream', headers: { 'access-control-allow-origin': '*' } });
    }
    // 前端发版换了字体版本号：提示一次去补下载，这次直接放弃，免得每页都等连接超时
    if (!missingFonts.has(name)) {
      missingFonts.add(name);
      console.warn(`[capture] 缺少图标字体 assets/fonts/${name}，截图里图标会显示成方块。请在 Mac 上下载：${url}`);
    }
    return route.abort();
  });
  return ctx;
}

// 并发截图的几个任务会同时发现「还没有浏览器」。各自 launch 的话，后启动的会覆盖 browser 引用，
// 先启动的那些再也没人关，变成常驻后台的无头 Chrome。所以启动中的 Promise 也缓存起来，大家共用一个
let launching = null;
const creating = {};

async function getBrowser() {
  if (browser && !browser.isConnected()) dropBrowser();
  if (browser) return browser;
  launching ??= launchBrowser()
    .then((b) => (browser = b))
    .finally(() => (launching = null));
  return launching;
}

async function contextFor(b) {
  clearTimeout(idleTimer);
  const dev = deviceOf(b);
  const key = b.source.device || 'mobile';
  if (browser && !browser.isConnected()) dropBrowser();
  if (contexts[key] && !contexts[key].browser().isConnected()) dropBrowser();
  if (contexts[key]) return contexts[key];
  // 答案页会从 http 静态资源域加载组件，不放行会被当混合内容拦掉，渲染成无样式纯文本
  creating[key] ??= getBrowser()
    .then(async (br) => (contexts[key] = await rewriteImages(await br.newContext({ viewport: dev.viewport, userAgent: dev.ua, deviceScaleFactor: dev.dpr, ignoreHTTPSErrors: true }))))
    .finally(() => delete creating[key]);
  return creating[key];
}

async function ensureBrowser() {
  clearTimeout(idleTimer);
  if (browser && !browser.isConnected()) dropBrowser();
  if (context && !context.browser().isConnected()) dropBrowser();
  if (context) return context;
  await getBrowser();
  context = await rewriteImages(await browser.newContext({ viewport: VIEWPORT, userAgent: MOBILE_UA, deviceScaleFactor: 2, ignoreHTTPSErrors: true }));
  return context;
}

// 空闲 1 分钟后关闭无头 Chrome，下次有任务再启动
function scheduleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (state.active || queue.length) return;
    const b = browser;
    dropBrowser();
    await b?.close().catch(() => {});
  }, 60000);
}

function pump() {
  const limit = Math.max(1, Number(getConfig().captureConcurrency || 3));
  while (!state.paused && state.active < limit && queue.length) {
    const task = queue.shift();
    state.active++;
    state.running = true;
    runOne(task).finally(() => {
      state.active--;
      state.running = state.active > 0;
      if (!state.active && !queue.length) scheduleClose();
      pump();
    });
  }
}

async function runOne(task) {
  const b = store.get(task.batchId);
  const chat = b?.chats.find((c) => c.chatId === task.chatId);
  if (!chat || chat.status !== 'queued') return;
  const items = store.chatItems(b, chat.chatId);
  chat.status = 'shooting';
  chat.tries++;
  for (const it of items) store.upd(it).status = 'shooting';
  store.save(b);
  const cfg = getConfig();
  let page;
  try {
    const ctx = await contextFor(b);
    await ctx.clearCookies();
    await ctx.addCookies(lp.browserCookies(cfg.cookie || ''));
    page = await ctx.newPage();
    const dir = store.batchDir(b.id);
    const shots = {}; // turn -> { envId: file }
    const marks = {}; // turn -> { envId: markdown 文本 }
    for (const p of chat.pages) {
      await prepare(page, lp.pageUrl(b.source.evaluationId, p));
      // 环境自身报错时页面里是「抱歉，出了点小问题，请稍后重试」，但 HTTP 是 200、
      // labelplus 也记成「抓取成功」。这种图存下来会直接污染模型评估，判为环境报错
      // 只有「错误提示出现在回答开头 / 正文很短」才算整条环境异常。
      // 局部组件失败（比如某个卡片报错）时正文仍然完整，不能整条判失败
      const envErr = await page.evaluate(() => {
        const qa = document.querySelector('.chat-qa-container');
        if (!qa) return false;
        const blocks = [...qa.querySelectorAll('.ai-entry-block')];
        const text = (blocks.length ? blocks.map((b) => b.innerText).join('\n') : qa.innerText).replace(/\s+/g, ' ');
        const m = text.match(/出了点小问题|请稍后重试|系统繁忙|服务异常/);
        if (!m) return false;
        return (text.indexOf(m[0]) < 60) || text.length < 200;
      });
      if (envErr) throw Object.assign(new Error(`${p.envName} 返回了错误页（环境异常，需要 labelplus 重新抓取这条）`), { code: 'envfail' });
      // 页面刚生成时可能只有欢迎页、对话区还没出来：轮询等一会儿，别立刻判成「没有内容」
      let rects = await page.evaluate(RECT_JS, !!b.source.trim);
      for (let w = 0; !rects.length && w < 8; w++) {
        await page.waitForTimeout(2500);
        await page.evaluate(() => window.scrollTo(0, 0));
        rects = await page.evaluate(RECT_JS, !!b.source.trim);
      }
      if (!rects.length) {
        await lp.baseInfo(cfg.cookie, chat.chatId, b.source.evaluationId); // Cookie 失效会在这里抛 CookieError
        // labelplus 那边还没生成页面（页面上是「智能体回答中，请等待」）。
        // 这不是我们这边的故障，重试也没用——标记成「待抓取」，不消耗重试次数，之后还能再截
        throw Object.assign(new Error(`${p.envName} 还没有内容（labelplus 尚未抓取完成，稍后再截）`), { code: 'nocontent' });
      }
      // 顺手把每个轮次的回答正文转成 markdown，随截图一起保存（供复制与模型评估）
      for (const { turn, text } of await page.evaluate(MARKDOWN_JS)) {
        if (text) (marks[turn] ??= {})[p.envId] = text;
      }
      for (const { turn, ...clip } of rects) {
        if (b.source.mode === 'targets' && !items.some(it => it.turn === turn)) continue;
        const file = shotName(chat.chatId, p.envId, turn);
        await page.screenshot({ path: path.join(dir, file), fullPage: true, clip });
        (shots[turn] ??= {})[p.envId] = file;
      }
    }
    const canCompose = chat.pages.length > 1 && chat.pages.length === b.envs.length;
    if (canCompose) await composeAll(page, b, chat, items, shots);
    if (store.get(b.id) !== b) return;
    const at = new Date().toISOString();
    Object.assign(chat, { status: 'done', error: null, shotAt: at });
    for (const it of items) {
      const s = shots[it.turn] || {};
      const md = marks[it.turn] || {};
      const missing = chat.pages.filter((p) => !s[p.envId]).map((p) => p.envName);
      for (const [envId, text] of Object.entries(md)) {
        if (text) fs.writeFileSync(path.join(dir, mdName(chat.chatId, envId, it.turn)), text);
      }
      store.upd(it);
      Object.assign(it, {
        status: Object.keys(s).length ? 'done' : 'failed',
        error: missing.length ? `${missing.join('、')} 没有第 ${it.turn} 轮` : null,
        shots: s,
        markdown: md,
        compare: canCompose && fs.existsSync(path.join(dir, compareName(chat.chatId, it.turn))) ? compareName(chat.chatId, it.turn) : null,
        shotAt: at,
        eval: null, // 截图变了，旧评估与人工标注不再适用
        envEvals: {},
        manual: { gsb: null, pref: null, rating: null, note: '' },
      });
    }
  } catch (e) {
    if (store.get(b.id) !== b) return;
    if (e instanceof lp.CookieError) {
      // 不计入重试次数，放回队首，等更新 Cookie 后继续
      chat.status = 'queued';
      chat.tries--;
      queue.unshift(task);
      cookieExpired(e.message);
    } else if (e.code === 'nocontent' || e.code === 'envfail') {
      // labelplus 还没生成 / 环境返回错误页：不算失败。暂无内容的会自动推迟再试两次
      chat.status = 'pending';
      chat.tries--;
      // 延迟自动重试：labelplus 重新抓取 / 页面晚渲染后可能就好了。默认每 10 分钟重试一次，最多 3 次
      const mins = Number(cfg.autoRetryMinutes ?? 10);
      const maxAuto = 3;
      const auto = mins > 0 && (chat.autoRetries || 0) < maxAuto;
      if (auto) chat.autoRetries = (chat.autoRetries || 0) + 1;
      chat.error = auto ? `${e.message}（${mins} 分钟后自动重试第 ${chat.autoRetries}/${maxAuto} 次）` : e.message;
      if (auto) {
        setTimeout(() => {
          const bb = store.get(b.id);
          const cc = bb?.chats.find((x) => x.chatId === chat.chatId);
          if (!cc || cc.status !== 'pending') return;
          cc.status = 'queued';
          store.save(bb);
          queue.push({ batchId: b.id, chatId: chat.chatId });
          pump();
        }, mins * 60000);
      }
    } else if (/has been closed|Target closed|browser has been closed|Connection closed/i.test(e.message) && (chat.restarts || 0) < 3) {
      // 浏览器挂了：清掉死引用并放回队首，不计入失败次数，下一个任务会重新拉起 Chromium。
      // 每条对话最多这样重试 3 次，避免「一直崩一直试」死循环
      chat.restarts = (chat.restarts || 0) + 1;
      dropBrowser();
      chat.status = 'queued';
      chat.tries--;
      chat.error = `浏览器已重启（第 ${chat.restarts} 次），正在重试`;
      queue.unshift(task);
    } else if (chat.tries <= Number(cfg.captureRetries ?? 2)) {
      chat.status = 'queued';
      chat.error = `第 ${chat.tries} 次失败，稍后自动重试：${e.message}`;
      queue.push(task);
    } else {
      chat.status = 'failed';
      chat.error = e.message;
    }
    const st = chat.status === 'failed' ? 'failed' : chat.status === 'pending' ? 'pending' : 'queued';
    for (const it of items) Object.assign(store.upd(it), { status: st, error: chat.error || e.message });
  } finally {
    await page?.close().catch(() => {});
    if (store.get(b.id) === b) store.save(b);
  }
}

// 渲染前改造页面：等组件加载、触发懒加载、去掉固定浮层、放开内层滚动容器
export async function prepare(page, url) {
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForTimeout(4000); // genui 组件 JS 走 http 静态资源域，等它渲染完
  await page.evaluate(async () => {
    const step = window.innerHeight;
    for (let y = 0; y < document.body.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 120));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    document.querySelectorAll('.vc-switch, .vc-mask, .vc-panel, #__vconsole').forEach((e) => e.remove());
    // 全屏遮罩、底部输入栏、「有新内容」提示等固定元素在长图里会重复盖住内容
    [...document.querySelectorAll('*')].forEach((el) => {
      const pos = getComputedStyle(el).position;
      if ((pos === 'fixed' || pos === 'sticky') && !el.closest('.chat-qa-container')) el.remove();
    });
    // 对话区是 overflow:hidden + 固定高度的内层容器，文档只有一屏高；放开祖先链才能一次截全
    let el = document.querySelector('.chat-qa-container');
    while (el && el !== document.documentElement) {
      el.style.setProperty('height', 'auto', 'important');
      el.style.setProperty('max-height', 'none', 'important');
      el.style.setProperty('overflow', 'visible', 'important');
      el = el.parentElement;
    }
    document.documentElement.style.setProperty('height', 'auto', 'important');
    document.body.style.setProperty('height', 'auto', 'important');
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1500);
}

// 每轮一个 .chat-qa-container；trim 时以最后一块 .ai-entry-block 为正文底边，裁掉工具栏、推荐问题、评估角标
export const RECT_JS = (trim) => {
  if (trim) document.querySelectorAll('[class*="_eval-trigger-wrap"]').forEach((el) => el.remove());
  return [...document.querySelectorAll('.chat-qa-container')]
    .map((qa, index) => {
      const r = qa.getBoundingClientRect();
      let bottom = r.bottom;
      if (trim) {
        let blocks = [...qa.querySelectorAll('.ai-entry-block')];
        if (!blocks.length) blocks = [...qa.querySelectorAll('[class*="answer-container"]')];
        if (blocks.length) bottom = Math.max(...blocks.map((b) => b.getBoundingClientRect().bottom));
      }
      // x 用容器自己的左边距：PC 版对话列有外边距，从 0 开始截会把右侧裁掉
      return { turn: index + 1, x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), width: Math.round(r.width), height: Math.round(bottom - r.top) };
    })
    .filter((r) => r.width > 0 && r.height > 0);
};

// 从每个轮次容器的 markdown 组件里取正文，把渲染后的 HTML 还原成 markdown 文本（加粗/标题/列表/链接/表格/图片）
export const MARKDOWN_JS = () => {
  const md = (node) => {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent.replace(/[\u200b\u200c\u200d\u2060]/g, '');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return '\n';
    if (['script', 'style', 'noscript'].includes(tag)) return '';
    const kids = [...node.childNodes].map(md).join('');
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        return `${'#'.repeat(Number(tag[1]))} ${kids.trim()}\n\n`;
      case 'p': return `${kids.trim()}\n\n`;
      case 'strong': case 'b': return `**${kids}**`;
      case 'em': case 'i': return `*${kids}*`;
      case 'del': case 's': case 'strike': return `~~${kids}~~`;
      case 'code': return `\`${kids}\``;
      case 'pre': return `\`\`\`\n${kids.trimEnd()}\n\`\`\`\n\n`;
      case 'blockquote': return kids.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') + '\n\n';
      case 'hr': return '---\n\n';
      case 'a': {
        const href = node.getAttribute('href') || '';
        const text = kids.trim() || href;
        return href ? `[${text}](${href})` : text;
      }
      case 'img': {
        const src = node.getAttribute('src') || node.getAttribute('data-src') || '';
        const alt = node.getAttribute('alt') || '';
        return src ? `![${alt}](${src})` : '';
      }
      case 'ul': case 'ol': {
        const lis = [...node.children].filter((c) => c.tagName.toLowerCase() === 'li');
        const ordered = tag === 'ol';
        return lis.map((li, i) => {
          const inner = [...li.childNodes].map(md).join('').trim();
          const prefix = ordered ? `${i + 1}. ` : '- ';
          return `${prefix}${inner.replace(/\n+/g, '\n  ')}`;
        }).join('\n') + '\n\n';
      }
      case 'li': return kids;
      case 'table': {
        const rows = [...node.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => md(c).trim().replace(/\|/g, '\\|')));
        if (!rows.length) return '';
        const line = (r) => `| ${r.join(' | ')} |`;
        return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n') + '\n\n';
      }
      default: return kids;
    }
  };
  return [...document.querySelectorAll('.chat-qa-container')].map((qa, index) => {
    const block = qa.querySelector('.ai-markdown') || [...qa.querySelectorAll('.ai-entry-block')].find((b) => (b.getAttribute('data-show-log') || '').includes('"markdown"'));
    const content = block?.querySelector('.cosd-markdown') || block;
    return { turn: index + 1, text: content ? md(content).trim().replace(/\n{3,}/g, '\n\n') : '' };
  });
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const composeCss = (w) => `body{margin:0;background:#fff;font:14px/1.5 -apple-system,"PingFang SC",sans-serif;color:#1f2937}
.hd{padding:14px 16px 10px;border-bottom:1px solid #e5e7eb}.hd .m{color:#6b7280;font-size:12px}.hd .q{font-size:16px;font-weight:600;margin-top:2px}
.row{display:flex;gap:12px;padding:12px;align-items:flex-start}.col{width:${w}px;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden}
.col .n{padding:6px 10px;background:#f3f4f6;font-weight:600;font-size:13px}.col img{width:${w}px;display:block}.col .no{padding:40px 10px;text-align:center;color:#9ca3af}`;

// 同一轮各环境左右拼成一张：顶部 chat / 轮次 / 问题，每栏标环境名
export async function composeAll(page, b, chat, items, shots) {
  const n = chat.pages.length;
  const colW = deviceOf(b).colW;
  await page.setViewportSize({ width: colW * n + 12 * (n + 1) + 2 * n, height: 600 });
  const dir = store.batchDir(b.id);
  for (const it of items) {
    const s = shots[it.turn];
    if (!s) continue;
    const cols = chat.pages.map((p) => {
      const f = s[p.envId] && path.join(dir, s[p.envId]);
      const body = f ? `<img src="data:image/png;base64,${fs.readFileSync(f).toString('base64')}">` : '<div class="no">无截图</div>';
      return `<div class="col"><div class="n">${esc(p.envName)}</div>${body}</div>`;
    });
    await page.setContent(
      `<style>${composeCss(colW)}</style><div class="hd"><div class="m">chat ${chat.chatId} · 第 ${it.turn} 轮</div><div class="q">${esc(it.query)}</div></div><div class="row">${cols.join('')}</div>`,
      { waitUntil: 'load' },
    );
    await page.screenshot({ path: path.join(dir, compareName(chat.chatId, it.turn)), fullPage: true });
  }
  await page.setViewportSize(deviceOf(b).viewport);
}

export async function shutdown() {
  await browser?.close().catch(() => {});
}
