# 画布提示词桥

在 DeepSeek Harness 和局域网里的 Infinite Canvas 之间双向传内容：

- **DSH → 画布**：agent 写好提示词，画布侧「提示词桥」卡片取走并写进目标节点，可选直接生成。
- **画布 → DSH**（v3）：在画布点「让 DSH 写提示词」，把图片和需求发给 DSH，agent 看图写好后自动写回原目标节点。

## 链路

```
DSH 插件（index.js）
  内置邮筒 :8799
    ◀── 画布卡片每 1.5 秒轮询 /queue
    ◀── POST /image-request（画布：图片预览 + 需求 + requestId）
    ── 把图片和要求作为用户消息追加到活跃 DSH 会话
    ── canvas_prompt 工具 POST /prompt（agent 回写提示词）
    ── 画布卡片按 requestId 写回目标节点
```

## 工具

| 工具 | 作用 |
|---|---|
| `canvas_prompt` | 把一段提示词放进队列。`prompt` 必填；`target` 可选（节点标题或 id）；回复画布图片请求时带 `requestId` |
| `canvas_prompt_bridge` | `status` 查看队列长度，`clear` 清空队列 |
| `canvas_prompt_config` | 查看当前邮筒端口和画布卡片应填的地址 |

## 画布面板

「提示词桥」卡片面板提供：

- **邮筒地址**：默认 `http://192.168.3.150:8799`，可改。
- **写入后自动生成**：写入后是否立刻对该节点触发 `run_generation`。
- **让 DSH 写提示词**：需求/风格输入框、输出语言、发送按钮；显示参考图数量。
- **系统提示词**：默认是 Qwen-Image 2.1 提示词改写规范（要求返回 `rewritten_prompt` / `wh_ratio` / `ratio_follow` 的 JSON），可以改写或清空，带「恢复默认」。它会被并入本次请求的 `requirement` 发给 DSH，所以 DSH 侧无需升级。
- **JSON 回写**：DSH 返回可解析的 `rewritten_prompt` JSON 时，画布只把 `rewritten_prompt` 写进目标节点；`wh_ratio` 设置 Qwen 编辑的 `params.editCanvasRatio` / `editCanvasSize`，`ratio_follow` 的 `<image1>` 用「跟随首图」，`<imageN>` 按第 N 张参考图比例计算尺寸。解析不到 JSON 或字段缺失时按普通文本写回。
- **队列 / 克隆卡 / 连接测试**：和旧版一样。

发给 DSH 的参考图取目标节点上游的图片节点或图库节点（PoseAtlas / SMB 图库里「确认使用」后写入 `metadata.selectedImage` 的图）；目标节点没有上游图片时取这张桥卡自己上游的图片。图片先缩成长边 1024 的 JPEG 预览，最多 10 张。原图留在画布。

## 图片请求的处理

1. 画布 `POST /image-request`，带 `requestId`、`requirement`、`language`、`target` 和图片预览。
2. DSH 插件选一个活跃会话：优先插件运行期间最近 `agent/created` 的顶层未归档会话，没有记录时按「正在运行 > session seq 更大」选择，并跳过已删除/归档会话；可用 `targetSession` 固定。然后把图片和一段清晰的指令作为一条用户消息 `followup` 给它。
3. 指令要求 agent 写完后必须调用 `canvas_prompt`，带上目标节点和同一个 `requestId`。
4. 画布侧只让发起请求的那张桥卡处理这个 `requestId`，强制写回原目标节点，不按普通队列模式克隆新卡。等待中的 requestId 记录在节点 metadata 里，刷新不丢；超过 5 分钟自动清除，面板也可点「取消等待」。被清除/取消的 requestId 之后若收到晚到回写，只确认 DSH 队列项，不再写节点。

## 配置

```yaml
- id: canvas-prompt
  name: "@local/dsh-canvas-prompt"
  config:
    bridgePort: 8799
    targetSession: ""   # 可选：固定图片请求投递到的 DSH 会话 ID
```

`bridgePort` 是 volatile 字段，改后不用重启 DSH。`targetSession` 留空时会选最近活跃的顶级会话；多个会话并存且需要稳定指向时应手动指定。

## 使用前提

1. DSH 侧与画布侧插件版本一致（当前 3.2.0，`CONTRACT = 3`）。
2. 画布页面里有「提示词桥」卡片，并连到了目标节点。
3. 图片请求要求：至少一个活跃 DSH 会话；目标会话当前模型支持图片输入。
4. 画布页面开着；关页时提示词留在队列里，重开补写。

## 限制

- 邮筒绑 `0.0.0.0` 且没有鉴权，只在可信局域网使用；`/image-request` 可以把图片注入一个活跃 DSH 会话。
- 队列在内存里，最多 50 条，DSH 重启清空；图片附件按 DSH 的附件策略持久化、不自动删除。
- 回复必须带 `requestId` 才会被画布按图片请求处理；agent 只聊天不调 `canvas_prompt` 时画布收不到结果。
- 各画布实例的插件目录独立，每个 instance 都要单独部署画布侧插件。

## 与 DSH 侧匹配

DSH 侧 `package.json` 版本和画布侧 `VERSION` 都是 3.2.0；`CONTRACT = 3`。协议不一致时画布卡片显示「协议不匹配」并停止取件，升级时两半一起换。
