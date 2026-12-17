# Canvas prompt bridge for DeepSeek Harness

> 中文说明（DSH 侧与画布侧两套安装步骤分别写清）：[README.zh.md](./README.zh.md)

Two halves that let you write a prompt in DeepSeek Harness and have it land in an [Infinite Canvas](https://github.com/basketikun/infinite-canvas) node on your LAN — with optional automatic generation.

Since v3 the direction can also be reversed: click **让 DSH 写提示词** in the canvas, send an image plus a requirement to DSH, and the agent writes the prompt back into the canvas target node.

```
DSH plugin (this bundle)                  Canvas plugin (infinite-canvas)
  in-process inbox :8799  ◀── POST /image-request ──  「提示词桥」card: preview images + requirement + requestId
        │                                                  ▲
        ├── wake an active DSH session to look at them     │ poll /queue every 1.5 s
        │                                                  │
        └── canvas_prompt tool POST /prompt ───────────────┘ writes the prompt into the target, then optionally runs generation
```

The inbox lives **inside this DSH plugin**: its `apply()` starts an HTTP server on the configured port while DSH runs. No separate process, no service to keep alive, no gateway or launcher changes.

## Contents

| Path | What |
|---|---|
| `index.js` | DSH Host plugin: in-process inbox + three tools |
| `canvas-plugin/prompt-bridge.js` | Canvas-side plugin: polls the inbox, writes prompts, optional auto-run |
| `cordis.patch.yml` | Loader row for the bundle |
| `docs/DETAIL.md` | Long description shown in the DSH plugin page |

## Install the DSH half

```bash
# from this repository
dsh plugin --profile <profile> add https://github.com/c225820h/dsh-canvas-prompt
# or in the GUI: Plugins → Add plugin → paste the Git address → Install → Enable now
```

Requires `@deepseek-ai/schemastery` (declared as a dependency; a Git install brings it automatically, a local-directory install needs `npm install` in the package directory first).

## Install the canvas half

1. Copy `canvas-plugin/prompt-bridge.js` into `infinite-canvas/web/public/plugins/` and `infinite-canvas/web/dist/plugins/`.
2. Add `"/plugins/prompt-bridge.js"` to both `plugins/index.json` arrays.
3. Reload the canvas page (the plugin has `defaultEnabled: true`).

## Use

1. In DSH, ask the agent to send a prompt, or call the tool directly: `canvas_prompt { prompt }`.
2. In the canvas, open the 「提示词桥」 card and **connect it to the target node** — the connection is the target. Its **邮筒地址** defaults to `http://192.168.3.150:8799`; type another address in that field to override it. Leave **写入后自动生成** checked to start the run immediately.
3. The card polls every 1.5 s; prompts queue in DSH if the page is closed and are written when it reopens.
4. **Image → prompt (v3):** connect images upstream of the target node (or of the bridge card itself; target images win). Gallery nodes that confirmed an image (`metadata.selectedImage`, e.g. PoseAtlas / SMB galleries) count as image sources too, so no image node is required. Open the bridge panel, enter a requirement/style in **让 DSH 写提示词**, optionally pick the output language, and send. The canvas posts downscaled JPEG previews (long edge 1024) to `/image-request`. The DSH plugin injects a user message with those images into one active DSH session and instructs the agent to call `canvas_prompt` with the `target` and `requestId`. The originating bridge card accepts only its own requestId and writes the prompt straight back into the original target node without cloning. Pending requestIds are stored in node metadata and survive a page refresh. An image-capable model and at least one live DSH session are required.
   Automatic target selection skips DSH sessions that are deleted/archived. DSH's delete is effectively an archive: the Agent can remain in the live list, but new messages for it are blocked there, so it never replies. If only deleted/archived sessions remain, the request fails with a clear error; open or restore a session first. While running, the plugin listens for `agent/created` and remembers the most recently opened top-level session, choosing it first; without such a record it falls back to running > larger session sequence. The Host cannot see which session the DSH client currently has focused, so switching to an already-open older session may still pick the wrong one — pin `targetSession` when that matters.
   Image requests still waiting after 5 minutes are cleared automatically. The panel's **取消等待** button clears them immediately (useful when the DSH session was deleted); a late reply for a cleared request is acknowledged but not written to a node.
5. **System prompt (canvas side):** the bridge panel has a **系统提示词** field. Its default is the Qwen-Image 2.1 rewrite spec, which asks for JSON with `rewritten_prompt`, `wh_ratio` and `ratio_follow`. The canvas merges it into the request's `requirement`, so no DSH-side update is needed. When a reply is such JSON, the canvas writes only `rewritten_prompt` into the target node and maps `wh_ratio` to Qwen edit `params.editCanvasRatio` / `params.editCanvasSize` (`ratio_follow` `<image1>` = follow first image; `<imageN>` = use the Nth sent image's aspect ratio). Replies that are not parseable JSON fall back to ordinary prompt text. The combined requirement counts against the DSH side's 4000-character requirement limit (the default spec plus a normal requirement is about 1,100 characters).

## Tools

| Tool | Purpose |
|---|---|
| `canvas_prompt` | Queue a prompt. `prompt` required; `target` optional (node title or id); pass `requestId` when replying to a canvas image request so the originating card writes it back to the request target |
| `canvas_prompt_bridge` | `status` reads the queue length, `clear` empties it |
| `canvas_prompt_config` | Reads the inbox port and the address to enter in the canvas card |

## Configuration

`bridgePort` (default `8799`) is a volatile config field: change it in the profile patch and it applies without restarting DSH.

```yaml
- id: canvas-prompt
  name: "@local/dsh-canvas-prompt"
  config:
    bridgePort: 8799
```

The canvas card holds the DSH address itself, because the page cannot infer which machine runs DSH.

`targetSession` (optional) pins image requests to one DSH session id. When empty, the most recently opened top-level session is preferred; without a recent `agent/created` record, a live top-level session is selected automatically (one that is running wins; otherwise the one with the higher session sequence). Set it when several sessions are open or you switch between older sessions and need a stable target:

```yaml
- id: canvas-prompt
  name: "@local/dsh-canvas-prompt"
  config:
    bridgePort: 8799
    targetSession: "your-session-id"
```

## Limitations

- The inbox binds `0.0.0.0` without authentication. Use it only on a trusted network; never expose it to the internet. The new `/image-request` can inject images into an active DSH session, so it deserves the same (or more) care as `/prompt`.
- Queued prompts are in memory: a DSH restart clears them.
- The canvas card writes `metadata.prompt` (or `metadata.content` for text cards) and triggers `run_generation` only for image, video, audio and text nodes.
- Replies in `/queue` that carry `requestId` are routed only to the bridge card that issued the request. A reply without `requestId` is treated as an ordinary DSH prompt.
- Image requests need an active DSH session whose current model accepts image input; otherwise `/image-request` returns an error and the canvas panel shows it. Images sent to DSH become persistent attachments (they are not auto-deleted), and the canvas sends JPEG previews (long edge 1024), not the original files.
- If several DSH sessions are live and `targetSession` is empty, selection prefers the most recently opened session, but the Host cannot see the client's current focus; switching to an older already-open session may still pick the wrong one. Pin `targetSession` for deterministic routing.
- The injected message asks the agent to call `canvas_prompt`; if the agent only replies in chat, nothing returns to the canvas and the pending requestId stays in the bridge node metadata.

## License

MIT

## Compatibility

This repository ships two halves that must be released together:

| Half | File | Version |
|---|---|---|
| DSH plugin (Host) | `index.js` | `package.json` version |
| Canvas plugin | `canvas-plugin/prompt-bridge.js` | `VERSION` in the file |

Both carry the same `CONTRACT = 3` (v3.2.0) and it is the only wire contract between them:

```
GET  /queue         -> { ok, contract, items: [{ id, target, requestId?, text, at, image?, images? }], nextId }
POST /prompt        -> { text, target?, requestId?, images? }   // DSH -> inbox
POST /image-request -> { requestId?, requirement?, language?, target?, images:[{mediaType,data,name?}] } // canvas -> DSH
POST /ack           -> { ids: [number] }                        // canvas -> inbox
```

The canvas half refuses to write and shows **协议不匹配** when the contract differs, so a stale copy on either side fails loudly instead of silently writing wrong data. Bump `CONTRACT` on both halves in the same commit whenever the protocol changes, keep both versions equal, and delete removed features from both sides.
