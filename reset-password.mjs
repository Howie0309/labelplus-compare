// 重置发起人密码：生成一个新的随机密码，写进 config.json（只存 scrypt 哈希），并打印明文一次。
// 用法：node reset-password.mjs [新密码]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.LABELPLUS_CONFIG || path.join(ROOT, 'config.json');
const pw = process.argv[2] || crypto.randomBytes(9).toString('base64url');

if (pw.length < 6) {
  console.error('密码至少 6 位');
  process.exit(1);
}

const cfg = fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, 'utf8')) : {};
const salt = crypto.randomBytes(16).toString('hex');
cfg.ownerPasswordSalt = salt;
cfg.ownerPasswordHash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2), { mode: 0o600 });

console.log(`已重置发起人密码：${pw}`);
console.log('用它在首页登录即可获得管理员权限。配置文件权限已保持 600。');
