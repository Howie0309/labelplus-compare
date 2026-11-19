#!/bin/sh
# 开发机上启动 labelplus-compare（Linux，无 sudo）。重复执行即可重启。
#   sh start-server.sh              # 默认 3230 端口，监听 0.0.0.0
#   PORT=3231 sh start-server.sh    # 换端口（端口占用时用）
set -e

APP=$(cd "$(dirname "$0")" && pwd)
ENV_BASE=/home/work/disk1/zhuyuhao/env

# ---------- Node：用 Comate 自带的 v22，不依赖系统 PATH ----------
if [ ! -x "$ENV_BASE/bin/node" ]; then
  echo "环境还没准备好，先跑：sh $ENV_BASE/setup-env.sh" >&2
  exit 1
fi
export PATH="$ENV_BASE/bin:$PATH"
echo "node $(node -v) / npm $(npm -v)"

# ---------- Chromium：/tmp 重启会被清，缺了就重建 ----------
if [ ! -x /tmp/pl-chrome/chrome ]; then
  echo "/tmp/pl-chrome 不存在，重新生成 Chromium…"
  sh "$ENV_BASE/setup-env.sh" >/dev/null
fi
export LABELPLUS_CHROME=/tmp/pl-chrome/chrome
# 注意：不要在这里 export LD_LIBRARY_PATH！Chromium 需要的 glibc 2.28 由 lib/chrome.mjs
# 只注入给 Chromium 子进程。全局导出会让 ls/tail 这类系统命令也去加载 2.28 的 libc 而崩溃
export FONTCONFIG_FILE="$ENV_BASE/fonts.conf" # 中文字体：文泉驿微米黑
# 影响 Playwright 拉起的子进程
export PLAYWRIGHT_BROWSERS_PATH=0

# ---------- 配置与数据 ----------
export LABELPLUS_CONFIG="${LABELPLUS_CONFIG:-$APP/config.json}"
export LABELPLUS_BATCHES="${LABELPLUS_BATCHES:-$APP/batches}"
export LABELPLUS_NO_WINDOW=1 # 服务器模式：禁掉弹窗登录
export HOST="${HOST:-0.0.0.0}"
# 默认 8081：这台开发机的安全组只放通了部分端口（8081 实测可达，3230 直连超时），
# 换到别的机器部署时用 PORT=3230 sh start-server.sh 即可
export PORT="${PORT:-8081}"
mkdir -p "$LABELPLUS_BATCHES"

cd "$APP"
if [ ! -d node_modules ]; then
  echo "首次安装依赖…"
  npm install --registry=http://npm.baidu-int.com
fi

echo "监听 $HOST:$PORT（发起人口令见 config.json 的 ownerToken，首次启动会生成并打印）"
exec env HOST="$HOST" PORT="$PORT" node server.mjs
