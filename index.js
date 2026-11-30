/**
 * Canvas prompt bridge, carried by this plugin itself.
 *
 * apply() starts an in-process HTTP inbox on the configured port. Tools queue
 * prompts into it; the canvas-side 「提示词桥」 card polls it and writes each
 * prompt into the node the user selected there. No separate process, no gateway
 * or launcher changes.
 *
 * Config: bridgePort (volatile, default 8799) — also published in the tools so
 * the canvas card knows which address to poll.
 *
 * @module @local/dsh-canvas-prompt
 */

import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import { networkInterfaces } from 'node:os'
import { basename, extname } from 'node:path'

import z from '@deepseek-ai/schemastery'

/** Cordis plugin name. */
export const name = 'canvas-prompt'
/** Services used by these tools. */
export const inject = ['tools']

/**
 * Wire contract shared with the canvas half; bump together on any protocol change.
 * v2 adds `image` on /prompt items: the canvas half drops a reference image node
 * upstream of the target card and wires it in before writing the prompt.
 */
const CONTRACT = 2

/**
 * Reference images served to the canvas, id -> entry:
 *   { path, type, size, at }  local file, streamed from disk (no resident copy)
 *   { body, type, at }        in-memory bytes, only for data: URLs (no file behind it)
 */
const images = new Map()
/** data: URL 的字节只能在内存里，短一点。 */
const IMAGE_TTL_MS = 30 * 60 * 1000
/** 磁盘文件只记路径，删的只是记录，留久一点免得画布开晚了取不到。 */
const FILE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_IMAGES = 40
/** 单条提示词最多带几张参考图；与工作流 refs.max 对齐（Qwen 2.1 的 images 槽位上限 10）。 */
const MAX_IMAGES_PER_ITEM = 10
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
}

function sweepImages() {
  const now = Date.now()
  for (const [id, entry] of images) {
    const ttl = entry.path ? FILE_TTL_MS : IMAGE_TTL_MS
    if (now - entry.at > ttl) images.delete(id)
  }
  while (images.size > MAX_IMAGES) {
    const oldest = images.keys().next()
    if (oldest.done) break
    images.delete(oldest.value)
  }
}

/** First non-loopback IPv4, so the canvas (possibly on another machine) can fetch the image. */
function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return '127.0.0.1'
}

const baseUrl = (port) => `http://${lanAddress()}:${port}`

/**
 * Turn whatever the agent passed into a URL the canvas can load.
 * Accepts an absolute local path, a data: URL, or an http(s) URL.
 * 本地路径不再读进内存：只记路径，字节在 /img/ 请求时从磁盘流出去。
 */
async function stageImage(input, port) {
  const raw = String(input || '').trim()
  if (!raw) return null

  // 已经是可取地址：直接透传，不占内存也不落盘。
  if (/^https?:\/\//i.test(raw)) {
    return { url: raw, name: raw.split('/').pop() || 'image', bytes: 0 }
  }

  sweepImages()

  if (/^data:/i.test(raw)) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(raw)
    if (!match) throw new Error('image: malformed data URL')
    const mime = (match[1] || 'image/png').toLowerCase()
    const body = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8')
    const ext = Object.keys(MIME_BY_EXT).find((key) => MIME_BY_EXT[key] === mime) || '.png'
    const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}${ext}`
    images.set(id, { body, type: mime, at: Date.now() })
    return { url: `${baseUrl(port)}/img/${id}`, name: `inline${ext}`, bytes: body.length }
  }

  // 本地文件：stat 一下确认存在可读，内存里只留路径与大小。
  const info = await stat(raw)
  if (!info.isFile()) throw new Error(`image: not a file: ${raw}`)
  const detected = extname(raw).toLowerCase()
  const type = MIME_BY_EXT[detected] || 'image/png'
  const ext = MIME_BY_EXT[detected] ? detected : '.png'
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}${ext}`
  images.set(id, { path: raw, type, size: info.size, at: Date.now() })
  return { url: `${baseUrl(port)}/img/${id}`, name: basename(raw) || id, bytes: info.size }
}

const DEFAULT_PORT = 8799
const MAX_ITEMS = 50

export const Config = z.object({
  bridgePort: z
    .number()
    .description('提示词邮筒端口（画布卡片要填同一个端口）')
    .default(DEFAULT_PORT)
    .volatile(),
})

/** In-process inbox shared by the tools and the HTTP routes. */
const inbox = { items: [], seq: 0 }

const json = (res, status, body) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) reject(new Error('body too large'))
    })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })

function createInboxServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
      })
      return res.end()
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, contract: CONTRACT, pending: inbox.items.length })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/img/')) {
      const id = url.pathname.slice('/img/'.length)
      const entry = images.get(id)
      if (!entry) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        return res.end('image expired or unknown')
      }
      const headers = {
        'content-type': entry.type,
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      }
      if (!entry.path) {
        res.writeHead(200, { ...headers, 'content-length': entry.body.length })
        return res.end(entry.body)
      }
      // 磁盘文件：边读边发，内存里不留整张图。
      let size = entry.size || 0
      try {
        size = (await stat(entry.path)).size
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        return res.end('image file missing')
      }
      res.writeHead(200, { ...headers, 'content-length': size })
      const stream = createReadStream(entry.path)
      stream.on('error', () => res.destroy())
      stream.pipe(res)
      return
    }
    if (req.method === 'GET' && url.pathname === '/queue') {
      return json(res, 200, { ok: true, contract: CONTRACT, items: inbox.items, nextId: inbox.seq + 1 })
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      let payload
      try {
        payload = JSON.parse((await readBody(req)) || '{}')
      } catch (error) {
        return json(res, 400, { ok: false, error: `bad json: ${error.message}` })
      }
      const text = String((payload && payload.text) || '').trim()
      if (!text) return json(res, 400, { ok: false, error: 'text is required' })
      // 兼容两种写法：images 数组（按顺序），或单个 image。item 里同时给出 image 与 images，
      // 让只认 image 的旧画布插件仍然能跑，新插件按 images 的顺序接线。
      const rawImages = Array.isArray(payload && payload.images)
        ? payload.images
        : payload && payload.image
          ? [payload.image]
          : []
      const images = rawImages
        .filter((entry) => entry && typeof entry === 'object' && entry.url)
        .slice(0, MAX_IMAGES_PER_ITEM)
        .map((entry) => ({
          url: String(entry.url),
          name: String(entry.name || ''),
          width: Number(entry.width) || 0,
          height: Number(entry.height) || 0,
        }))
      const item = {
        id: (inbox.seq += 1),
        target: String((payload && payload.target) || '').trim(),
        text,
        ...(images.length ? { image: images[0], images } : {}),
        at: Date.now(),
      }
      inbox.items.push(item)
      while (inbox.items.length > MAX_ITEMS) inbox.items.shift()
      return json(res, 200, { ok: true, item, pending: inbox.items.length })
    }
    if (req.method === 'POST' && url.pathname === '/ack') {
      let payload
      try {
        payload = JSON.parse((await readBody(req)) || '{}')
      } catch {
        payload = {}
      }
      const ids = new Set((Array.isArray(payload && payload.ids) ? payload.ids : []).map(Number))
      inbox.items = inbox.items.filter((entry) => !ids.has(entry.id))
      return json(res, 200, { ok: true, pending: inbox.items.length })
    }
    if (req.method === 'POST' && url.pathname === '/clear') {
      inbox.items = []
      return json(res, 200, { ok: true, pending: 0 })
    }
    return json(res, 404, { ok: false, error: 'not found' })
  })
}

async function requestJson(url, init, timeoutMs = 8000) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`inbox returned non-JSON (HTTP ${response.status}): ${text.slice(0, 120)}`)
  }
  if (!response.ok || data.ok === false) {
    throw new Error(`inbox error (HTTP ${response.status}): ${data.error || text.slice(0, 120)}`)
  }
  return data
}

function portOf(config) {
  const field = config && config.bridgePort
  const value = field && typeof field.get === 'function' ? field.get() : field
  const port = Number(value)
  return Number.isFinite(port) && port > 0 && port < 65536 ? Math.trunc(port) : DEFAULT_PORT
}

/** Register the inbox and its tools. */
export function apply(ctx, config) {
  let server = null
  let listeningPort = portOf(config)

  try {
    server = createInboxServer()
    server.listen(listeningPort, '0.0.0.0')
    server.on('error', (error) => {
      console.warn(`[canvas-prompt] 邮筒监听 ${listeningPort} 失败：${error.message}`)
    })
  } catch (error) {
    console.warn(`[canvas-prompt] 无法启动邮筒：${error.message}`)
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        server?.close()
      } catch {}
    })
  }

  const local = () => `http://127.0.0.1:${listeningPort}`

  ctx.tools.register({
    name: 'canvas_prompt',
    description:
      'Queue a prompt for the Infinite Canvas. The canvas-side 提示词桥 card polls this plugin\'s in-process inbox and writes the prompt into the node the user selected there. Queue several prompts to send several. Pass `image` to also drop a reference image node on the canvas and wire it into the target node before the prompt runs.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Prompt text to write into the canvas node.' },
      target: { type: 'string', description: 'Optional node title or node id in the canvas. Omit to use the node the user selected in the bridge card.' },
      image: {
        type: 'string',
        description:
          'Optional single reference image: an absolute local path (e.g. a DSH attachment), a data: URL, or an http(s) URL. Shorthand for a one-element `images`.',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional reference images in order (up to 10): absolute local paths, data: URLs, or http(s) URLs. The canvas wires them into the target node in exactly this order as image_1, image_2, ...',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['pending', 'id', 'port'],
        properties: {
          pending: { type: 'number', description: 'Queued prompts waiting for the canvas page, including this one.' },
          id: { type: 'number', description: 'Queue id of this prompt.' },
          port: { type: 'number', description: 'Inbox port the canvas card must poll.' },
          imageUrl: { type: 'string', description: 'URL of the first attached reference image, when one was attached.' },
          imageUrls: { type: 'array', items: { type: 'string' }, description: 'URLs of every attached reference image, in the order they will be wired as image_1, image_2, ...' },
        },
      },
      render: (_args, value) =>
        [
          {
            type: 'text',
            text: `已入队（#${value.id}，待处理 ${value.pending} 条）。画布卡片轮询 :${value.port}，会写入你选中的节点${
              Array.isArray(value.imageUrls) && value.imageUrls.length
                ? `，并按顺序把 ${value.imageUrls.length} 张参考图建成图片卡连上去`
                : ''
            }。`,
          },
        ],
    },
    async execute(args) {
      const prompt = String((args && args.prompt) || '').trim()
      if (!prompt) throw new Error('prompt must not be empty')
      // 顺序：单张 image 在前，然后按 images 给出的顺序；同一路径去重，最多 MAX_IMAGES_PER_ITEM 张。
      const inputs = []
      if (args && args.image) inputs.push(String(args.image))
      if (Array.isArray(args && args.images)) for (const entry of args.images) if (entry) inputs.push(String(entry))
      const unique = []
      for (const entry of inputs) if (!unique.includes(entry)) unique.push(entry)
      const staged = []
      for (const entry of unique.slice(0, MAX_IMAGES_PER_ITEM)) {
        const one = await stageImage(entry, listeningPort)
        if (one) staged.push(one)
      }
      const data = await requestJson(`${local()}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: prompt,
          target: String((args && args.target) || '').trim(),
          ...(staged.length ? { images: staged } : {}),
        }),
      })
      return {
        pending: Number(data.pending) || 0,
        id: Number(data.item && data.item.id) || 0,
        port: listeningPort,
        ...(staged.length ? { imageUrls: staged.map((one) => one.url) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'canvas_prompt_bridge',
    description: 'Check this plugin\'s inbox, or clear it. Use status to see whether prompts are piling up unread (canvas page closed); clear drops them.',
    parameters: {
      action: { type: 'string', enum: ['status', 'clear'], description: 'status reads the queue length; clear empties it. Defaults to status.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'pending', 'port'],
        properties: {
          ok: { type: 'boolean', description: 'Whether the inbox answered.' },
          pending: { type: 'number', description: 'Queued prompts after this call.' },
          port: { type: 'number', description: 'Inbox port.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `邮筒 :${value.port} 正常，待处理 ${value.pending} 条。` }],
    },
    async execute(args) {
      const action = args && args.action === 'clear' ? 'clear' : 'status'
      if (action === 'clear') {
        const data = await requestJson(`${local()}/clear`, { method: 'POST' })
        return { ok: true, pending: Number(data.pending) || 0, port: listeningPort }
      }
      const data = await requestJson(`${local()}/health`, {})
      return { ok: data.ok !== false, pending: Number(data.pending) || 0, port: listeningPort }
    },
  })

  ctx.tools.register({
    name: 'canvas_prompt_config',
    description: 'Read the inbox port this plugin listens on, and the address the canvas card should poll.',
    parameters: {
      action: { type: 'string', enum: ['get'], description: 'Read the current port and the address to enter in the canvas card.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['port', 'address'],
        properties: {
          port: { type: 'number', description: 'Inbox port.' },
          address: { type: 'string', description: 'Address the canvas 提示词桥 card should poll.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `邮筒端口 ${value.port}；画布卡片填：${value.address}` }],
    },
    async execute() {
      const entry = ctx.fiber && ctx.fiber.entry
      const editor = ctx.get('configEditor')
      const nextPort = entry !== undefined && editor !== undefined ? portOf(config) : listeningPort
      return { port: nextPort, address: `http://<本机局域网IP>:${nextPort}` }
    },
  })
}
