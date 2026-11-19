// Chrome 启动参数：默认用系统 Google Chrome（channel: 'chrome'，Mac 上一直是这么跑的）；
// 设了 LABELPLUS_CHROME 就用指定的可执行文件——Linux 服务器上没有 /Applications/Google Chrome.app。
// capture.mjs（截图）和 login.mjs（登录/续期）共用这一份，避免两边参数不一致。
import path from 'node:path';

export const CHROME_PATH = process.env.LABELPLUS_CHROME || '';

const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

// extraArgs：调用方自己的参数（比如放行混合内容）。返回可直接展开进 chromium.launch() 的对象
export function launchOptions(extraArgs = []) {
  const args = [...extraArgs];
  if (CHROME_PATH) {
    // 开发机/容器里通常没有权限建沙箱、/dev/shm 又很小，不关掉会直接起不来或截到空白图
    args.push('--no-sandbox', '--disable-dev-shm-usage');
    if (isRoot()) args.push('--disable-gpu');
  }
  const opts = { headless: true, args };
  if (CHROME_PATH) {
    opts.executablePath = CHROME_PATH;
    // 开发机的 Chromium 靠同目录下的 glibc 2.28 才起得来，这个变量必须只作用于 Chromium 进程：
    // 一旦在 shell 里全局 export，系统命令（ls/tail/git…）也会去加载 2.28 的 libc，直接报 GLIBC_PRIVATE 崩掉
    opts.env = { ...process.env, LD_LIBRARY_PATH: path.dirname(CHROME_PATH) };
  } else {
    opts.channel = 'chrome';
  }
  return opts;
}

// 当前平台能不能弹出一个可见的 Chrome 窗口（服务器上没有 DISPLAY，弹不出来）
export const canOpenWindow = () => {
  if (process.env.LABELPLUS_NO_WINDOW === '1') return false;
  return !(process.platform === 'linux' && !process.env.DISPLAY);
};
