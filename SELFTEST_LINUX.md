# Linux 自测记录

环境：`aisearch-generator.bcc-szth.baidu.com`（CentOS 7.5 / glibc 2.17 / 无 sudo）
时间：2026-11-18
说明：口令与 Cookie 均已脱敏，`<口令>` 代表 `config.json` 里的 `ownerToken`。

> **端口**：下面记录按 3230 跑。之后实测这台机器的安全组只放通了 8081
> （3230 从办公网 `ERR_CONNECTION_TIMED_OUT`，8081 正常），最终默认端口改为 **8081**。
> 服务本身与端口无关，`PORT=xxx sh start-server.sh` 即可切换。

---

## 1. 环境

```
$ node -v && npm -v
v22.21.1
11.21.3

$ ldd --version | head -1
ldd (GNU libc) 2.17

$ ldd /tmp/pl-chrome/chrome 2>&1 | grep -c "not found"   # 打补丁前是 2 条 GLIBC_2.18/2.25
0
$ /tmp/pl-chrome/chrome --version
Chromium 153.0.8010.0
```

Playwright 实截一张中文页面（无 DOM 均正常渲染，非方块）：

```
launched in 73 ms / screenshot ok 195 ms
```

## 2. 启动

```
$ sh start-server.sh
node v22.21.1 / npm 11.21.3
监听 0.0.0.0:3230（发起人口令见 config.json 的 ownerToken，首次启动会生成并打印）
[owner] 已生成发起人口令：<口令>
[owner] 以发起人身份进入：http://<本机地址>:3230/?owner=<口令>
已启动：http://0.0.0.0:3230
```

`config.json` 权限：

```
$ ls -l config.json
-rw------- 1 work work 225 Nov 18 23:36 config.json
```

## 3. 验收 1：本机访问是 owner

```
$ curl -s http://127.0.0.1:3230/api/status
{"labelplus":true,"role":"owner","canWrite":true,"allowNames":[],"serverMode":true,"chrome":true,...}
```

## 4. 验收 2：局域网不带口令是 guest；带口令是 owner

```
$ curl -s http://10.24.0.22:3230/api/status
{"role":"guest","canWrite":true,"serverMode":true,...}

$ curl -s -D - "http://10.24.0.22:3230/?owner=<口令>"
HTTP/1.1 302 Found
Set-Cookie: lp_owner=<口令>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000
Location: /

$ curl -s -b "lp_owner=<口令>" http://10.24.0.22:3230/api/status
"role":"owner"
```

只读验证（把可标注名单设成「张三」，李四访问）：

```
李四: guest canWrite= False
张三: guest canWrite= True
```

## 5. 验收 3：pending-chats 无口令 403

```
$ curl -s -o /dev/null -w '%{http_code}' http://10.24.0.22:3230/api/batches/batch_test2/pending-chats
403
$ curl -s http://10.24.0.22:3230/api/batches/batch_test2/pending-chats
{"error":"需要发起人口令"}

$ curl -s -b "lp_owner=<口令>" http://10.24.0.22:3230/api/batches/batch_test2/pending-chats
[(100, 1, 1, [11, 22])]    # chatId, pos, turns, pages[].envId
```

## 6. 验收 4：import-shots 落盘 + 状态变更 + 保留标注

用一张 11713 字节的 PNG 回传 `turn=1 / env=11`，外加一张拼图：

```
回传前: status= pending  manual.note= "这条标注不能被回传抹掉"  envEvals keys= ['11']
import-shots: {"ok":true,"chatId":100,"turns":1,"files":2}
回传后: status= done  shots= {"11":"c100_e11_t1.png"}  compare= c100_t1_cmp.png
保留: manual.note= "这条标注不能被回传抹掉"  manuals.张三.gsb= 1  envEvals keys= ['11']
图片可访问: 200 image/png 11713 bytes
```

异常路径：

```
非法 envId → 400 环境 99 不属于这段对话
非 PNG   → 400 环境 22 第 1 轮 不是有效的 PNG
```

## 7. 验收 5：capture-worker

`--dry-run`（走局域网 IP + 口令，验证鉴权链路）：

```
$ node capture-worker.mjs --server http://10.24.0.22:3230 --owner <口令> --batch batch_test2 --dry-run
待截 1 段对话（批次 batch_test2，mobile）：100
dry-run 结束（未截图、未回传）

$ node capture-worker.mjs --server http://10.24.0.22:3230 --owner wrong --batch batch_test2 --dry-run
失败：/api/batches/batch_test2/pending-chats 失败（HTTP 403）：需要发起人口令

$ node capture-worker.mjs --server http://10.24.0.22:3230 --owner <口令> --batch nope --dry-run
失败：/api/batches/nope/pending-chats 失败（HTTP 404）：批次不存在
```

**未完成部分**：worker 的「真截图 → 回传」需要在 Mac 上跑（要本机 Google Chrome + 有效 labelplus Cookie），开发机上无法验证。回传接口本身已按上面的方式用真实 PNG 验证通过。

## 8. 弹窗登录拦截

```
$ curl -s -b "lp_owner=<口令>" -X POST -d '{}' http://10.24.0.22:3230/api/cookie/login
{"error":"服务器模式不支持弹窗登录，请手动粘贴 Cookie"}
```

本机模式（`HOST` 不设置）下这个接口保持原样，不受影响。

## 9. 回归：端到端 smoke

用项目自带的 `test/smoke.mjs`（假 labelplus + 假 VLM）在开发机上跑通了全链路，
说明 `LABELPLUS_CHROME` 的接入没有破坏原有截图逻辑：

```
$ LABELPLUS_CHROME=/tmp/pl-chrome/chrome DISPLAY=:0 node test/smoke.mjs
冒烟通过：Cookie 校验、解析、拉取 2 段对话、截图 3 轮 × 2 环境 + 拼图、单条对比评估、
          人工偏好、Excel（截图按行归属）、JSONL、局域网协作
```

**已知问题（与本改动无关，上游测试自身的收尾竞态）**：上面这行「冒烟通过」打印之后，
测试的 `finally` 会 `fs.rmSync(临时批次目录)`，而最后那个 `b3` 批次的后台截图任务还在写
`batch.json`，于是进程以
`Error: ENOENT ... /labelplus-batches-xxx/20261118-234322a/batch.json` 退出（断言已全部通过）。

业务侧的 `DELETE /api/batches/:id` 走的是 `store.remove()`（先删缓存再删目录，且 `store.save`
有 `cache.get(b.id) !== b` 的保护），不会出现这个错，所以只影响这个测试的收尾。

> `DISPLAY=:0` 只是为了放行 smoke 里的「弹窗登录」步骤——它实际用的是
> `LABELPLUS_LOGIN_HEADLESS=1` 的无头模式，不会真的开窗口。服务器模式（`HOST=0.0.0.0`）
> 下这个接口本来就返回「不支持弹窗登录」。

