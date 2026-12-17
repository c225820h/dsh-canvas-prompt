# 画布提示词桥（中文说明）

在 DeepSeek Harness 里写提示词，直接落到局域网里 Infinite Canvas 的某个节点上，可选写入后立即开始生成。

v3 也支持反过来：在画布点「让 DSH 写提示词」，把图片和要求发给 DSH，DSH 看图写好后自动写回画布目标节点。

这个仓库装的是**两半**，缺一半链路就不通：

```
DSH 侧插件（本仓库根目录 index.js）                画布侧「提示词桥」卡片（canvas-plugin/prompt-bridge.js）
  内置邮筒 :8799   ◀──── POST /image-request ────  点「让 DSH 写提示词」：压缩预览图 + 要求 + requestId
        │                                               ▲
        ├── 唤醒一个活跃的 DSH 会话看图写提示词             │ 每 1.5 秒轮询 /queue
        │                                               │
        └── canvas_prompt 工具 POST /prompt ───────────┘ 写进目标节点，可选触发 run_generation
```

- **DSH 侧**：`index.js`。它的 `apply()` 在 DSH 进程里起一个 HTTP 邮筒，监听 `0.0.0.0:8799`，并提供 `canvas_prompt` / `canvas_prompt_bridge` / `canvas_prompt_config` 三个工具。**不需要另起进程，不用改网关或启动器。**
- **画布侧**：`canvas-plugin/prompt-bridge.js`。一个画布插件，轮询邮筒、写提示词、按需触发生成，并在面板里提供「让 DSH 写提示词」的输入框和按钮。

两半是**两套独立安装**，互不代劳：DSH 侧装一次全局通用；画布侧是静态文件，**哪个画布实例要用，就单独往那份目录放一份**。

> ⚠️ 版本前提：看图写提示词需要 DSH 侧与画布侧都升级到 **v3.2.0（CONTRACT = 3）**。旧版只能发提示词；协议不一致时画布卡片会显示「协议不匹配」并停止取件。

---

## 一、DSH 侧安装

包装进的是 DSH 的 profile，装一次所有会话都能用。

### 方式 A：DSH 界面里装（推荐）

DSH → Plugins（插件）→ Add plugin（添加插件）→ 粘贴本仓库地址：

```
https://github.com/c225820h/dsh-canvas-prompt
```

→ 安装 → 立即启用。

### 方式 B：命令行装

```bash
dsh plugin --profile <你的 profile> add https://github.com/c225820h/dsh-canvas-prompt
```

### 方式 C：本地目录装

把这个仓库目录拷到目标机器，然后在 DSH 里「Plugins → Add plugin → 选本地目录」；或者软链进 profile 的 `node_modules`，并在 profile 的 `package.json` 里登记：

```json
{
  "dependencies": { "@local/dsh-canvas-prompt": "github:c225820h/dsh-canvas-prompt" },
  "dsh": { "profile": { "bundles": ["@local/dsh-canvas-prompt"] } }
}
```

本地目录安装需要先在包目录里 `npm install`（依赖 `@deepseek-ai/schemastery`）；走 Git 地址安装会自带依赖。

### 装完验证

1. **重启 DSH**（邮筒是在插件 `apply()` 里 `listen` 的，不重启不生效）。
2. 确认端口在听：

```bash
curl http://127.0.0.1:8799/health
# {"ok":true,"pending":0}
```

3. 确认工具出现：`canvas_prompt`、`canvas_prompt_bridge`、`canvas_prompt_config`。

### 卸载

从 profile 的 `package.json` 里同时删掉 `dependencies` 里那一行和 `dsh.profile.bundles` 里那一项，再删掉 `node_modules/@local/dsh-canvas-prompt` 目录，然后重启 DSH。**只删一处不行**：只删依赖，加载器还会去加载；只删 bundles，安装记录还留着。

---

## 二、画布侧安装

画布插件是静态文件，没有包管理器，靠目录扫描自动发现。

### 放两个文件

```
<画布项目>/infinite-canvas/web/dist/plugins/prompt-bridge.js      ← 运行时真正托管的是这份
<画布项目>/infinite-canvas/web/public/plugins/prompt-bridge.js    ← 重建 front-end 时不被冲掉用这份
```

`dist/` 是**必需**的；`public/` 是为了下次 `npm run build` 时不丢，两份都放最省心。

### 改两处 index.json

`dist/plugins/index.json` 与 `public/plugins/index.json` 各加一条：

```json
"/plugins/prompt-bridge.js"
```

### 刷新画布

插件声明了 `defaultEnabled: true`，刷新页面就会自动启用，不需要手动开开关。

### 落到哪一份画布上

画布可能同时存在多份，**各读各自的 `plugins/` 目录，互不相通**：

| 画布实例 | 放文件的目录 |
|---|---|
| 工作台直连（如 `http://<画布主机>:3000`） | `<画布项目>/infinite-canvas/web/dist/plugins/` |
| DSH 侧边栏内嵌画布（8294） | `<DSH profile>/node_modules/dsh-wujie-canvas/web/plugins/` |

两份都对 `index.json` 做同样的登记。别指望装一处两边都有——连画布项目数据（localStorage）都是按 origin 隔离的。

---

## 三、使用

1. 在画布里新建一个 **提示词桥** 节点（在节点插件列表里，图标 BRG）。
2. 点开它的面板：
   - **邮筒地址**：默认 `http://192.168.3.150:8799`（跑 DSH 插件的那台机器）；需要时直接在输入框里改成别的地址。
     ⚠️ 卡片默认值是「页面自己的主机名 + 8799」。当画布在 200、DSH 在 150 时，这个默认值必然填错，必须手改成 DSH 那台的 IP。
   - **写入目标**：把桥卡连到目标节点，连线即目标（面板里只读显示当前连到谁）。
   - **写入后自动生成**：勾上则写入后立即 `run_generation`；不勾只写提示词，你自己点生成。
   - **测试邮筒**：连通性自检；**清空队列**：丢弃积压。
3. 在 DSH 里让 agent 发提示词，或直接调工具：

```
canvas_prompt { prompt: "雨夜街口红裙女子，逆光，镜头浅景深" }
```

4. 卡片每 1.5 秒取一次件。页面关着时提示词留在 DSH 队列里，重开页面会补写。

5. **让 DSH 看图写提示词**（v3）：
   - 在画布把图片连到目标节点的上游（或接到提示词桥卡片自己的上游；目标节点上游优先）。上游除了普通图片节点，也认 PoseAtlas / SMB 图库节点里「确认使用」的图（`metadata.selectedImage`），不需要先生成图片节点。
   - 点开提示词桥面板，在「让 DSH 写提示词」里填要求和风格，可选输出语言，点发送。
   - 画布把图片缩成长边 1024 的 JPEG 预览，连同需求、目标节点、requestId POST 到 DSH 的 `/image-request`。
   - DSH 把图片和要求作为一条用户消息追加到当前活跃会话（DSH 里的 agent 会真正看到图），并在消息里要求它写完后调用 `canvas_prompt`，带上 `target` 和 `requestId`。
   - 发起请求的那张桥卡只认自己的 requestId，直接把提示词写回原目标节点，不按普通队列模式克隆新卡；等待中的 requestId 存在节点 metadata 里，刷新页面不丢。
   - 前提：至少有一个可用的 DSH 会话在线，且目标会话当前模型支持图片输入。有多个会话时默认选最近活跃的；可以在 DSH 插件配置里用 `targetSession` 固定会话 ID。
   - 自动选会话会跳过 DSH 里「已删除 / 归档」的会话。DSH 的删除实际是归档：会话的 Agent 可能还在列表里，但它的新消息会被 DSH 拦截，不会处理，也不会回写。若只剩已删除/归档的会话，发送会直接报错，请先在 DSH 打开一个新会话或恢复原会话。
   - 插件运行期间会监听 DSH 的 `agent/created` 事件，记住最近新开的顶层会话，并优先把请求投递到它；没有这种记录时才回退到「正在运行 > session seq 更大」的旧规则。Host 侧拿不到你在 DSH 界面里当前选中的会话；如果只是切换一个早已打开的旧会话，请用 `targetSession` 固定。
   - 面板里还有「系统提示词」输入框，默认是 Qwen-Image 2.1 提示词改写规范（要求只输出 `rewritten_prompt` / `wh_ratio` / `ratio_follow` 的 JSON）。它随本次请求并入 `requirement` 发给 DSH，不需要修改或重启 DSH 侧。
   - 如果 DSH 把这种 JSON 写回，画布只取 `rewritten_prompt` 写进目标节点；`wh_ratio` 映射到 Qwen 编辑画布的 `params.editCanvasRatio` / `params.editCanvasSize`，`ratio_follow` 的 `<image1>` 对应「跟随首图」，`<imageN>` 按第 N 张参考图的比例计算输出尺寸。解析不到 JSON 时按普通文本写回。
   - 等待超过 5 分钟会自动从节点上清除；面板有「取消等待」按钮，DSH 会话被删或一直不回写时可以立即解除。清除/取消后即使 DSH 晚到回写，画布也只确认队列、不再写节点。
   - 系统提示词会一起算进 DSH 侧 4000 字的 `requirement` 上限；默认规范加普通需求约 1,100 字，够用；改得很长时留意可能被截断。

---

## 四、工具

| 工具 | 作用 |
|---|---|
| `canvas_prompt` | 投递一条提示词。`prompt` 必填；`target` 可选（节点标题或 id），留空则用卡片里选的目标；回复画布图片请求时带 `requestId`，画布会把词写回发起请求的目标节点 |
| `canvas_prompt_bridge` | `status` 看待处理条数，`clear` 清空队列 |
| `canvas_prompt_config` | 读取邮筒端口，以及该填进画布卡片的地址 |

## 五、邮筒接口

如果只想自己写个客户端，直接用这几个路由：

| 路由 | 说明 |
|---|---|
| `GET /health` | `{ok, contract, pending}` |
| `GET /queue` | `{ok, contract, items[], nextId}`，**不删除**，取件靠 ack；回复可能带 `requestId` |
| `POST /prompt` | `{text, target?, requestId?}` → `{ok, item, pending}` |
| `POST /image-request` | `{requestId?, requirement?, language?, target?, images:[{mediaType,data,name?}]}` → `{ok, requestId, sessionId}`；画布 → DSH，会唤醒目标会话 |
| `POST /ack` | `{ids:[...]}` 确认已写入，从队列删除 |
| `POST /clear` | 清空队列 |

## 六、配置

`bridgePort`（默认 `8799`）是易变配置项，改 profile patch 后不用重启 DSH：

```yaml
- id: canvas-prompt
  name: "@local/dsh-canvas-prompt"
  config:
    bridgePort: 8799
```

改端口后，画布卡片里的地址也要跟着改。

`targetSession`（可选）固定画布图片请求投递到的 DSH 会话 ID；留空时优先最近新开的顶层会话，没有新开记录时再按「正在运行 > session seq 更大」选。把 DSH 会话 ID 填在这里即可避免多个会话并存或切换旧会话时选错：

```yaml
- id: canvas-prompt
  name: "@local/dsh-canvas-prompt"
  config:
    bridgePort: 8799
    targetSession: "你的会话 ID"
```

## 七、限制

- 邮筒绑 `0.0.0.0` 且**没有鉴权**。只在可信内网使用，不要映射到公网。新加的 `/image-request` 可以把图片注入一个活跃 DSH 会话，风险与 `/prompt` 相同，但影响更大。
- 队列在内存里，最多 50 条，**DSH 重启即清空**。
- `GET /queue` 里的图片回复按 `requestId` 路由到发起请求的桥卡；回复必须带 `requestId`，否则会被当作普通 DSH 提示词处理。
- 画布侧写的是 `metadata.prompt`（文本节点写 `metadata.content`）；只有 image / video / audio / text 四类节点会触发 `run_generation`。
- 卡片地址存在**画布项目**里（节点 metadata），换项目要重填；邮筒端口存在 **DSH profile** 里，两边是分开的。
- 图片请求要求目标会话**当前模型支持图片输入**；没有活跃会话或模型不支持时接口直接返回错误，画布面板会显示。
- `/image-request` 的图片会成为 DSH 的持久附件（按 DSH 的附件策略不会自动删除）；画布发的是缩到长边 1024 的 JPEG 预览，不是原图。
- `targetSession` 留空且同时有多个活跃 DSH 会话时，会优先用最近新开的；没有新开记录时按「正在运行 > session seq 更大」选一个。Host 侧看不到 DSH 界面当前焦点，切换已打开的旧会话后可能仍指向另一个，需要稳定指向时配置 `targetSession`。
- 注入的消息会要求 agent 写完提示词后调用 `canvas_prompt` 回写；如果 agent 只聊天不调工具，画布不会收到词，等待中的 requestId 会留在桥卡 metadata 里。

## 许可

MIT

## 版本匹配

本仓库同时发布互相配合的两半，必须一起升级：

| 半边 | 文件 | 版本 |
|---|---|---|
| DSH 侧（Host） | `index.js` | `package.json` 的 version |
| 画布侧 | `canvas-plugin/prompt-bridge.js` | 文件内的 `VERSION` |

两边都写着同一个 `CONTRACT = 3`（当前版本 3.2.0），它是两边唯一的协议约定：

```
GET  /queue         -> { ok, contract, items: [{ id, target, requestId?, text, at, image?, images? }], nextId }
POST /prompt        -> { text, target?, requestId?, images? }   // DSH -> 邮筒
POST /image-request -> { requestId?, requirement?, language?, target?, images:[{mediaType,data,name?}] } // 画布 -> DSH
POST /ack           -> { ids: [number] }                        // 画布 -> 邮筒
```

协议不一致时，画布侧**拒绝写入并显示「协议不匹配」**，不会静默写错数据。改协议时必须在同一次提交里同时改两边的 `CONTRACT`、保持版本号一致，并且删功能时两半都删干净。
