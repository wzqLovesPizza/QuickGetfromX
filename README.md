# QuickGetfromX

一个 X（Twitter）网页视频下载工具，两条路线互补：

- **`QuickGetfromX.user.js`** — 油猴脚本，视频左上角点一下直接下，支持续传
- **`x_dl.py`** — yt-dlp 封装，命令行批量下载，m3u8 分流也能合

> A simple tool to quickly download videos from X.com. Requires a proxy (e.g. Clash) in mainland China.

## 为什么不能直接右键另存

X 的播放器用 MSE，`<video>` 的 `src` 是 `blob:`，磁盘上没有对应文件。真实地址藏在页面数据里：

```
legacy.extended_entities.media[].video_info.variants[]
  ├─ { content_type: "video/mp4", bitrate: 10368000, url: "…/vid/avc1/1080x1920/xxx.mp4?tag=29" }
  └─ { content_type: "application/x-mpegURL", url: "…/pl/xxx.m3u8" }
```

所以工具要做的只有两件事：**把 variants 挖出来**，**绕过跨域把文件写下去**。

## 特性

- 三级取址，任何一条通就能下：API 拦截 / syndication 接口 / 页面 HTML 正则
- 不硬编码 GraphQL 字段路径，X 改接口后不容易整片失效
- ≥48MB 自动改**流式写盘**，不占内存，几百 MB 也不会在 99% 崩
- 断点续传（HTTP Range），中断后文件保留，下次接着下
- 可指定保存文件夹，记住一次不再弹窗
- `Alt+Shift+D` 网络自检：一眼看出是 VPN 挂了、还是只有 CDN 没走代理

## 快速开始

### A. 油猴脚本（推荐）

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge / Firefox）
2. 打开下面任一地址，Tampermonkey 会弹出安装页：

   ```
   # jsDelivr 镜像（国内更稳，实测可用）
   https://cdn.jsdelivr.net/gh/wzqLovesPizza/QuickGetfromX@main/QuickGetfromX.user.js

   # GitHub Raw（需要 raw.githubusercontent.com 可达）
   https://raw.githubusercontent.com/wzqLovesPizza/QuickGetfromX/main/QuickGetfromX.user.js
   ```

   jsDelivr 走 `@main` 会有几小时缓存，改完代码想立刻生效就换 Raw 地址。

   也可以手动：Tampermonkey 面板 → 添加新脚本 → 清空模板 → 粘贴 [`QuickGetfromX.user.js`](QuickGetfromX.user.js) 全文 → `Ctrl+S`
3. 打开 `x.com`，刷新

视频**左上角**出现圆形 `⬇`：

| 操作 | 行为 |
|---|---|
| 单击 | 下载最高码率 mp4 |
| `Shift` + 单击 | 只复制直链（配合 `curl -C -` 用） |
| `Alt+Shift+D` | 打开网络自检面板（也在这里改保存位置） |

文件名 `作者_推文id.mp4`。下载中按钮显示百分比，完成后变 `✓`。

### B. 命令行

```bash
python -m pip install -U yt-dlp
# ffmpeg 建议装（合并音轨、拼 m3u8 分片）

python x_dl.py https://x.com/<user>/status/<id>
python x_dl.py urls.txt --dir D:/videos          # 批量，一行一个链接
python x_dl.py --probe https://x.com/...          # 只看有哪些清晰度
python x_dl.py --cookies chrome https://x.com/... # 需要登录的内容
python x_dl.py --proxy http://127.0.0.1:7897 ...  # 走代理
```

Windows 上也可以把链接或 `urls.txt` 直接拖到 `x-dl.bat` 上。

## 工作原理

脚本按顺序试，任一条成功即可：

1. **hook `fetch` / `XMLHttpRequest`** — 递归扫描每个 JSON 响应，凡是带
   `video_info.variants` 的节点就挂到最近的推文 `rest_id` 上。时间线滚动时最有效。
2. **扫首屏内嵌 script** — 同类 JSON 可能直接写在 HTML 里。
3. **syndication 接口** — `cdn.syndication.twimg.com/tweet-result`，token 由推文 id 现算，
   约 3KB、带真实 bitrate，最轻。
4. **重抓详情页 HTML** — 正则捞所有 `video.twimg.com` 链接（约 127KB）。

直接打开推文详情页时，主推文的数据只存在于首屏 HTML，从来没走过 XHR，
所以第 1 条会空手，真正生效的是 2/3/4。点按钮时文字会短暂显示 `SYN` / `HTML`，能看出走了哪条。

下载用 `GM_xmlhttpRequest` + `responseType: 'blob'`（小文件），或 `fetch` 流 + File System Access
（大文件），二者都不受页面 CSP 影响。

## 保存位置

三种方式：

- **不设** — 走浏览器默认下载目录（多在 C 盘）。想换盘可改 `chrome://settings/downloads`。
- **脚本内指定（推荐）** — `Alt+Shift+D` → 底部「保存到」→「选择」挑一个目录。
  句柄存进 IndexedDB，之后所有视频直接写进去，免弹窗、可续传。点「重置」回到默认。
- **大文件临时选** — 未设目录时 ≥48MB 会弹一次保存对话框，Chrome 会记住上次的目录。

目录句柄靠 File System Access API，页面刷新后浏览器可能要求再确认一次权限；
拒绝了会自动退回默认目录，不会卡住。Firefox 没有这套接口，只能用第一种。

## 大文件与续传

整块下载要把视频整个攒进内存再拼成 Blob，几十 MB 还行，**几百 MB 会在 99% 崩**，
报错还长得像网络问题（`HTTP 200 但内容为空` —— 状态码是对的，是 `response` 空了）。

所以下载前先 `HEAD` 探体积：

- **< 48MB** — 整块下载，点一下就存
- **≥ 48MB** — 流式：`fetch` 拿 `ReadableStream`，每 4MB 落盘一次，内存恒定

**续传**：目标文件已有内容时，取它的字节数发 `Range: bytes=N-`，CDN 回 `206`，
从第 N 字节续写。中断时脚本调 `close()` 提交已写部分（而不是 `abort()` 丢弃），
所以文件会保留，再点一次就接着下。

超长视频更稳的办法是命令行：

```bash
curl -C - --proxy http://127.0.0.1:7897 -o video.mp4 "<mp4 直链>"
# 或
aria2c -c -x8 -s8 -o video.mp4 "<mp4 直链>"
```

直链用 `Shift` + 点击按钮复制。

## 网络自检（Alt+Shift+D）

| 探测点 | 测什么 | 不通说明什么 |
|---|---|---|
| `x.com` | 同源 `robots.txt`，走浏览器真实网络路径 | 代理/VPN 整体挂了，或规则把 x.com 走了直连 |
| `video CDN` | 对最后一条 mp4 发 `HEAD`（不耗流量） | 页面能开但 CDN 不通 → 该域没被规则覆盖 |
| `syndication` | 兜底取址通道；**200 不代表有数据**（见下） | 传输不通是一回事，`tombstone` 是另一回事 |
| `本地状态` | 缓存推文数、命中数、页面 video 元素数 | 为 0 说明 hook 没采到数据 |

**syndication 的 200**：这是 X 给外站 embed 卡片用的公开通道，200 只代表请求成功。
推文被标为敏感/受限时，它只回一个 46 字节的 `{"__typename":"TweetTombstone"}`，
没有 media、没有 `video_info`。自检会标黄写成 `200 但 tombstone`，不会假装正常；
下载会自动降级到 hook 或 HTML。这类受限推文的 HTML 对未登录请求同样不给媒体，
所以 HTML 兜底依赖登录态（`credentials: 'include'`）。

面板底部还有「重新测试」「复制报告」「清空缓存」和保存位置设置。
切了 Clash 模式（规则 ↔ 全局）之后按「重新测试」就能对比，不用刷新页面。

## 代理 / VPN

**A 跟着浏览器走，B 谁的话都不听。**

| Clash 状态 | 网页 | 油猴脚本 | 命令行 |
|---|---|---|---|
| 系统代理 **开** | ✓ | ✓ | ✗ 需 `--proxy` / 环境变量 |
| 虚拟网卡 / TUN **开** | ✓ | ✓ | ✓ 零配置 |
| 系统代理开 + 规则**没覆盖** `video.twimg.com` | ✓ 能看 | ⚠ 下载卡住 | ✗ |
| 都关 | ✗ | — | ✗ |

「系统代理」只改 WinINET 设置，浏览器认；`curl` / Python / yt-dlp 只认
`HTTP_PROXY` / `HTTPS_PROXY` 环境变量或自己的 `--proxy`。规则模式还有个坑：
`x.com` 和 `video.twimg.com` 是两个域名，规则集常只覆盖前者 ——
页面流畅、按钮正常、一按下载就卡，看着像脚本坏了，实际是 CDN 走了直连。

## 排错

| 现象 | 处理 |
|---|---|
| 不出现按钮 | 确认脚本已启用、刷新页面、`@match` 含当前域名 |
| 提示「四条路都没取到地址」 | 按 `Alt+Shift+D` 自检；看「已扫 N / 命中 M」：N=0 是 hook 没生效，M=0 是数据里没有视频 |
| 提示 `HTTP 200 但内容为空` | 整块 Blob 内存撑不住，v1.5 起 ≥48MB 自动流式；仍失败用 `curl -C -` |
| 下载到 99% 失败 | 同上，v1.5 起中断会保留已写部分 |
| 页面正常但下载卡住 | 自检里 `x.com` 通而 `video CDN` 不通 → 规则没覆盖 `video.twimg.com`，切全局 |
| 弹窗报 `SecurityError` | 用户手势过期，再点一次按钮（地址已缓存） |
| 文件都落在 C 盘 | `Alt+Shift+D` →「保存到」→「选择」，或改 `chrome://settings/downloads` |
| `x_dl.py` 报 SSL / 连接错误 | 加 `--proxy http://127.0.0.1:7897` |
| `x_dl.py` 报 login / private | 加 `--cookies chrome`（或 edge / firefox） |
| m3u8 下载后无声 | 缺 ffmpeg，或只拿到了视频 playlist；装 ffmpeg 重试 |

## 已知限制

- **只有 m3u8 的视频**（部分老视频、回放）脚本下不了，会把 m3u8 地址复制到剪贴板交给 `x_dl.py`。
  原因：浏览器端做 HLS remux 很麻烦，而且 X 的音频常是独立 playlist，硬拼会得到无声视频。
- **敏感/受限推文**的 syndication 只回 tombstone，HTML 对未登录请求也不给媒体 → 依赖登录态。
- 多视频推文会依次下载，文件名加 `_1` `_2`。
- X 换 CDN 域名时，脚本的 `@connect` 需要同步更新。

## 实测记录

用真实推文验证过的部分：

- 推文页 mp4 变体：320x568 / 480x852 / 720x1280 / 1080x1920 + m3u8，提取后正确选中 1080x1920
- CDN 响应头：`content-type: video/mp4`、`access-control-allow-origin: *`、`Accept-Ranges: bytes`
- `Range: bytes=1000000-` → `206`，`Content-Length` 与 `Content-Range` 均正确，续传可行
- `yt-dlp` 下载成功，文件头 `ftyp isom` 正常；无 ffmpeg 时走 `format: b` 也能下（音视频已封装）
- 浏览器内 hook 路径与 File System Access 行为未在无 GUI 环境验证

## 边界

自用、离线观看、不二次传播。别改成批量爬全站的东西。

---

LICENSE 暂未添加，授权方式由作者决定。
