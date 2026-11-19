# Linux 开发机部署说明

把这套工具从「Mac 本机自用」改成「开发机托管、多人共用」。核心变化只有三件事：

1. 服务监听 `0.0.0.0`，远程访问默认是**协作者**
2. 新增**发起人口令**，`?owner=<口令>` 进去就是发起人（权限和原来的本机访问一致）
3. 服务器上没有 Chrome 时，截图可以交给 Mac 上的 `capture-worker.mjs` 回传

数据仍然只有一份，结构没动：`batches/<id>/batch.json` + 同名 PNG。

---

## 一、环境准备

本机是 **CentOS 7.5 / glibc 2.17 / 无 sudo / 无 apt（只有 yum）**，所以所有东西都装在用户目录，不碰系统。

```bash
sh /home/work/disk1/zhuyuhao/env/setup-env.sh
```

脚本是幂等的，做四件事：

| 产物 | 作用 |
| --- | --- |
| `env/bin/node`、`env/bin/npm` | 软链 Comate 自带的 Node v22.21.1；npm 11.21.3 从内网 registry 拉 tarball 解压 |
| `env/opt/glibc228/` | 从 rpm **解压**（不是安装）出来的 glibc 2.28 |
| `/tmp/pl-chrome/` | Chromium 153 + 改过 `PT_INTERP` 的启动器，指向上面的 glibc |
| `env/opt/fonts/`、`env/fonts.conf` | 文泉驿微米黑，否则截图里中文是豆腐块 |

### 为什么要动 glibc

`@sparticuz/chromium` 自带的 Chromium 要求 glibc ≥ 2.18 / 2.25，而本机是 2.17，直接执行报：

```
/lib64/libc.so.6: weak version `GLIBC_2.18' not found
/lib64/libc.so.6: weak version `GLIBC_2.25' not found
```

没有 sudo 装不了系统包，所以把 Rocky 8 的 glibc rpm 解到本地，再把 Chromium 的 `PT_INTERP` 改成 `/tmp/pl-chrome/ld.so`。**这个改动只影响 Chromium 一个二进制**，系统其它程序照旧用 2.17。

> ⚠️ 千万不要在 shell 里 `export LD_LIBRARY_PATH=/tmp/pl-chrome`。那样 `ls`、`tail`、`git` 也会去加载 2.28 的 libc，直接报 `GLIBC_PRIVATE` 崩掉。`lib/chrome.mjs` 只在拉起 Chromium 子进程时注入这个变量。

### /tmp 会被清

`/tmp/pl-chrome` 在重启/清理后可能消失。`start-server.sh` 启动时会检查，缺了就自动重跑 `setup-env.sh` 重建。

---

## 二、启动

```bash
cd /home/work/disk1/zhuyuhao/labelplus
sh start-server.sh            # 0.0.0.0:8081
PORT=3230 sh start-server.sh  # 换端口
```

> **端口为什么是 8081**：这台开发机的安全组只放通了部分端口，实测 `8081` 从办公网可达、
> `3230` 直连 `ERR_CONNECTION_TIMED_OUT`。换机器部署时用 `PORT=3230` 恢复默认即可。
> 判断方法：临时起个 `python3 -m http.server 8081 --bind 0.0.0.0`，用外部浏览器打开试。

`start-server.sh` 已经把下面这些都设好了：

```
HOST=0.0.0.0  PORT=8081
LABELPLUS_CONFIG=<项目>/config.json
LABELPLUS_BATCHES=<项目>/batches
LABELPLUS_CHROME=/tmp/pl-chrome/chrome
FONTCONFIG_FILE=<env>/fonts.conf
LABELPLUS_NO_WINDOW=1
```

想放到后台常驻（关掉终端也不停）：

```bash
nohup sh start-server.sh > server.log 2>&1 &
```

`server.log` 已在 `.gitignore` 里。

---

## 三、发起人登录

两种入口，效果一样（都是 30 天有效的 `lp_owner` Cookie）：

1. **输密码**（推荐）：打开 `http://<地址>:8081/`，未登录会看到登录页，输入发起人密码即可
2. **带口令的链接**：`http://<地址>:8081/?owner=<ownerToken>`

### 密码

首次启动随机生成，**明文只在启动日志里打印一次**，`config.json` 里只存 scrypt 哈希（600 权限）：

```
[owner] 已生成发起人密码：iXCluKZ4OmAV
[owner] 打开站点首页输入它即可获得管理员权限；忘了就 node reset-password.mjs
```

- 改密码：登录后「设置 → 发起人密码 → 修改密码」，立即生效（已登录的浏览器不受影响）
- 忘了密码：`node reset-password.mjs`（可跟一个自定义密码，否则随机生成并打印）
- 防穷举：同一 IP 连续错 5 次锁 30 秒

### ownerToken 链接

`config.json` 里的 `ownerToken`，同样由启动日志打印。链接适合做书签；缺点是**链接被转发就等于把管理员权限送人**，所以对外一律用密码或协作者链接。

### 踢掉旧管理员会话

「设置 → 发起人密码 → 让所有浏览器重新登录」= 换掉 `ownerToken`，所有旧 Cookie 和旧 `?owner=` 链接立刻失效，当前浏览器自动换新 Cookie 不会被踢。

命令行等价：

```bash
curl -s -b "lp_owner=<当前口令>" -X POST http://10.24.0.22:8081/api/owner/rotate
```

> 这三样（密码哈希、ownerToken、guestToken、collaborators）都不在 `/api/config` 的返回里，页面上也读不到明文，只在 `config.json`（600）和首次启动日志里。

---

## 四、协作者与权限

### 三种身份

| 身份 | 怎么来 | 权限 |
| --- | --- | --- |
| `owner` | 本机访问，或打开 `?owner=<ownerToken>` | 全部 |
| `collaborator` | 发起人在「设置 → 协作者与权限」里添加，每人一条专属链接 | 看 + 标注 + 导出（是否可标注由发起人勾选） |
| `viewer` | 只读链接 | 只能看和导出 |
| — | 没有链接 / 口令不对 / 已被撤销 | **401，进不来** |

**关键点：协作者的名字和「能不能标注」都绑在他那条链接的口令上，服务端判定。**
页面上的名字输入框对协作者是隐藏的，改 `X-Labeler` 头也冒充不了别人——写进去的永远是口令对应的名字。

### 怎么加人

发起人打开「设置」→「协作者与权限」：

1. 填名字（例如「王宇」），勾不勾「允许标注」
2. 点「添加并生成链接」→ 复制发给他
3. 撤销：点该行「撤销」，他手上的链接立刻 401

同一个名字再添加一次 = 改权限，**链接不变**（不会让同事手上那条突然失效）。

接口也够用：

```bash
# 列表（含只读链接、每人的专属链接、在线状态）
curl -s -b "lp_owner=<ownerToken>" http://10.24.0.22:8081/api/collaborators
# 加人 / 改权限
curl -s -b "lp_owner=<ownerToken>" -X POST -H 'Content-Type: application/json' \
  -d '{"name":"王宇","canEdit":true}' http://10.24.0.22:8081/api/collaborators
# 撤销
curl -s -b "lp_owner=<ownerToken>" -X DELETE \
  "http://10.24.0.22:8081/api/collaborators/$(python3 -c 'import urllib.parse;print(urllib.parse.quote("王宇"))')"
```

### 链接长什么样

```
只读     http://10.24.0.22:8081/?s=<guestToken>
王宇     http://10.24.0.22:8081/?s=<王宇的 token>
```

点开一次会 302 并把口令写进 `lp_share` Cookie（HttpOnly，30 天），之后直接访问根路径即可。
如果发起人是从 `127.0.0.1`（IDE 端口转发）打开的，生成的链接会自动换成局域网地址；
需要固定域名/IP 时设 `LABELPLUS_PUBLIC_BASE=http://your.host:8081`。

### 轮换

- **只读链接**：改或删 `config.json` 里的 `guestToken` 后重启，会重新生成，旧链接立即失效
- **某个协作者**：直接在界面点「撤销」，或改他的权限
- **发起人自己**：改 `ownerToken` 后重启，所有发起人 Cookie 失效

### 协作者能做什么

- **能**：看批次、看对比图、人工标注（有权限的话）、导出 Excel / JSONL、看谁在线
- **不能**：改设置、更新 Cookie、建批次、截图、跑模型评估、删批次

同一条多人标注各存各的（`manuals[名字]`），汇总取平均，导出的「人工打分」是平均值。

> `allowNames` 只在 **Mac 本机模式**下才有意义（那时候没有链接口令，只能靠名字）。
> 服务器模式下它不再生效，权限完全由链接决定——界面上这一块会自动隐藏。

> 服务器模式下不再走「局域网分享链接」那一套：`0.0.0.0` 已经覆盖所有网卡，再在每个 IP 上监听会抢端口。`share.bindLan` 的逻辑没改，只是启动时跳过。

---

## 五、截图：两条路

### A. 开发机自己截（本机 Chromium）
`start-server.sh` 起来后就能直接用：建批次 → 自动拉取 → 自动截图。

- 用的是 `/tmp/pl-chrome/chrome`（Chromium 153）
- 非 root 运行时自动带 `--no-sandbox --disable-dev-shm-usage`
- 中文靠 `FONTCONFIG_FILE` 指到文泉驿微米黑

### B. Mac 当截图工人（服务器 Chrome 不可用时）

Mac 上有 Google Chrome，可以只做「渲染」这一件事。

先把项目同步到 Mac（Mac 上已有同一份代码就不必）。

> ⚠️ 这台开发机的**安全组封了 22**，`rsync over ssh` / `scp` 从办公网连不上（表现为一直挂着不报错）。
> 传文件走浏览器上传页，见下面的「附录：往开发机传文件」。

跑工人：

```bash
node capture-worker.mjs \
  --server http://10.24.0.22:8081 \
  --owner <发起人口令> \
  --batch 20261116-205951 \
  --config ~/labelplus-worker/config.json     # 或 --cookie '粘贴的 Cookie'
```

| 参数 | 说明 |
| --- | --- |
| `--once` | 跑完一轮就退出（默认跑空队列后退出） |
| `--poll 30` | 队列空了每 30 秒再来看，适合长期挂着 |
| `--limit 5` | 每批只取 5 段，方便先试水 |
| `--dry-run` | 只打印待截列表，不截图、不回传（不需要 Cookie，Linux 上也能跑） |

工作方式：

1. `GET /api/batches/<id>/pending-chats` 拿还没截的对话（`chatId`、`pos`、`turns`、每轮的 `envId/envName/pageKey/state`）
2. 本地复用 `lib/capture.mjs` 的 `prepare` / `RECT_JS` / `composeAll` 渲染截图（和服务器截图完全同一套逻辑）
3. `POST /api/batches/<id>/import-shots` 把 base64 PNG 回传

回传只改截图相关字段：`shots`、`compare`、`status=done`、`shotAt`、`upd`。**已有的 `manual` 和 `envEvals` 一律保留**，不会被远程截图覆盖。文件名和本机截图一致：

```
c<chatId>_e<envId>_t<turn>.png
c<chatId>_t<turn>_cmp.png
```

回传成功后页面上增量刷新就能看到新卡片和图片。

---

## 六、故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `listen EADDRINUSE` | 端口被占。`PORT=8082 sh start-server.sh`，或 `ss -lntp \| grep 8081` 找到旧进程 |
| 页面提示「缺 Cookie」 | 「更新 Cookie」→ 手动粘贴 DevTools 的 Copy as cURL。服务器模式**没有**「打开 Chrome 登录」 |
| `POST /api/cookie/login` 报「服务器模式不支持弹窗登录」 | 预期行为。改用 `POST /api/cookie` 粘贴 |
| 截图报「未找到 Chrome」 | `/tmp/pl-chrome/chrome` 没了。重跑 `sh env/setup-env.sh` |
| 截图是全白/空白 | 检查 `FONTCONFIG_FILE` 是否设置（中文缺失会大面积留白）；再看 `--no-sandbox` 是否生效 |
| 中文是方块 | `env/opt/fonts` 丢失，重跑 `setup-env.sh` |
| 命令行执行 `ls`/`git` 报 `GLIBC_PRIVATE` | 你在 shell 里导出了 `LD_LIBRARY_PATH=/tmp/pl-chrome`，`unset LD_LIBRARY_PATH` |
| 协作者标注报 403 | 他被 `allowNames` 排除了，或他在点只有发起人能做的操作 |
| `pending-chats` 返回 403 | 没带口令。worker 的 `--owner` 要和服务端 `config.json` 的 `ownerToken` 一致 |
| 图片 404 | 回传时 `turn` 写错了（从 1 开始），或 `envId` 不属于这段对话（会直接 400） |
| Cookie 过期 | 拉取会自动暂停并尝试无头续期；续不上就重新粘贴 cURL，然后点「继续」 |

---

## 七、自测记录

见 `SELFTEST_LINUX.md`。

---

## 附录：往开发机传文件（22 端口被封时）

安全组实测：`8081`、`8082` 从办公网可达；`3230`、`22` 不可达（TCP 超时，包被丢）。
所以 `rsync over ssh`、`scp`、`sftp` 全部不可用，改走浏览器分块上传。

启动上传页（口令随便定，用完就 kill）：

```bash
node /home/work/disk1/zhuyuhao/_upload/upload-server.mjs 8082 <口令> /home/work/disk1/zhuyuhao/labelplus/batches
```

浏览器打开 `http://10.24.0.22:8082/<口令>/`，把 `batches` 文件夹拖进去：

- 自动剥掉最外层 `batches`，落成 `20261116-205951/c123_e11_t1.png`
- 分块 8MB，**支持断点续传**：断了/刷新页面后重新拖同一个文件夹，已传完的文件秒过
- 依赖 `/api/stat` 返回已写入字节数来续传，服务端按 `offset` 定位写入

传完核对：

```bash
du -sh batches && find batches -type f -name '*.png' | wc -l
```

注意：`/batches/<id>/<file>` 只拦 `.json`，像 `batch.json.bak-*` 这类备份文件会被协作者下载到。
批次目录里只放 `batch.json` 和 PNG，备份挪到 `../labelplus-backups/`。
