// 本地网页服务：labelplus 评估页批量截图（多环境逐轮）、对比评估（单条/批量）、整体分析、Excel / JSONL 导出
// 启动：npm start，然后浏览器打开 http://127.0.0.1:3230
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lp from './lib/labelplus.mjs';
import * as login from './lib/login.mjs';
import * as share from './lib/share.mjs';
import * as store from './lib/store.mjs';
import { GSB, gsbPref } from './lib/store.mjs';
import * as capture from './lib/capture.mjs';
import * as evaluate from './lib/evaluate.mjs';
import { exportBatch, exportJsonl } from './lib/excel.mjs';
import { CHROME_PATH } from './lib/chrome.mjs';
import sharp from 'sharp';
import { DEFAULT_COMPARE_PROMPT, DEFAULT_SINGLE_PROMPT, DEFAULT_SUMMARY_PROMPT, DEFAULT_FIELDS, DEFAULT_LABELS, EFFORTS, chat, fieldsOf, normalizeEval } from './lib/vlm.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3230);
// 默认只监听本机：服务无鉴权，配置里还有 API Key 和 Cookie。部署到开发机/服务器时用 HOST=0.0.0.0
const HOST = process.env.HOST || '127.0.0.1';
// 服务器模式：监听的不是回环地址，说明是给同事一起用的。此时
//   1) 不再在每个局域网 IP 上额外监听（0.0.0.0 已全覆盖，重复绑定会抢端口）
//   2) 远程访问默认是协作者，只有带了 owner 口令才算发起人
//   3) 没有显示器，弹窗登录不可用
const SERVER_MODE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const CONFIG_FILE = process.env.LABELPLUS_CONFIG || path.join(ROOT, 'config.json');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const CHROME = '/Applications/Google Chrome.app';
const OWNER_COOKIE = 'lp_owner'; // 发起人口令登录后写的 Cookie
// 前端版本号：public 下文件的修改时间 + 大小。每次请求现算，文件一改，所有已打开的页面（含协作的同事）就会自动刷新
function buildId() {
  try {
    return fs.readdirSync(path.join(ROOT, 'public')).sort().map((f) => {
      const st = fs.statSync(path.join(ROOT, 'public', f));
      return `${f}:${st.mtimeMs}:${st.size}`;
    }).join('|');
  } catch {
    return '';
  }
}

// ---------- 配置 ----------
const CONFIG_KEYS = ['baseUrl', 'model', 'reasoningEffort', 'judgePrompt', 'singlePrompt', 'summaryPrompt', 'cacheControl', 'captureConcurrency', 'captureRetries', 'evalConcurrency', 'evalRetries', 'autoRetryMinutes',
  'field_gsb', 'field_preference', 'field_summary', 'field_dimensions', 'fieldLabels'];
const FIELD_KEYS = CONFIG_KEYS.filter((k) => k.startsWith('field'));
const DEFAULTS = { captureConcurrency: 3, captureRetries: 2, evalConcurrency: 3, evalRetries: 2, reasoningEffort: 'auto', autoRetryMinutes: 10 };

function loadConfig() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { baseUrl: '', apiKey: '', model: '', cookie: '', ...DEFAULTS };
  }
}
const writeConfig = (cfg) => fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
const mask = (k) => (k ? `${k.slice(0, 4)}****${k.slice(-4)}` : '');

// 发起人口令：存在 config.json 的 ownerToken 里（不在 CONFIG_KEYS 里，页面读不到也改不了）。
// 没有就随机生成一次，写盘时保持 600 权限
// guestToken 是「只读链接」的口令；协作者的管理见 /api/collaborators
function ensureOwnerToken() {
  const cfg = loadConfig();
  const next = { ...cfg };
  let changed = false;
  if (!cfg.ownerToken) {
    next.ownerToken = crypto.randomBytes(12).toString('base64url');
    changed = true;
    console.log(`[owner] 已生成发起人口令：${next.ownerToken}`);
    console.log(`[owner] 以发起人身份进入：http://<本机地址>:${PORT}/?owner=${next.ownerToken}`);
  }
  if (!cfg.guestToken) {
    next.guestToken = crypto.randomBytes(12).toString('base64url');
    changed = true;
    console.log(`[guest] 已生成只读链接口令：${next.guestToken}`);
    console.log(`[guest] 只能看和导出的链接：http://<本机地址>:${PORT}/?s=${next.guestToken}`);
  }
  // 发起人密码：只存哈希，明文只在生成时打印这一次
  // salt 和 hash 必须成对，缺一个都重新生成（曾经出现过两次启动交错、只写入一半的情况）
  if (!cfg.ownerPasswordHash || !cfg.ownerPasswordSalt) {
    const pw = crypto.randomBytes(9).toString('base64url'); // 12 位，够随机也够好抄
    const salt = crypto.randomBytes(16).toString('hex');
    next.ownerPasswordSalt = salt;
    next.ownerPasswordHash = hashPassword(pw, salt);
    changed = true;
    console.log(`[owner] 已生成发起人密码：${pw}`);
    console.log('[owner] 打开站点首页输入它即可获得管理员权限；忘了就 node reset-password.mjs');
  }
  if (changed) writeConfig(next);
  return next;
}

// 远程请求带了正确的 owner Cookie 才算发起人
const ownerCookieOk = (req) => {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${OWNER_COOKIE}=([^;]+)`));
  return share.sameToken(m ? decodeURIComponent(m[1]) : '', loadConfig().ownerToken || '');
};

function publicConfig(cfg) {
  return {
    ...Object.fromEntries(CONFIG_KEYS.map((key) => [key, cfg[key] ?? ''])),
    cacheControl: !!cfg.cacheControl,
    defaultComparePrompt: DEFAULT_COMPARE_PROMPT,
    defaultSinglePrompt: DEFAULT_SINGLE_PROMPT,
    defaultSummaryPrompt: DEFAULT_SUMMARY_PROMPT,
    defaultFields: DEFAULT_FIELDS,
    defaultLabels: DEFAULT_LABELS,
    hasKey: !!cfg.apiKey,
    keyMask: mask(cfg.apiKey),
    hasCookie: !!cfg.cookie,
    cookieMask: cfg.cookie ? `${cfg.cookie.slice(0, 24)}…（${cfg.cookie.length} 字符）` : '',
    cookieSavedAt: cfg.cookieSavedAt || null,
  };
}

store.load();
// 已有评估按当前的字段映射与显示名重新解析、排版；只用保存的模型原文，不重新调用模型。启动时和改了字段设置后各跑一次
function rerenderEvals() {
  const fields = fieldsOf(loadConfig());
  let n = 0;
  for (const b of store.all()) {
    let changed = false;
    const names = (e) => (e.envs || b.envs.map((x) => x.id)).map((id) => b.envs.find((x) => x.id === id)?.name || String(id));
    for (const it of b.items) {
      for (const e of [it.eval, ...Object.values(it.envEvals || {})]) {
        if (e?.status !== 'done' || !e.raw) continue;
        const r = normalizeEval(e.raw, names(e), fields);
        const next = { kind: r.kind, text: r.text, dims: r.dims, scores: r.scores, pref: r.pref, gsb: r.gsb, score: r.score, data: r.data ?? null };
        if (Object.entries(next).some(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(e[k] ?? null))) {
          Object.assign(e, next);
          changed = true;
          n++;
        }
      }
    }
    if (changed) store.save(b);
  }
  return n;
}
rerenderEvals();
evaluate.init(loadConfig);
// 口令/密码在监听成功后再生成（见下面 listen 回调）：
// 如果端口被占导致启动失败，不该把 config.json 里的凭据换掉

// ---------- Cookie：手动粘贴，或用专用 Chrome 登录后自动读取 / 过期自动续期 ----------
const saveCookie = (cookie) => writeConfig({ ...loadConfig(), cookie, cookieSavedAt: new Date().toISOString() });
const recentLink = () => store.all()[0]?.source.link || '';
// 接口返回 JSON 即视为已登录（chat 不存在之类的业务错误不算 Cookie 问题）
async function verifyCookie(cookie, link) {
  const l = lp.parseLink(link) || { chatId: 0, evaluationId: 0 };
  try {
    await lp.baseInfo(cookie, l.chatId, l.evaluationId);
  } catch (e) {
    if (e instanceof lp.CookieError) throw e;
  }
}
async function refreshCookie() {
  const link = recentLink();
  const cookie = await login.silentRefresh({ link, verify: (c) => verifyCookie(c, link) });
  if (!cookie) return false;
  saveCookie(cookie);
  return true;
}
capture.init(loadConfig, { refresh: refreshCookie });

// 可标注名单：留空=所有拿到分享链接的人都能标；填了名字就只允许这些人标，其余只能看
// 能不能写标注：
//   owner 全权；
//   口令绑定的协作者看它自己的 canEdit；
//   只读链接（viewer）在服务器模式下永远不能写；
//   本机模式保留原来的「可标注名单」逻辑（名字由页面自报）
// 权限只看链接：发起人全权限；只读链接永远不能标；协作者按链接里的 canEdit。
// 没有身份（没带任何口令）一律只读 —— 名单那套已废弃，避免和链接权限打架。
function canWrite(ident) {
  if (ident?.role === 'owner') return true;
  if (!ident || ident.kind === 'viewer') return false;
  return !!ident.canEdit;
}

// 拼对外链接用的基地址：发起人如果是从 127.0.0.1（IDE 端口转发）打开的，
// 直接用 req.headers.host 会把 127.0.0.1 发给同事，那个地址他们打不开
const PUBLIC_BASE = (process.env.LABELPLUS_PUBLIC_BASE || '').replace(/\/+$/, '');
function publicBase(req) {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  const host = String(req.headers.host || '');
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(host)) return `http://${host}`;
  const ip = share.lanAddresses()[0];
  return ip ? `http://${ip}:${PORT}` : `http://${host}`;
}

// 发起人密码：只存 scrypt 哈希（config.json 600）。首次启动随机生成并打印一次；
// 忘了就 `node reset-password.mjs` 重设。输入正确后发 owner Cookie，效果等同 ?owner= 链接
const PASSWORD_HASH_KEY = 'ownerPasswordHash';
const PASSWORD_SALT_KEY = 'ownerPasswordSalt';

function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
function setOwnerPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const cfg = loadConfig();
  writeConfig({ ...cfg, [PASSWORD_SALT_KEY]: salt, [PASSWORD_HASH_KEY]: hashPassword(pw, salt) });
}
function checkOwnerPassword(pw) {
  const cfg = loadConfig();
  if (!cfg[PASSWORD_HASH_KEY] || !cfg[PASSWORD_SALT_KEY]) return false;
  const got = Buffer.from(hashPassword(pw, cfg[PASSWORD_SALT_KEY]), 'hex');
  const want = Buffer.from(cfg[PASSWORD_HASH_KEY], 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// 密码猜错次数限制：同一 IP 连续 5 次错就锁 30 秒，避免被穷举
const loginFails = new Map(); // ip -> { n, until }
function loginLocked(ip) {
  const r = loginFails.get(ip);
  if (!r) return 0;
  if (r.until && Date.now() < r.until) return Math.ceil((r.until - Date.now()) / 1000);
  return 0;
}
function noteLoginFail(ip) {
  const r = loginFails.get(ip) || { n: 0, until: 0 };
  r.n++;
  if (r.n >= 5) {
    r.until = Date.now() + 30000;
    r.n = 0;
  }
  loginFails.set(ip, r);
}

const LOGIN_PAGE = `<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>labelplus 对比截图与评估 · 登录</title>
<style>
  body{font:15px/1.6 -apple-system,"PingFang SC",sans-serif;background:#f8fafc;color:#1f2937;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px;box-sizing:border-box}
  form{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px 26px;width:340px;max-width:100%;box-shadow:0 4px 18px rgba(15,23,42,.06)}
  h1{font-size:17px;margin:0 0 6px} p{font-size:13px;color:#6b7280;margin:0 0 18px}
  input{width:100%;box-sizing:border-box;font:inherit;padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px}
  button{width:100%;margin-top:12px;font:inherit;padding:9px;border:0;border-radius:8px;background:#2b7de9;color:#fff;cursor:pointer}
  button:disabled{background:#94a3b8;cursor:default}
  #msg{color:#c00;font-size:13px;min-height:18px;margin-top:10px}
</style>
<form id="f">
  <h1>labelplus 对比截图与评估</h1>
  <p>输入发起人密码进入。协作者请直接打开收到的专属链接。</p>
  <input id="pw" type="password" placeholder="密码" autocomplete="current-password" autofocus />
  <button id="go" type="submit">进入</button>
  <div id="msg"></div>
</form>
<script>
const f = document.getElementById('f'), pw = document.getElementById('pw'), go = document.getElementById('go'), msg = document.getElementById('msg');
f.onsubmit = async (e) => {
  e.preventDefault();
  go.disabled = true; msg.textContent = '';
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw.value }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || '登录失败');
    location.href = '/';
  } catch (err) {
    msg.textContent = err.message;
    go.disabled = false;
    pw.select();
  }
};
</script></html>`;

// ---------- 身份 ----------
// 三种身份：owner（发起人）、collaborator（每人一个口令，名字和权限都绑在口令上）、viewer（只读链接）
// 协作者的名字由口令决定，页面上的 X-Labeler 只在没有绑定时兜底，所以改名字冒充不了别人
const tokenOf = (url, req) => url.searchParams.get('s') || share.cookieToken(req);

function identify(url, req) {
  // 发起人的名字不绑定：用他在页面上填的那个（存 localStorage），没填就记「发起人」
  if (isLocalReq(req) || ownerCookieOk(req)) return { role: 'owner', name: '', canEdit: true, kind: 'owner' };
  const cfg = loadConfig();
  const tok = tokenOf(url, req);
  if (!tok) return null;
  if (share.sameToken(tok, cfg.guestToken || '')) return { role: 'guest', name: '', canEdit: false, kind: 'viewer' };
  for (const [t, p] of Object.entries(cfg.collaborators || {})) {
    if (share.sameToken(tok, t)) return { role: 'guest', name: p.name, canEdit: !!p.canEdit, kind: 'collaborator' };
  }
  return null;
}

// ---------- 视图数据 ----------
function counts(b) {
  const c = { total: b.items.length, chats: b.chats.length, done: 0, failed: 0, queued: 0, pending: 0, evaluated: 0, rated: 0 };
  for (const it of b.items) {
    if (it.status === 'done') c.done++;
    else if (it.status === 'failed') c.failed++;
    else if (['queued', 'shooting'].includes(it.status)) c.queued++;
    else c.pending++;
    if (it.eval?.status === 'done') c.evaluated++;
    if (Object.values(it.envEvals || {}).some((e) => e?.status === 'done')) c.envEvaluated = (c.envEvaluated || 0) + 1;
    if (it.manual?.pref || it.manual?.rating) c.rated++;
  }
  return c;
}

const brief = (b) => ({
  id: b.id, name: b.name, createdAt: b.createdAt, envs: b.envs, evaluationId: b.source.evaluationId,
  counts: counts(b), enumStatus: b.enum.status, summaryStatus: b.summary?.status || null,
});

function tokenStats(b) {
  const s = { prompt: 0, cached: 0, completion: 0, calls: 0 };
  for (const u of [...b.items.flatMap((i) => [i.eval, ...Object.values(i.envEvals || {})]), b.summary]) {
    if (!u?.usage) continue;
    s.calls++;
    s.prompt += u.usage.prompt_tokens || u.usage.input_tokens || 0;
    s.completion += u.usage.completion_tokens || u.usage.output_tokens || 0;
    s.cached += u.cachedTokens || 0;
  }
  return s;
}

function full(b) {
  const v = (it) => `?v=${encodeURIComponent(it.shotAt || '')}`;
  return {
    ...b,
    chats: undefined,
    counts: counts(b),
    tokens: tokenStats(b),
    evalPending: evaluate.pending(b.id),
    capturePending: capture.pending(b.id),
    items: b.items.map((it) => ({
      ...it,
      images: Object.fromEntries(Object.entries(it.shots || {}).map(([env, f]) => [env, store.imageUrl(b.id, f) + v(it)])),
      compareImage: it.compare ? store.imageUrl(b.id, it.compare) + v(it) : null,
      chatError: b.chats.find((c) => c.chatId === it.chatId)?.error || null,
    })),
  };
}

function mustBatch(id) {
  const b = store.get(id);
  if (!b) throw Object.assign(new Error('批次不存在'), { code: 404 });
  return b;
}

// 按 ids 或范围选条目：failed / unfinished（未成功）/ all
function pickIds(b, body) {
  if (Array.isArray(body.ids) && body.ids.length) return body.ids.map(Number);
  const f = { failed: (it) => it.status === 'failed', unfinished: (it) => it.status !== 'done', all: () => true }[body.scope];
  if (!f) throw new Error('请先选择条目');
  return b.items.filter(f).map((it) => it.id);
}
// 截图以 chat 为单位：选中某一轮即重截它所在的整段对话
const pickChats = (b, body) => [...new Set(pickIds(b, body).map((id) => b.items.find((i) => i.id === id)?.chatId).filter(Boolean))];

function parseSource(body) {
  const link = lp.parseLink(body.link);
  if (!link) throw new Error('链接里没找到 /labelplus/task/chat/query/<chat_id>/<evaluation_id>');
  return link;
}

// 回传的截图是 base64 PNG（可带 data:image/png;base64, 前缀）。校验魔数，避免把非图片写进 batch
function decodePng(v, what) {
  const s = String(v || '').replace(/^data:image\/png;base64,/, '');
  const buf = Buffer.from(s, 'base64');
  if (buf.length < 8 || buf[0] !== 0x89 || buf.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${what} 不是有效的 PNG`);
  return buf;
}
// ---------- 路由 ----------
const routes = [
  ['GET', '/api/config', () => publicConfig(loadConfig())],
  ['POST', '/api/config', ({ body }) => {
    const cfg = loadConfig();
    const fieldsBefore = JSON.stringify(FIELD_KEYS.map((k) => cfg[k] ?? ''));
    for (const k of CONFIG_KEYS) if (k in body) cfg[k] = typeof body[k] === 'string' ? body[k].trim() : body[k];
    const num = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) && v !== '' ? Math.round(Number(v)) : d));
    cfg.captureConcurrency = num(cfg.captureConcurrency, 1, 6, DEFAULTS.captureConcurrency);
    cfg.captureRetries = num(cfg.captureRetries, 0, 5, DEFAULTS.captureRetries);
    cfg.evalConcurrency = num(cfg.evalConcurrency, 1, 8, DEFAULTS.evalConcurrency);
    cfg.evalRetries = num(cfg.evalRetries, 0, 5, DEFAULTS.evalRetries);
    cfg.autoRetryMinutes = num(cfg.autoRetryMinutes, 0, 120, DEFAULTS.autoRetryMinutes);
    cfg.reasoningEffort = EFFORTS.includes(cfg.reasoningEffort) ? cfg.reasoningEffort : 'auto';
    cfg.cacheControl = !!cfg.cacheControl;
    if (body.apiKey) cfg.apiKey = body.apiKey.trim(); // 留空表示保留原 Key
    writeConfig(cfg);
    // 字段映射或显示名改了：已有评估按新设置重新排版
    const rerendered = fieldsBefore !== JSON.stringify(FIELD_KEYS.map((k) => cfg[k] ?? '')) ? rerenderEvals() : 0;
    return { ...publicConfig(cfg), rerendered };
  }],
  ['POST', '/api/config/test', async () => {
    const { text } = await chat(loadConfig(), [{ role: 'user', content: '请只回复：ok' }]);
    return { reply: text.slice(0, 100) };
  }],
  // 保存 Cookie（可粘贴整段 cURL）；给了链接就顺便验证一次。保存后自动继续因 Cookie 暂停的任务
  ['POST', '/api/cookie', async ({ body }) => {
    const cookie = lp.extractCookie(body.cookie);
    if (!cookie.includes('=')) throw new Error('没认出 Cookie，请粘贴整段 Cookie 或「Copy as cURL」的命令');
    const link = body.link && lp.parseLink(body.link);
    if (link) await lp.baseInfo(cookie, link.chatId, link.evaluationId);
    saveCookie(cookie);
    capture.resume();
    return { ok: true, verified: !!link };
  }],
  // 打开专用 Chrome 窗口登录 labelplus，登录成功后自动保存 Cookie 并关闭窗口
  ['POST', '/api/cookie/login', async ({ body }) => {
    // 服务器上没有显示器，弹不出登录窗口：直接拒绝，让用户走「手动粘贴 Cookie」
    if (SERVER_MODE) throw new Error('服务器模式不支持弹窗登录，请手动粘贴 Cookie');
    const link = body.link || recentLink();
    return login.openLogin({
      link,
      verify: (c) => verifyCookie(c, link),
      save: (c) => {
        saveCookie(c);
        capture.resume();
      },
    });
  }],
  // 不弹窗口，用上次登录留下的单点登录会话续期
  ['POST', '/api/cookie/refresh', async () => {
    if (!(await refreshCookie())) throw new Error('自动续期失败，请点「登录获取」重新登录');
    capture.resume();
    return { ok: true };
  }],
  ['GET', '/api/status', ({ role, req, ident, user, canEdit }) => ({
    labelplus: true,
    role,
    canWrite: canEdit,
    identity: ident?.kind || (role === 'owner' ? 'owner' : 'viewer'), // owner / collaborator / viewer
    me: ident?.name || '', // 只有协作者有绑定名字；发起人为空，前端用他自己设的名字
    build: buildId(),
    serverMode: SERVER_MODE, // 服务器模式：前端据此隐藏「弹窗登录」这类只在本机有意义的入口
    chrome: !!CHROME_PATH || fs.existsSync(CHROME),
    cookie: !!loadConfig().cookie,
    login: login.state,
    share: { enabled: true, online: share.online() },
    display: fieldsOf(loadConfig()), // 字段映射与显示名，前端据此按字段分块渲染
    capture: { ...capture.state, queue: capture.pending() },
  })],
  ['POST', '/api/capture/resume', () => (capture.resume(), { ok: true })],
  ['POST', '/api/parse', async ({ body }) => {
    const src = parseSource(body);
    const { chatId, evaluationId } = src;
    const turnsOnly = body.targets != null && body.turnsOnly === true;
    const info = await lp.chatInfo(loadConfig().cookie, chatId, evaluationId, { turnsOnly, preview: body.targets != null });
    let preview;
    if (body.targets != null) {
      preview = [];
      const chats = new Map([[chatId, info]]);
      for (const [idx, raw] of String(body.targets).split(/\r?\n/).entries()) {
        if (!raw.trim()) continue;
        const [query, url, requestedTurn, ...extra] = raw.split('\t').map(x => x.trim());
        const link = lp.parseLink(url);
        if (!query || !link || extra.length || link.evaluationId !== evaluationId) throw new Error(`第 ${idx + 1} 行：请填写同一评估任务的 query 和 URL`);
        if (!chats.has(link.chatId)) chats.set(link.chatId, await lp.chatInfo(loadConfig().cookie, link.chatId, evaluationId, { turnsOnly: true, preview: true }));
        const data = chats.get(link.chatId);
        const qid = new URL(url, 'http://label.invalid').searchParams.get('qid');
        const options = data.turns.map((text, i) => ({ text, turn: i + 1, prev: data.turns[i - 1] || '', id: data.queryIds[i] }));
        const hits = options.filter(o => o.text.trim() === query);
        const byId = qid ? options.filter(o => o.id === qid) : [];
        const candidates = hits.length && (!byId.length || hits.some(o => byId.includes(o))) ? hits : options;
        const match = requestedTurn ? hits.find(o => o.turn === Number(requestedTurn))
          : qid && byId.length ? (byId.length === 1 && hits.includes(byId[0]) ? byId[0] : null)
          : hits.length === 1 ? hits[0] : null;
        preview.push({ line: idx + 1, query, url, turn: match?.turn || 0, candidates });
      }
    }
    return {
      preview,
      chatId, evaluationId, device: src.device || 'mobile', pos: info.pos, total: info.total, turns: info.turns,
      envs: info.pages.map((p) => ({ id: p.envId, name: p.envName })),
      batches: turnsOnly ? [] : store.all().filter((b) => b.source.evaluationId === evaluationId).map(brief),
    };
  }],

  ['GET', '/api/batches', () => store.all().map(brief)],
  ['POST', '/api/batches', async ({ body }) => {
    const src = parseSource(body);
    const { evaluationId } = src;
    const targeted = body.mode === 'targets';
    // fromFirst：不从链接这一条，而是从评估的第 1 条开始（与 labelplus 里看到的顺序一致）
    const chatId = !targeted && body.fromFirst ? await lp.firstChat(loadConfig().cookie, src.chatId, evaluationId) : src.chatId;
    const cookie = loadConfig().cookie;
    const info = await lp.chatInfo(cookie, chatId, evaluationId, { reusePreview: targeted });
    const all = info.pages.map((p) => ({ id: p.envId, name: p.envName }));
    // 环境顺序即对比顺序：第一个是 A（通常为基线），第二个是 B
    const order = (Array.isArray(body.envIds) ? body.envIds.map(Number) : []).filter((id) => targeted || all.some((e) => e.id === id));
    const envs = order.length ? order.map((id) => all.find((e) => e.id === id) || { id, name: String(body.envNames?.[id] || `环境 ${id}`) }) : all;
    if (!envs.length) throw new Error('这条 chat 没有可截图的环境');
    const selected = new Map();
    if (targeted) {
      const rows = Array.isArray(body.rows) ? body.rows.map(r => [String(r.query ?? '').trim(), r.url, r.turn]) :
        String(body.targets || '').trim().split(/\r?\n/).map(line => line.split('\t').map(s => s.trim()));
      const infos = new Map([[chatId, info]]);
      const ids = [...new Set(rows.map(([, url]) => lp.parseLink(url)).filter(l => l?.evaluationId === evaluationId && l.chatId !== chatId).map(l => l.chatId))];
      for (let i = 0; i < ids.length; i += 4) {
        await Promise.all(ids.slice(i, i + 4).map(async id => infos.set(id, await lp.chatInfo(cookie, id, evaluationId, { reusePreview: true }))));
      }
      for (const [idx, [q, url, turn, ...extra]] of rows.entries()) {
        if (!q && !url) continue;
        const link = lp.parseLink(url);
        const row = body.rows?.[idx];
        const line = Number.isSafeInteger(row?.line) && row.line > 0 ? row.line : idx + 1;
        const error = msg => new Error(`第 ${line} 行：${msg}`);
        if (!q || !link || extra.length) throw error('需要 query、URL 两列，可选第三列为原始轮次');
        if (link.evaluationId !== evaluationId) throw error('不同评估任务请分批导入');
        if (!selected.has(link.chatId)) {
          const data = infos.get(link.chatId);
          selected.set(link.chatId, { data, rounds: new Set(), lines: new Map() });
        }
        const { data, rounds, lines } = selected.get(link.chatId);
        const hits = data.turns.flatMap((text, i) => text.trim() === q ? [i + 1] : []);
        if (!hits.length) throw error('该对话中没有完全匹配的 query');
        if (!turn && hits.length > 1) throw error(`匹配到第 ${hits.join('、')} 轮，请在第三列指定轮次`);
        const chosen = turn ? Number(turn) : hits[0];
        if (!hits.includes(chosen)) throw error('指定轮次与 query 不一致');
        if (body.rows?.[idx]?.id && body.rows[idx].id !== data.queryIds[chosen - 1]) throw error('轮次数据已变化，请重新解析');
        rounds.add(chosen);
        if (!lines.has(chosen)) lines.set(chosen, []);
        lines.get(chosen).push(line);
      }
      if (!selected.size) throw new Error('请粘贴要截图的 query 和 URL');
    }
    const limit = Math.max(0, Math.round(Number(body.limit) || 0));
    const b = store.create({
      name: String(body.name || '').trim(),
      // labelplus 只能走 http 访问（https 打不开），链接统一存成 http，
      // 否则界面上「打开 labelplus」按钮会跳到一个打不开的地址
      source: { link: String(body.link).trim().replace(/^https:\/\//i, 'http://'), evaluationId, startChatId: chatId, limit, envIds: envs.map((e) => e.id), trim: body.trim !== false, device: body.device === 'pc' || body.device === 'mobile' ? body.device : src.device || 'mobile' },
      envs,
    });
    if (targeted) {
      b.source.mode = 'targets';
      for (const { data, rounds, lines } of selected.values()) {
        const pages = envs.map(e => data.pages.find(p => e.id === p.envId)).filter(Boolean);
        const chat = store.addChat(b, { ...data, pages }, rounds);
        const missing = envs.filter(e => !pages.some(p => p.envId === e.id)).map(e => e.id);
        if (!pages.length) chat.status = 'unavailable';
        for (const it of store.chatItems(b, data.chatId)) {
          it.sourceLines = lines.get(it.turn);
          it.missingEnvIds = missing;
          if (!pages.length) Object.assign(it, { status: 'unavailable', error: '无可截图环境' });
        }
      }
      Object.assign(b.enum, { status: 'done', next: null, count: selected.size, total: selected.size, remaining: 0 });
      store.save(b);
      capture.enqueue(b.id, [...selected.keys()]);
      return brief(b);
    }
    capture.startEnumerate(b.id);
    return brief(b);
  }],
  ['GET', '/api/batches/:id', ({ id }) => full(mustBatch(id))],
  ['PATCH', '/api/batches/:id', ({ id, body }) => {
    const b = mustBatch(id);
    if (body.name) b.name = String(body.name).trim();
    store.save(b);
    return brief(b);
  }],
  ['DELETE', '/api/batches/:id', ({ id }) => {
    mustBatch(id);
    capture.stopEnumerate(id);
    capture.cancel(id);
    evaluate.cancel(id);
    store.remove(id);
    return { ok: true };
  }],
  ['POST', '/api/batches/:id/enumerate', ({ id }) => (capture.startEnumerate(mustBatch(id).id), { ok: true })],
  ['POST', '/api/batches/:id/enumerate/stop', ({ id }) => (capture.stopEnumerate(mustBatch(id).id), { ok: true })],
  // 补充截图：给了链接就从那一条开始，否则接着上次的位置；more=0 取到最后。已截过的对话自动跳过
  ['POST', '/api/batches/:id/extend', async ({ id, body }) => {
    const b = mustBatch(id);
    if (b.source.mode === 'targets') throw new Error('按清单截图的批次不支持顺序补拉，请新建清单批次');
    let chatId = null;
    if (String(body.link || '').trim()) {
      const l = parseSource(body);
      if (l.evaluationId !== b.source.evaluationId) throw new Error(`这条链接属于 evaluation ${l.evaluationId}，和本批次（${b.source.evaluationId}）不是同一个评估，请新建批次`);
      chatId = l.chatId;
    }
    if (body.fromFirst) chatId = await lp.firstChat(loadConfig().cookie, chatId || b.source.startChatId, b.source.evaluationId);
    capture.extend(b.id, { chatId, more: Math.max(0, Math.round(Number(body.more) || 0)) });
    return brief(b);
  }],
  ['PATCH', '/api/batches/:id/items/:itemId', ({ id, itemId, body, user, role, canEdit }) => {
    const b = mustBatch(id);
    const it = b.items.find((x) => x.id === Number(itemId));
    if (!it) throw new Error('条目不存在');
    if (body.manual) {
      const m = body.manual;
      if (!canEdit) throw Object.assign(new Error('你没有标注权限（发起人没给你可编辑的链接），只能查看和导出'), { code: 403 });
      // 多人分别标注：按标注人分开存，分数取平均作为汇总；同一个人多次修改覆盖自己的那份
      const gsbIn = 'gsb' in m;
      const gsb = gsbIn ? (GSB.includes(Number(m.gsb)) && m.gsb !== null && m.gsb !== '' ? Number(m.gsb) : null) : undefined;
      const quIn = 'quScore' in m;
      const quScore = quIn ? (Number.isInteger(Number(m.quScore)) && Number(m.quScore) >= 0 && Number(m.quScore) <= 3 && m.quScore !== '' && m.quScore !== null ? Number(m.quScore) : null) : undefined;
      store.setManual(it, user, {
        ...(gsbIn ? { gsb } : {}),
        ...(quIn ? { quScore } : {}),
        ...('quNote' in m ? { quNote: String(m.quNote ?? '') } : {}),
        ...('rating' in m ? { rating: ['good', 'ok', 'bad'].includes(m.rating) ? m.rating : null } : {}),
        ...('pref' in m && !gsbIn ? { gsb: m.pref === 'same' ? 0 : m.pref === 'A' ? -1 : m.pref === 'B' ? 1 : null } : {}),
        ...('note' in m ? { note: String(m.note ?? '') } : {}),
      });
      b.summary = null;
    }
    store.upd(it);
    store.save(b);
    return { ok: true, manual: it.manual, manuals: it.manuals };
  }],
  // 轻量同步：只返回 since 之后改过的人工标注，协作时每几秒拉一次，不用整批重新下载
  // 增量刷新：只返回 since 之后变过的条目 + 批次级状态，页面不用每次重下整批
  ['GET', '/api/batches/:id/updates', ({ id, query }) => {
    const b = mustBatch(id);
    const since = query.get('since') || '';
    const v = (it) => `?v=${encodeURIComponent(it.shotAt || '')}`;
    return {
      now: new Date().toISOString(),
      counts: counts(b), enum: b.enum, summary: b.summary,
      evalPending: evaluate.pending(b.id), capturePending: capture.pending(b.id),
      items: b.items.filter((i) => (i.upd || '') > since).map((it) => ({
        ...it,
        images: Object.fromEntries(Object.entries(it.shots || {}).map(([env, f]) => [env, store.imageUrl(b.id, f) + v(it)])),
        compareImage: it.compare ? store.imageUrl(b.id, it.compare) + v(it) : null,
        chatError: b.chats.find((c) => c.chatId === it.chatId)?.error || null,
      })),
    };
  }],
  ['GET', '/api/batches/:id/manual', ({ id, query }) => {
    const b = mustBatch(id);
    const since = query.get('since') || '';
    return { now: new Date().toISOString(), items: b.items.filter((i) => i.manual?.at && i.manual.at > since).map((i) => ({ id: i.id, manual: i.manual, manuals: i.manuals || {} })) };
  }],

  // ---------- 远程截图工人（Mac 上跑 capture-worker.mjs）用的两个接口 ----------
  // 待截对话：只有发起人能取。worker 拉这个列表 → 本地用 Chrome 截 → POST 回来
  ['GET', '/api/batches/:id/pending-chats', ({ id, query, role }) => {
    mustOwner(role);
    const b = mustBatch(id);
    const limit = Math.max(0, Math.round(Number(query.get('limit')) || 0));
    const chats = b.chats
      .filter((c) => c.status !== 'done' && c.status !== 'unavailable')
      .slice(0, limit || undefined)
      .map((c) => {
        const items = store.chatItems(b, c.chatId);
        return {
          chatId: c.chatId,
          pos: c.pos,
          status: c.status,
          tries: c.tries || 0,
          error: c.error || null,
          turns: items.length,
          // 每轮的问题：拼对比图时标题要用到，不然 worker 拼出来的图和服务器截图不一致
          queries: items.map((it) => it.query),
          turnNumbers: items.map(it => it.turn),
          completeEnvs: c.pages.length === b.envs.length,
          pages: (c.pages || []).map((p) => ({ envId: p.envId, envName: p.envName, pageKey: p.pageKey, state: p.state })),
        };
      });
    return { batchId: b.id, evaluationId: b.source.evaluationId, device: b.source.device || 'mobile', trim: b.source.trim !== false, chats };
  }],
  // 回传截图：按现有命名落盘（c<chat>_e<env>_t<turn>.png / c<chat>_t<turn>_cmp.png），
  // 只改截图相关字段；manual 与 envEvals 一律保留（远程回传不该抹掉别人已经做过的标注和评估）
  ['POST', '/api/batches/:id/import-shots', ({ id, body, role }) => {
    mustOwner(role);
    const b = mustBatch(id);
    const chat = b.chats.find((c) => c.chatId === Number(body.chatId));
    if (!chat) throw Object.assign(new Error('这个批次里没有这段对话'), { code: 404 });
    const envIds = new Set((chat.pages || []).map((p) => p.envId));
    const dir = store.batchDir(b.id);
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const items = store.chatItems(b, chat.chatId);
    const shots = body.shots || {};
    // compare 支持两种写法：字符串（只截了一轮时用）/ { [turn]: base64 }
    const cmpOf = (turn) => (typeof body.compare === 'string' ? body.compare : body.compare?.[turn] || body.compare?.[String(turn)]);
    let turns = 0;
    let files = 0;
    for (const it of items) {
      const perEnv = shots[it.turn] || shots[String(it.turn)];
      const cmpRaw = cmpOf(it.turn);
      if (!perEnv && !cmpRaw) continue;
      const written = { ...(it.shots || {}) };
      for (const [envId, b64] of Object.entries(perEnv || {})) {
        const eid = Number(envId);
        if (!envIds.has(eid)) throw new Error(`环境 ${envId} 不属于这段对话`);
        const file = capture.shotName(chat.chatId, eid, it.turn);
        fs.writeFileSync(path.join(dir, file), decodePng(b64, `环境 ${envId} 第 ${it.turn} 轮`));
        written[eid] = file;
        files++;
      }
      let compare = it.compare || null;
      if (cmpRaw) {
        compare = capture.compareName(chat.chatId, it.turn);
        fs.writeFileSync(path.join(dir, compare), decodePng(cmpRaw, `第 ${it.turn} 轮拼图`));
        files++;
      }
      store.upd(it);
      Object.assign(it, { status: 'done', error: null, shots: written, compare, shotAt: at }); // manual / envEvals 不动
      turns++;
    }
    if (!turns) throw new Error('shots 里没有能对应到轮次的图片（turn 从 1 开始）');
    Object.assign(chat, { status: 'done', error: null, shotAt: at });
    store.save(b);
    return { ok: true, chatId: chat.chatId, turns, files };
  }],
  // ---------- 协作者与权限（只有发起人）----------
  // 每人一条专属链接：名字和「能不能标注」都绑在口令上，页面改名字冒充不了别人
  ['GET', '/api/collaborators', ({ role, req }) => {
    mustOwner(role);
    const cfg = loadConfig();
    const base = publicBase(req);
    return {
      viewLink: cfg.guestToken ? `${base}/?s=${cfg.guestToken}` : null,
      collaborators: Object.entries(cfg.collaborators || {}).map(([token, p]) => ({
        name: p.name, canEdit: !!p.canEdit, createdAt: p.createdAt || null, link: `${base}/?s=${token}`,
      })),
      online: share.online(),
    };
  }],
  ['POST', '/api/collaborators', ({ role, req, body }) => {
    mustOwner(role);
    const name = String(body.name || '').trim().slice(0, 30);
    if (!name) throw new Error('请填协作者名字');
    const cfg = loadConfig();
    const collab = { ...(cfg.collaborators || {}) };
    // 同名视为改权限，保留原口令：同事手上那条链接不会突然失效
    const exist = Object.entries(collab).find(([, p]) => p.name === name);
    const token = exist ? exist[0] : crypto.randomBytes(12).toString('base64url');
    collab[token] = { name, canEdit: body.canEdit !== false, createdAt: exist ? exist[1].createdAt : new Date().toISOString() };
    writeConfig({ ...cfg, collaborators: collab });
    return { ok: true, name, canEdit: collab[token].canEdit, link: `${publicBase(req)}/?s=${token}` };
  }],
  // 撤销：删掉这个人的口令，他手上的链接立刻失效
  ['DELETE', '/api/collaborators/:name', ({ role, name }) => {
    mustOwner(role);
    const cfg = loadConfig();
    const collab = {};
    let removed = 0;
    for (const [t, p] of Object.entries(cfg.collaborators || {})) {
      if (p.name === name) removed++;
      else collab[t] = p;
    }
    if (!removed) throw Object.assign(new Error('没有这个协作者'), { code: 404 });
    writeConfig({ ...cfg, collaborators: collab });
    return { ok: true, removed };
  }],
  // 改发起人密码（已登录的发起人才能改）
  ['POST', '/api/owner/password', ({ role, body }) => {
    mustOwner(role);
    const pw = String(body.password || '');
    if (pw.length < 6) throw new Error('密码至少 6 位');
    setOwnerPassword(pw);
    return { ok: true };
  }],
  // 让所有浏览器重新登录：换掉 ownerToken，旧 Cookie 和旧 ?owner= 链接全部失效，
  // 当前这个浏览器立刻换上新 Cookie，不用重新输密码
  ['POST', '/api/owner/rotate', ({ role, req, res }) => {
    mustOwner(role);
    const token = crypto.randomBytes(12).toString('base64url');
    writeConfig({ ...loadConfig(), ownerToken: token });
    res.setHeader('Set-Cookie', `${OWNER_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    return { ok: true };
  }],
  // 旧的「局域网分享」入口：现在等价于只读链接，保留读接口给老前端
  ['GET', '/api/share', ({ req }) => {
    const token = loadConfig().guestToken || '';
    return { enabled: true, urls: token ? [`${publicBase(req)}/?s=${token}`] : [], online: share.online() };
  }],
  ['POST', '/api/batches/:id/capture', ({ id, body }) => ({ queued: capture.enqueue(id, pickChats(mustBatch(id), body)) })],
  ['POST', '/api/batches/:id/capture/cancel', ({ id }) => (capture.cancel(id), { ok: true })],
  ['POST', '/api/batches/:id/eval', ({ id, body }) => {
    // envId 为空 = 多环境对比评估；给了 envId = 只评这个环境（单环境打分，结果另存，不覆盖对比评估）
    const envId = body.envId == null || body.envId === '' ? null : Number(body.envId);
    return { queued: evaluate.enqueue(id, pickIds(mustBatch(id), body), envId) };
  }],
  ['POST', '/api/batches/:id/eval/cancel', ({ id }) => (evaluate.cancel(id), { ok: true })],
  ['POST', '/api/batches/:id/summary', async ({ id, body }) => ({ count: await evaluate.runSummary(id, pickIds(mustBatch(id), body)) })],
];

// ---------- HTTP ----------
function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 5 * 1024 * 1024) throw new Error('请求体过大');
  }
  return raw ? JSON.parse(raw) : {};
}

// 图片：支持 ?w=480 返回缩略图（webp，落盘缓存在批次目录的 .thumbs 下）。
// 列表页一屏几十张 500KB~2MB 的 PNG，走缩略图后单张只有几十 KB。
// 图片 URL 都带 ?v=<shotAt> 做版本，所以可以放心长缓存。
const THUMB_WIDTHS = new Set([320, 480, 720, 960]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

async function serveImage(res, abs, url) {
  const ext = path.extname(abs).toLowerCase();
  const w = Number(url.searchParams.get('w') || 0);
  if (THUMB_WIDTHS.has(w) && IMAGE_EXT.has(ext)) {
    const thumbs = path.join(path.dirname(abs), '.thumbs');
    const out = path.join(thumbs, `${path.basename(abs, ext)}@${w}.webp`);
    if (!fs.existsSync(out)) {
      fs.mkdirSync(thumbs, { recursive: true });
      const tmp = `${out}.${process.pid}.tmp`;
      try {
        // 多并发可能同时生成同一张，写临时文件再 rename，谁赢都行
        await sharp(abs).resize({ width: w, withoutEnlargement: true }).webp({ quality: 72 }).toFile(tmp);
        fs.renameSync(tmp, out);
      } catch (e) {
        fs.existsSync(tmp) && fs.rmSync(tmp, { force: true });
        if (!fs.existsSync(out)) return serveFile(res, abs, url); // 生成失败就退回原图
      }
    }
    return sendImage(res, out);
  }
  return serveFile(res, abs, url);
}

function sendImage(res, abs) {
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: 'not found' });
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' });
  fs.createReadStream(abs).pipe(res);
}

function serveFile(res, abs, url) {
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: 'not found' });
  const ext = path.extname(abs).toLowerCase();
  // 截图不会原地改（改了就换文件名/加 ?v=），可以长缓存；html/js 仍要 no-cache 以便前端自动刷新
  const cache = IMAGE_EXT.has(ext) ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache });
  fs.createReadStream(abs).pipe(res);
}

function match(method, pathname) {
  for (const [m, pattern, handler] of routes) {
    if (m !== method) continue;
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    const hit = pathname.match(re);
    if (hit) return { handler, params: Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(hit[i + 1])])) };
  }
  return null;
}

// 协作者（局域网访问）能用的接口：查看、人工标注、导出、看谁在线。其余（设置、Cookie、建批次、截图、模型评估、删除）只有发起人能用
const GUEST_OK = [
  ['GET', /^\/api\/status$/], ['GET', /^\/api\/batches$/], ['GET', /^\/api\/batches\/[^/]+$/], ['GET', /^\/api\/batches\/[^/]+\/manual$/], ['GET', /^\/api\/batches\/[^/]+\/updates$/],
  ['PATCH', /^\/api\/batches\/[^/]+\/items\/\d+$/], ['GET', /^\/api\/batches\/[^/]+\/export(\.jsonl)?$/],
];
const guestAllowed = (method, pathname) =>
  (method === 'GET' && (pathname === '/' || pathname === '/app.js' || pathname.startsWith('/batches/'))) || GUEST_OK.some(([m, re]) => m === method && re.test(pathname));

// 从本机连过来的请求：只有这些地址算「本机」，其余一律按远程处理
const isLocalReq = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
const mustOwner = (role) => {
  if (role !== 'owner') throw Object.assign(new Error('需要发起人口令'), { code: 403 });
};

const handler = (forcedRole) => async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const pathname = url.pathname;
  // forcedRole 只在本机模式的局域网监听里用（那边固定是协作者），其余按口令识别
  const ident = forcedRole ? { role: forcedRole, name: '', canEdit: forcedRole === 'owner', kind: forcedRole } : identify(url, req);
  const role = ident?.role || 'guest';
  // 访问日志：排查「同事说打不开」时能直接看出请求有没有到、被当成谁。
  // 默认关，LABELPLUS_ACCESS_LOG=1 打开
  if (process.env.LABELPLUS_ACCESS_LOG === '1') {
    console.log(`[access] ${new Date().toISOString()} ${req.socket.remoteAddress} ${req.method} ${pathname} role=${role}${ident?.name ? ` name=${ident.name}` : ''}`);
  }
  try {
    // 发起人口令：?owner=口令 → 写 Cookie 后跳回干净地址（免得口令留在地址栏被复制转发出去）
    const qOwner = url.searchParams.get('owner');
    if (qOwner && pathname === '/' && share.sameToken(qOwner, loadConfig().ownerToken || '')) {
      res.writeHead(302, {
        'Set-Cookie': [
          `${OWNER_COOKIE}=${encodeURIComponent(loadConfig().ownerToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          `${share.COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, // 换回发起人身份，清掉协作者 Cookie
        ],
        Location: '/',
      });
      return res.end();
    }
    // 协作者链接：?s= 只读链接或某人专属口令 → 写 Cookie 后跳回干净地址
    // 同时清掉 owner Cookie：谁打开哪条链接，就以那条链接的身份说话（否则浏览器里残留的
    // owner Cookie 会让协作者链接失效，人还是管理员）
    const qs = url.searchParams.get('s');
    if (qs && pathname === '/' && (share.sameToken(qs, loadConfig().guestToken || '') || Object.keys(loadConfig().collaborators || {}).some((t) => share.sameToken(qs, t)))) {
      res.writeHead(302, {
        'Set-Cookie': [
          `${share.COOKIE}=${encodeURIComponent(qs)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          `${OWNER_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        ],
        Location: '/',
      });
      return res.end();
    }
    // 密码登录：不要求当前身份——协作者也能用它「升级」成发起人，成功后清掉协作 Cookie
    if (req.method === 'POST' && pathname === '/api/login') {
      const ip = req.socket.remoteAddress || '';
      const left = loginLocked(ip);
      if (left) return send(res, 429, { error: `密码错误次数过多，请 ${left} 秒后再试` });
      const body = await readBody(req);
      if (!checkOwnerPassword(body.password)) {
        noteLoginFail(ip);
        return send(res, 401, { error: '密码不对' });
      }
      loginFails.delete(ip);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': [
          `${OWNER_COOKIE}=${encodeURIComponent(loadConfig().ownerToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          `${share.COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        ],
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    // 登录页：任何身份都能打开（协作者想切成发起人就点这里）
    if (req.method === 'GET' && pathname === '/login') {
      if (role === 'owner') {
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(LOGIN_PAGE);
    }
    // 服务器模式：认不出身份（没链接、口令不对、已被撤销）→ 首页给密码登录页
    if (SERVER_MODE && !ident) {
      if (req.method === 'GET' && pathname === '/') {
        // 带了 ?s= 却对不上：说明链接被截断或已被撤销，明确告知，别让人以为要输密码
        const bad = url.searchParams.get('s');
        const html = bad
          ? `<p style="font:15px sans-serif;padding:40px;line-height:1.8">这个协作链接无效，可能已被撤销或复制不完整。<br>
             请向发起人重新要一条新链接；<a href="/login">发起人可点这里用密码登录</a>。</p>`
          : LOGIN_PAGE;
        res.writeHead(bad ? 403 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      return send(res, 401, { error: '需要发起人给的链接或密码登录' });
    }
    // （/login 已在上面统一处理，这里不再重定向）
    // 本机模式（127.0.0.1）保持原样：协作者必须带分享口令。
    // 服务器模式下远程访问本身就是协作者身份，不再要求分享令牌，写入权限由「可标注名单」控制
    // 本机模式：局域网上没带任何口令的请求不给看（数据只对拿到链接的人开放）。
    // 带了协作者/只读口令的请求，identify 已经给出身份；服务器模式不再额外要求口令。
    if (role === 'guest' && !SERVER_MODE && !ident) {
      if (pathname === '/') return res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }), res.end('<p style="font:15px sans-serif;padding:40px">需要发起人给的分享链接才能打开（链接可能已失效或协作已关闭）。</p>');
      return send(res, 401, { error: '需要分享链接' });
    }
    // 协作者只能查看、标注、导出；其余接口（建批次、截图、模型评估、改设置、协作者管理）只有发起人能用
    if (role === 'guest' && !guestAllowed(req.method, pathname)) {
      return send(res, 403, { error: '只有发起人可以做这个操作' });
    }
    let headerName = '';
    try {
      headerName = decodeURIComponent(req.headers['x-labeler'] || '').trim().slice(0, 30);
    } catch {}
    // 口令绑定的名字优先：改页面上的 X-Labeler 冒充不了别人
    const user = ident?.name || headerName || (role === 'owner' ? '发起人' : '协作者');
    const canEdit = canWrite(ident);
    // 只把「页面发的心跳」当作在线：/api/status + 带 X-Labeler 头（页面的 api() 总会带，curl 不会）。
    // 否则 curl、图片、导出这些请求都会把人算成在线，看起来像有好几个发起人
    if (pathname === '/api/status' && ('x-labeler' in req.headers || ident?.name)) {
      const viewing = { batchId: decodeURIComponent(req.headers['x-viewing-batch'] || '').slice(0, 100), itemId: Number(req.headers['x-viewing']) || null };
      share.touch(user, role, viewing, req.socket.remoteAddress || '');
    }
    const ctx = { role, req, res, ident, user, canEdit };
    // 导出：直接返回文件
    const exp = pathname.match(/^\/api\/batches\/([^/]+)\/export(\.jsonl)?$/);
    if (req.method === 'GET' && exp) {
      const b = mustBatch(decodeURIComponent(exp[1]));
      const ids = url.searchParams.get('ids')?.split(',').filter(Boolean).map(Number);
      const name = encodeURIComponent(b.name);
      if (exp[2]) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${name}.jsonl` });
        return res.end(exportJsonl(b, ids?.length ? ids : null));
      }
      const fields = url.searchParams.has('fields') ? new Set((url.searchParams.get('fields') || '').split(',').filter(Boolean)) : null;
      const buf = await exportBatch(b, ids?.length ? ids : null, fields, { quality: url.searchParams.get('quality') === 'preview' ? 'preview' : 'full' });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${name}.xlsx`,
      });
      return res.end(Buffer.from(buf));
    }
    const m = match(req.method, pathname);
    if (m) {
      const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await m.handler({ ...m.params, body, query: url.searchParams, ...ctx }));
    }
    if (req.method === 'GET' && pathname === '/') return serveFile(res, path.join(ROOT, 'public', 'index.html'));
    if (req.method === 'GET' && pathname === '/app.js') return serveFile(res, path.join(ROOT, 'public', 'app.js'));
    if (req.method === 'GET' && pathname.startsWith('/batches/')) {
      const abs = path.resolve(store.BATCH_ROOT, '.' + decodeURIComponent(pathname).slice('/batches'.length));
      if (!abs.startsWith(store.BATCH_ROOT + path.sep) || abs.endsWith('.json')) return send(res, 403, { error: 'forbidden' });
      return serveImage(res, abs, url);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, [403, 404].includes(e.code) ? e.code : 400, { error: e.message, missingRows: e.missingRows, cookie: e instanceof lp.CookieError || undefined });
  }
};

const server = http.createServer(handler()).listen(PORT, HOST, () => {
  console.log(`已启动：http://${HOST}:${PORT}`);
  ensureOwnerToken(); // 监听成功后才生成/补齐凭据
});
// 上次开着协作的话，启动时恢复局域网监听。服务器模式（0.0.0.0）已经覆盖全部地址，跳过，避免重复绑定端口
// 局域网监听不能固定成只读角色：协作者链接（?s=口令）需要按口令识别身份。
// 没带口令的请求 identify 返回 null，后面按协作者处理（只读）。
// 本机模式：始终在局域网 IP 上监听，访问一律需要协作者/只读口令（没口令 401）。
// 服务器模式（HOST=0.0.0.0）已经覆盖全部地址，跳过，避免重复绑定端口。
const applyShare = () => (SERVER_MODE ? Promise.resolve([]) : share.bindLan(true, PORT, handler()));
applyShare().then((ips) => ips.length && console.log(`局域网协作已开启：${ips.join('、')}`));

// 换了网络（比如从有线切到 Wi-Fi）后地址会变：每 30 秒检查一次，自动在新地址上重新监听，分享链接随之更新
setInterval(async () => {
  if (SERVER_MODE) return;
  const want = share.lanAddresses().sort().join(',');
  const bound = share.urls(PORT, '').map((u) => new URL(u).hostname).sort().join(',');
  if (want && want !== bound) {
    const ips = await applyShare();
    console.log(`网络地址变化，局域网协作已重新监听：${ips.join('、')}`);
  }
}, 30000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  server.close();
  await share.closeAll();
  await capture.shutdown();
  await login.shutdown();
  process.exit(0);
});

// 重启前没拉完的批次（enum.status 为 paused）需要用户点「继续拉取」，未截图的条目在界面上点「截取未完成」
