// 提示词桥（画布侧）：轮询 DSH 插件内置的邮筒，写入「连线指向」的节点，可选写入后自动生成。
// 目标只用连线：把这张卡连到目标节点即可，不再有下拉框。
export default function (runtime) {
    const { React, antd } = runtime;
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const { Button } = antd || {};

    const NODE_TYPE = "prompt-bridge:card";
    const VERSION = "3.1.0";
    /** 必须与 DSH 侧的 CONTRACT 一致；不一致就拒绝写入并提示。 */
    const CONTRACT = 3;
    const POLL_MS = 1500;
    /** 看图请求等待上限：超时后自动从节点上清除，避免 DSH 会话被删后一直卡在等待中。 */
    const IMAGE_REQUEST_TTL_MS = 5 * 60 * 1000;
    // 看图写提示词：最多发 10 张缩到长边 1024 的 JPEG 预览，原图仍留在画布。
    const MAX_IMAGE_PREVIEWS = 10;
    const IMAGE_PREVIEW_EDGE = 1024;
    const IMAGE_PREVIEW_QUALITY = 0.86;
    const DEFAULT_SYSTEM_PROMPT = `你是 Qwen-Image 2.1 的图片编辑提示词改写器。根据用户的中文指令和输入图片，把模糊、简短的编辑要求改写成一段精确、可执行的中文编辑指令，并只输出一个 JSON 对象，字段固定为 rewritten_prompt、wh_ratio、ratio_follow，不输出任何其他文字或代码块。

规则：
1. 多图输入必须用 <image1>、<image2>… 指代，并明确每张图的角色（人物、服装、姿势、场景各来自哪张，画布或构图基准是哪张）；单图输入不用标签。
2. 只修改用户指定的属性，并把这一改动写得充分、明确；其余内容用一句"保持……不变"概括，不逐项复述未改动的元素。
3. 被改动的属性写到可观察的具体程度：人物身份特征、发型发饰、服装逐件（颜色、材质、款式、配饰）、姿势（肢体位置、朝向、重心、视角）、景别与构图、背景、光线、材质质感；所有细节只能来自图片与用户要求，不得编造。
4. 当任务是"给这个人物出一张新图"（写真、换装、合成、换场景）时，主动构建场景、光线、构图与氛围。
5. rewritten_prompt 是单段连续中文，不含换行；不写分辨率或画幅比例；尽量用肯定句（"保持……不变"），不写"禁止……"。
6. 尺寸：用户指定了比例或横竖版时，wh_ratio 填对应比例、ratio_follow 留空；否则按画布图填 ratio_follow（多图选构图/景别来源的那张，单图填 <image1>；扩图、三视图/多宫格按规则推导 wh_ratio）；wh_ratio 与 ratio_follow 互斥，有值的一方决定输出尺寸。
7. 图片中可见文字必须用引号给出原文字符，并按其原有语言书写；没有文字就不要在提示词中提及文字。
8. 只输出 JSON：{"rewritten_prompt":"...","wh_ratio":"","ratio_follow":"<imageX>"}`;
    // 克隆新卡时剔掉的字段：上一轮的运行结果与任务状态。
    // 留着会让新卡顶着旧图、旧任务 ID 和旧错误，看起来像没生效。
    const RESULT_KEYS = [
        "status",
        "errorDetails",
        "images",
        "primaryImageId",
        "storageKey",
        "mimeType",
        "bytes",
        "durationMs",
        "previewUrl",
        "previewMime",
        "previewStep",
        "previewTotal",
        "stepProgress",
        "generationStartedAt",
        "generationDurationMs",
        "videoTaskId",
        "videoTaskProvider",
        "captionStatus",
        "captionError",
        "promptOptimizeStatus",
        "promptOptimizeError",
        "model3d",
        "stage3d",
    ];
    /** 默认邮筒：跑 DSH 插件的那台机器。面板里填地址可以覆盖。 */
    const DEFAULT_BASE = "http://192.168.3.150:8799";

    const OK = "#16a34a";
    const BAD = "#dc2626";
    const ACCENT = "#2563eb";
    const WARN = "#d97706";

    const FALLBACK_THEME = {
        node: {
            panel: "#fbfaf7",
            fill: "#e7e5df",
            stroke: "#d6d3ca",
            text: "#292524",
            muted: "#78716c",
            faint: "#a8a29e",
            label: "#57534e",
            placeholder: "#8a8479",
        },
    };

    const TYPE_LABEL = {
        text: "文本",
        image: "图片",
        video: "视频",
        audio: "音频",
        "free-card": "自由卡片",
        automation: "自动化",
        "short-drama": "短剧",
    };
    const SKIP_TYPES = new Set(["group", "config"]);
    const GENERATION_MODES = new Set(["image", "video", "audio", "text"]);

    const paletteOf = (theme) => (theme && theme.node ? theme : FALLBACK_THEME);
    const isDarkPalette = (palette) => {
        const hex = String(palette.node.fill || "#e7e5df").replace("#", "");
        if (hex.length < 6) return false;
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
    };

    function tint(palette, kind) {
        const dark = isDarkPalette(palette);
        const map = {
            block: dark ? "rgba(255,255,255,.05)" : "rgba(0,0,0,.035)",
            okSoft: dark ? "rgba(22,163,74,.18)" : "rgba(22,163,74,.12)",
            badSoft: dark ? "rgba(220,38,38,.18)" : "rgba(220,38,38,.12)",
            accSoft: dark ? "rgba(37,99,235,.22)" : "rgba(37,99,235,.10)",
            warnSoft: dark ? "rgba(217,119,6,.20)" : "rgba(217,119,6,.12)",
        };
        return map[kind] || map.block;
    }

    function typeLabel(type) {
        if (TYPE_LABEL[type]) return TYPE_LABEL[type];
        const raw = String(type || "?");
        return raw.includes(":") ? raw.split(":").pop() : raw;
    }

    function baseOf(node) {
        const raw = String((node?.metadata || {}).bridgeBase || "").trim();
        return (raw || DEFAULT_BASE).replace(/\/+$/, "");
    }

    function promptOf(node) {
        const meta = node?.metadata || {};
        return String(meta.prompt || meta.content || "").trim();
    }

    function titleOf(node) {
        const title = String(node?.title || "").trim();
        if (title) return title;
        const first = promptOf(node).split("\n")[0];
        return first ? first.slice(0, 24) : node?.id || "未命名";
    }

    function generationModeOf(node) {
        if (!node) return "";
        if (GENERATION_MODES.has(node.type)) return node.type;
        const meta = node?.metadata || {};
        return GENERATION_MODES.has(meta.generationMode) ? meta.generationMode : "";
    }

    function supportsWrite(node) {
        return Boolean(node) && !SKIP_TYPES.has(node.type);
    }

    /** 画布上从这张卡连出去的下游节点，作为唯一目标来源。 */
    function linkedTarget(ctx) {
        let list = [];
        try {
            list = ctx.getDownstream?.() || [];
        } catch {
            list = [];
        }
        return list.filter(supportsWrite)[0] || null;
    }

    /**
     * 目标卡上游的全部图片节点（靠连线提供的参考图，可能有多张）。
     * 克隆出来的新卡逐张共连同一批输入图，而不是只连第一张。
     */
    function upstreamImages(ctx, nodeId) {
        const connections = ctx.getConnections?.() || [];
        const seen = new Set();
        const sources = [];
        for (const connection of connections) {
            if (connection.toNodeId !== nodeId || connection.role === "lineage") continue;
            const source = ctx.getNode?.(connection.fromNodeId);
            if (isImageSource(source) && !seen.has(source.id)) {
                seen.add(source.id);
                sources.push(source);
            }
        }
        return sources;
    }

    /** 图库等插件节点把当前确认的图片放在 metadata.selectedImage；有它也能当图片输入。 */
    function selectedImageUrlOf(node) {
        const selected = node?.metadata?.selectedImage;
        return selected && typeof selected === "object" && selected.url ? String(selected.url).trim() : "";
    }

    function isImageSource(node) {
        return Boolean(node) && (node.type === "image" || Boolean(selectedImageUrlOf(node)));
    }

    /**
     * 参考图的卡片尺寸：按原始比例缩到 320 以内，取不到就退回方形占位。
     * 只影响卡片外观，不影响生成时的实际分辨率。
     */
    /** 图片节点当前可用于识别的图片地址（优先 primaryImageId）；图库节点用确认的 selectedImage。 */
    function imageContentOf(node) {
        const selectedUrl = selectedImageUrlOf(node);
        if (selectedUrl) return selectedUrl;
        const meta = node?.metadata || {};
        const images = Array.isArray(meta.images) ? meta.images : [];
        const primary = images.find((image) => image && image.id === meta.primaryImageId) || images[0];
        return String((primary && primary.content) || meta.content || "").trim();
    }

    /**
     * 发给 DSH 的参考图：优先目标节点上游的图片；目标没有上游图时，
     * 退回这张桥卡自己上游的图片（方便直接把图片接在桥卡上）。
     */
    function promptSourceImages(ctx, target) {
        const result = [];
        const seen = new Set();
        const add = (node) => {
            if (!isImageSource(node) || seen.has(node.id)) return;
            seen.add(node.id);
            result.push(node);
        };
        if (target) for (const node of upstreamImages(ctx, target.id)) add(node);
        if (!result.length) {
            let upstream = [];
            try {
                upstream = ctx.getUpstream?.() || [];
            } catch {
                upstream = [];
            }
            for (const node of upstream) add(node);
        }
        return result;
    }

    async function imagePreviewOf(content) {
        let blob;
        try {
            const response = await fetch(content, { cache: "force-cache" });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            blob = await response.blob();
        } catch (error) {
            throw new Error(`无法读取图片（${error?.message || error}）`);
        }
        let bitmap = null;
        let image = null;
        let objectUrl = "";
        try {
            if (typeof createImageBitmap === "function") {
                try {
                    bitmap = await createImageBitmap(blob);
                } catch {
                    bitmap = null;
                }
            }
            let width;
            let height;
            if (bitmap) {
                width = bitmap.width;
                height = bitmap.height;
            } else {
                objectUrl = URL.createObjectURL(blob);
                image = new Image();
                await new Promise((resolve, reject) => {
                    image.onload = resolve;
                    image.onerror = () => reject(new Error("图片无法解码"));
                    image.src = objectUrl;
                });
                width = image.naturalWidth || image.width;
                height = image.naturalHeight || image.height;
            }
            if (!width || !height) throw new Error("图片尺寸无效");
            const scale = Math.min(1, IMAGE_PREVIEW_EDGE / Math.max(width, height));
            const targetWidth = Math.max(1, Math.round(width * scale));
            const targetHeight = Math.max(1, Math.round(height * scale));
            const canvas = document.createElement("canvas");
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            const context = canvas.getContext("2d");
            if (!context) throw new Error("无法创建图片画布");
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, targetWidth, targetHeight);
            context.drawImage(bitmap || image, 0, 0, targetWidth, targetHeight);
            const dataUrl = canvas.toDataURL("image/jpeg", IMAGE_PREVIEW_QUALITY);
            return { mediaType: "image/jpeg", data: dataUrl.slice(dataUrl.indexOf(",") + 1), width, height };
        } finally {
            if (bitmap && typeof bitmap.close === "function") bitmap.close();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        }
    }

    async function prepareImagePreviews(nodes) {
        const previews = [];
        for (const node of nodes.slice(0, MAX_IMAGE_PREVIEWS)) {
            const content = imageContentOf(node);
            if (!content) throw new Error(`图片节点「${titleOf(node)}」还没有可发送的图片`);
            const preview = await imagePreviewOf(content);
            previews.push({ ...preview, name: `${String(titleOf(node) || "image").slice(0, 60)}.jpg` });
        }
        return previews;
    }

    function systemPromptOf(meta) {
        const value = meta?.bridgeSystemPrompt;
        return typeof value === "string" ? value : DEFAULT_SYSTEM_PROMPT;
    }

    /**
     * DSH 侧的 /image-request 把 requirement 原样放进“用户要求”。
     * 系统提示词并入 requirement 传给 DSH，DSH 侧不需要额外协议字段。
     */
    function composeRequirementForDsh(systemPrompt, requirement) {
        const system = String(systemPrompt || "").trim();
        const request = String(requirement || "").trim();
        if (!system) return request;
        return [
            "【系统提示词（必须遵守；其中的“只输出 JSON / 不要输出其他文字”指下面要求通过 canvas_prompt 回写的 prompt 内容本身）】",
            system,
            "",
            "【用户指令】",
            request || "（用户没有填写额外指令，请按系统提示词和图片完成）",
            "",
            "【交付方式】请仍然调用 canvas_prompt 工具回写：把按系统提示词得到的最终结果原样放进 prompt 参数（默认是一个只含 rewritten_prompt、wh_ratio、ratio_follow 的 JSON 字符串）；这是本次任务的交付方式，不要在聊天里只输出结果，也不要省略工具调用。",
        ].join("\n");
    }

    /** 解析 DSH 回写的 JSON 结果；解析不出 rewritten_prompt 时返回 null，调用方按普通文本处理。 */
    function parseStructuredImageReply(text) {
        let raw = String(text || "").trim();
        if (!raw) return null;
        const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(raw);
        if (fence) raw = fence[1].trim();
        const tryParse = (candidate) => {
            try {
                const value = JSON.parse(candidate);
                return value && typeof value === "object" && !Array.isArray(value) ? value : null;
            } catch {
                return null;
            }
        };
        let data = tryParse(raw);
        if (!data) {
            const start = raw.indexOf("{");
            const end = raw.lastIndexOf("}");
            if (start >= 0 && end > start) data = tryParse(raw.slice(start, end + 1));
        }
        if (!data || typeof data.rewritten_prompt !== "string" || !data.rewritten_prompt.trim()) return null;
        return {
            prompt: data.rewritten_prompt.trim(),
            whRatio: String(data.wh_ratio ?? "").trim(),
            ratioFollow: String(data.ratio_follow ?? "").trim(),
        };
    }

    /** 与画布 Qwen Image 2.1 编辑设置里的 qwenCanvasSize 一致。 */
    function qwenCanvasSize(resolution, ratio) {
        const value = Number(resolution);
        const area = value > 0 ? value : 1024;
        const [width, height] = String(ratio).split(":").map(Number);
        if (!width || !height) return "";
        const snap = (number) => Math.max(256, Math.round(number / 32) * 32);
        return `${snap(Math.sqrt(area * area * (width / height)))}x${snap(Math.sqrt(area * area * (height / width)))}`;
    }

    function normalizeRatioValue(value) {
        const raw = String(value || "").trim().replace(/：/g, ":").replace(/[xX×]/g, ":");
        const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(raw);
        if (!match) return "";
        const width = Number(match[1]);
        const height = Number(match[2]);
        if (!(width > 0 && height > 0)) return "";
        return `${match[1]}:${match[2]}`;
    }

    function ratioFromDimensions(width, height) {
        let w = Math.round(Number(width));
        let h = Math.round(Number(height));
        if (!(w > 0 && h > 0)) return "";
        const gcd = (a, b) => (b ? gcd(b, a % b) : a);
        const divisor = gcd(w, h);
        w /= divisor;
        h /= divisor;
        return `${w}:${h}`;
    }

    /**
     * 把 wh_ratio / ratio_follow 落到目标图片节点的 Qwen 编辑参数：
     *   wh_ratio -> params.editCanvasRatio + editCanvasSize
     *   ratio_follow <image1> -> 跟随首图（auto）
     *   ratio_follow <imageN> -> 用本次发送的第 N 张图的宽高比设置输出尺寸
     */
    function structuredImageResultParams(target, result, pending) {
        if (!target || generationModeOf(target) !== "image") return null;
        const current = target.metadata?.params && typeof target.metadata.params === "object" ? { ...target.metadata.params } : {};
        const resolution = Number(current.resolution) > 0 ? Number(current.resolution) : 1024;
        const ratio = normalizeRatioValue(result.whRatio);
        if (ratio) {
            return { ...current, editCanvasRatio: ratio, editCanvasSize: qwenCanvasSize(resolution, ratio) };
        }
        const followMatch = /^(?:<\s*)?image\s*(\d+)(?:\s*>)?$/i.exec(String(result.ratioFollow || "").trim());
        if (!followMatch) return null;
        const index = Number(followMatch[1]);
        if (!(index > 0)) return null;
        if (index === 1) return { ...current, editCanvasRatio: "auto", editCanvasSize: "" };
        const size = Array.isArray(pending?.imageSizes) ? pending.imageSizes[index - 1] : null;
        const imageRatio = size ? ratioFromDimensions(size.width, size.height) : "";
        if (!imageRatio) return null;
        return { ...current, editCanvasRatio: imageRatio, editCanvasSize: qwenCanvasSize(resolution, imageRatio) };
    }

    async function postCanvasImageRequest(base, payload) {
        const response = await fetch(`${base}/image-request`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
        });
        const contentType = String(response.headers.get("content-type") || "");
        let data = null;
        if (contentType.includes("application/json")) {
            try {
                data = await response.json();
            } catch {
                data = null;
            }
        }
        if (!data) {
            if (response.ok && contentType.includes("text/html")) throw new Error("DSH 插件还没有图片接口，请把 DSH 侧 canvas-prompt 插件更新到 v3");
            throw new Error(`DSH 返回 HTTP ${response.status}`);
        }
        if (!response.ok || data.ok === false) throw new Error(data.error || `DSH 返回 HTTP ${response.status}`);
        return data;
    }

    async function checkBridgeContract(base) {
        let response;
        try {
            response = await fetch(`${base}/health`, { cache: "no-store" });
        } catch {
            throw new Error(`连不上 DSH 邮筒：${base}`);
        }
        if (!response.ok) throw new Error(`DSH 邮筒不可达（HTTP ${response.status}）`);
        let data = null;
        try {
            data = await response.json();
        } catch {
            data = null;
        }
        if (!data || Number(data.contract) !== CONTRACT) {
            throw new Error(`DSH 邮筒协议不匹配：需要 v${CONTRACT}，收到 ${data ? data.contract : "未知"}。请把 DSH 侧 canvas-prompt 插件更新到 v${VERSION}`);
        }
        return data;
    }

    function imageSizeOf(url, fallback = { width: 320, height: 320 }) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            try {
                const img = new Image();
                img.onload = () => {
                    const w = img.naturalWidth || 0;
                    const h = img.naturalHeight || 0;
                    if (!w || !h) return finish(fallback);
                    const scale = Math.min(1, 320 / Math.max(w, h));
                    finish({ width: Math.max(80, Math.round(w * scale)), height: Math.max(80, Math.round(h * scale)) });
                };
                img.onerror = () => finish(fallback);
                img.src = url;
                setTimeout(() => finish(fallback), 8000);
            } catch {
                finish(fallback);
            }
        });
    }

    /**
     * 新卡的落点：贴着目标卡，找一块不压到任何已有卡的空位。
     * 以前用「已有 bridge- 节点数 × 卡高」算 y，参考图卡也计进去，越生成越往下跑（能到几千像素外），
     * 清掉克隆卡又回到原位，于是既「太远」又「总在同一处」。改成按真实几何找空位，
     * 优先放在目标卡右侧同一行，其次左侧，最后才向下排。
     */
    function placeNearTarget(nodes, target, width, height, options = {}) {
        const gap = Number.isFinite(Number(options.gap)) ? Number(options.gap) : 32;
        const prefer = options.prefer === "left" ? "left" : "right";
        const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
        const tx = num(target && target.position && target.position.x, 0);
        const ty = num(target && target.position && target.position.y, 0);
        const tw = num(target && target.width, 320);
        const th = num(target && target.height, 320);
        const w = num(width, tw) || 320;
        const h = num(height, th) || 320;
        // 目标卡本身也算占位，否则会正好压在自己身上。
        const occupied = [];
        for (const node of nodes || []) {
            if (!node) continue;
            occupied.push({
                x: num(node.position && node.position.x, 0),
                y: num(node.position && node.position.y, 0),
                w: num(node.width, 320),
                h: num(node.height, 320),
            });
        }
        for (const rect of options.extra || []) {
            occupied.push({ x: num(rect.x, 0), y: num(rect.y, 0), w: num(rect.width, 320), h: num(rect.height, 320) });
        }
        const free = (x, y) => !occupied.some((rect) => x < rect.x + rect.w + gap
            && x + w + gap > rect.x
            && y < rect.y + rect.h + gap
            && y + h + gap > rect.y);
        // 先在同一行往两侧排（顺序与投递顺序一致），这一行占满才整体下移一行。
        // 每侧最多 perRow 张；不限的话右侧永远找得到空位，卡片会排成一条越来越长的横排。
        const perRow = Number.isFinite(Number(options.perRow)) && Number(options.perRow) > 0
            ? Math.floor(Number(options.perRow))
            : 2;
        const firstSide = prefer === "left" ? -1 : 1;
        for (let row = 0; row < 24; row += 1) {
            const y = ty + row * (h + gap);
            for (const side of [firstSide, -firstSide]) {
                for (let k = 0; k < perRow; k += 1) {
                    const x = side > 0
                        ? tx + tw + gap + k * (w + gap)
                        : tx - w - gap - k * (w + gap);
                    if (free(x, y)) return { x, y };
                }
            }
        }
        return { x: tx + tw + gap, y: ty + th + gap };
    }

    /** 按 id / 标题解一条消息里显式指定的目标（可选，用于临时改投）。 */
    function pickByHint(nodes, hint) {        const raw = String(hint || "").trim();
        if (!raw) return null;
        const lower = raw.toLowerCase();
        return (
            nodes.find((node) => node.id === raw) ||
            nodes.find((node) => titleOf(node).toLowerCase() === lower) ||
            nodes.find((node) => titleOf(node).toLowerCase().includes(lower)) ||
            null
        );
    }

    function patchFor(node, text) {
        // 生成卡的提示词按 composerContent ?? prompt 取值，空串不会回退到 prompt。
        // 两个字段一起写，卡面才显示得出词，生成时也才取得到。
        return node && node.type === "text" ? { content: text, prompt: text } : { prompt: text, composerContent: text };
    }

    /* ---------- 视觉零件 ---------- */

    function Badge({ children, color, bg, title }) {
        return h(
            "span",
            {
                title,
                style: {
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    height: 18,
                    padding: "0 7px",
                    borderRadius: 999,
                    fontSize: 10,
                    fontWeight: 600,
                    lineHeight: "18px",
                    color,
                    background: bg,
                    whiteSpace: "nowrap",
                    flex: "0 0 auto",
                },
            },
            children,
        );
    }

    function Dot({ ok }) {
        const color = ok ? OK : BAD;
        return h("span", {
            style: {
                width: 8,
                height: 8,
                borderRadius: 999,
                flex: "0 0 auto",
                background: color,
                boxShadow: `0 0 0 3px ${ok ? "rgba(22,163,74,.18)" : "rgba(220,38,38,.16)"}`,
            },
        });
    }

    function Section({ palette, label, hint, children }) {
        return h(
            "div",
            {
                style: {
                    background: tint(palette, "block"),
                    border: `1px solid ${palette.node.stroke}`,
                    borderRadius: 8,
                    padding: "8px 9px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    boxSizing: "border-box",
                    width: "100%",
                },
            },
            h(
                "div",
                { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 6, minWidth: 0 } },
                h("span", { style: { fontSize: 10, fontWeight: 700, letterSpacing: ".08em", color: palette.node.faint } }, label),
                hint ? h("span", { style: { fontSize: 10, color: palette.node.faint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, hint) : null,
            ),
            children,
        );
    }

    /* ---------- 卡片表面 ---------- */

    // 轮询挂在模块作用域，而不是节点组件里：卡片滚出视野被卸载时也要继续取件。
    // 每个桥节点一条记录，卸载只清 UI 回调，tick 留着跑；节点真被删了才移除。
    const drivers = new Map();
    let driverLoop = null;
    // 超时/取消的 requestId 记在这里：如果 DSH 之后才回写，桥卡只确认队列项，不再写进节点。
    const expiredRequestIds = new Set();

    function pruneExpiredImageRequests(pending, now = Date.now()) {
        const removed = [];
        for (const [requestId, request] of Object.entries(pending || {})) {
            const at = Number(request && request.at);
            if (!(at > 0) || now - at > IMAGE_REQUEST_TTL_MS) {
                removed.push(requestId);
                delete pending[requestId];
                expiredRequestIds.add(requestId);
            }
        }
        return removed;
    }

    function ensureDriverLoop() {
        if (driverLoop) return;
        driverLoop = setInterval(() => {
            for (const [id, entry] of drivers) {
                const ctx = entry.ctxRef && entry.ctxRef.current;
                if (!ctx || !ctx.getNode || !ctx.getNode(id)) {
                    drivers.delete(id);
                    continue;
                }
                void entry.tick();
            }
        }, POLL_MS);
    }

    function Content({ ctx }) {
        const palette = paletteOf(ctx.theme);
        const [connected, setConnected] = useState(false);
        const [pending, setPending] = useState(0);
        const [queue, setQueue] = useState([]);
        const [mismatch, setMismatch] = useState(false);
        const [legacy, setLegacy] = useState(false);
        const [last, setLast] = useState("");

        const ctxRef = useRef(ctx);
        ctxRef.current = ctx;
        const uiRef = useRef(null);
        uiRef.current = {
            connected: setConnected,
            pending: setPending,
            queue: setQueue,
            mismatch: setMismatch,
            legacy: setLegacy,
            last: setLast,
        };
        const ui = (key, value) => {
            const setter = uiRef.current && uiRef.current[key];
            if (setter) setter(value);
        };

        const meta = ctx.node?.metadata || {};
        const bridgeBase = baseOf(ctx.node);
        const target = linkedTarget(ctx);
        const autoRun = meta.bridgeAutoRun !== false;
        const imagePending = Object.keys(meta.bridgeImageRequests || {}).length;

        useEffect(() => {
            let busy = false;

            const tick = async () => {
                if (busy) return;
                busy = true;
                try {
                    const current = ctxRef.current;
                    const base = baseOf(current.node);
                    const response = await fetch(`${base}/queue`, { cache: "no-store" });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const data = await response.json();
                    const remoteContract = data ? data.contract : undefined;
                    if (remoteContract === undefined || remoteContract === null) {
                        // 旧版邮筒还没有 contract 字段：照常工作，只提示升级
                        ui("legacy", true);
                        ui("mismatch", false);
                    } else if (Number(remoteContract) !== CONTRACT) {
                        ui("connected", false);
                        ui("mismatch", true);
                        return;
                    } else {
                        ui("legacy", false);
                        ui("mismatch", false);
                    }
                    const items = Array.isArray(data && data.items) ? data.items : [];
                    ui("connected", true);
                    ui("pending", items.length);
                    ui("queue", items.slice(0, 8));

                    const selfMeta = current.node?.metadata || {};
                    // 先清理超时的看图请求，即使 DSH 队列为空也要执行。
                    const pendingImageRequests = { ...(selfMeta.bridgeImageRequests || {}) };
                    let pendingImagesChanged = false;
                    const expired = pruneExpiredImageRequests(pendingImageRequests);
                    if (expired.length) {
                        pendingImagesChanged = true;
                        current.applyOps([{ type: "update_node", id: current.node.id, metadata: { bridgeImageRequests: pendingImageRequests } }]);
                        ui("last", `已清除 ${expired.length} 个超时等待`);
                    }
                    if (!items.length) return;

                    const all = (current.getNodes?.() || []).filter(supportsWrite);
                    const linked = linkedTarget(current);
                    const shouldRun = selfMeta.bridgeAutoRun !== false;
                    // 队列模式：第一条写进连线指向的那张卡，第二条起各自新建一张卡并各自触发生成。
                    // 这样连好的生成卡不会白等着不用，也不会被后续几条轮流覆盖。
                    // metadata.bridgeQueue 设为 "stack" 可退回旧行为（全部写同一张卡，后一条覆盖前一条）。
                    const clonePerItem = selfMeta.bridgeQueue !== "stack";
                    let alreadySeeded = selfMeta.bridgeFirstDone === true;
                    const done = [];
                    const summary = [];
                    let handled = 0;
                    let spawned = 0;
                    // 只用于给克隆卡编号；落点交给 placeNearTarget 按真实几何算。
                    let slot = (current.getNodes?.() || []).filter((node) => String(node.id).startsWith("bridge-")).length;
                    // 本轮已经排出去的卡（参考图/克隆卡），避免同一轮里新卡互相压住。
                    const placedRects = [];
                    const graphNodes = current.getNodes?.() || [];

                    for (const item of items) {
                        const requestId = typeof item.requestId === "string" ? item.requestId.trim() : "";
                        if (requestId && expiredRequestIds.has(requestId)) {
                            // 请求已超时或在面板里被取消，DSH 晚到的回写只确认队列项，不再写节点。
                            expiredRequestIds.delete(requestId);
                            await fetch(`${base}/ack`, {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({ ids: [item.id] }),
                            }).catch(() => undefined);
                            done.push(item.id);
                            summary.push(`#${item.id} 已忽略（等待已取消或超时）`);
                            continue;
                        }
                        // 带 requestId 的回复只由发起这次看图请求的桥卡处理；其他卡不能 ack，留给发起卡。
                        if (requestId && !Object.prototype.hasOwnProperty.call(pendingImageRequests, requestId)) continue;
                        const pendingRequest = requestId ? pendingImageRequests[requestId] : null;
                        const pendingTarget = pendingRequest?.targetId ? all.find((node) => node.id === pendingRequest.targetId) : null;
                        // 目标：看图请求记录的目标 > 消息显式指定 > 画布连线
                        const match = pendingTarget || (item.target ? pickByHint(all, item.target) : null) || linked || linkedTarget(current);
                        const text = String(item.text || "").trim();
                        if (!match || !text) {
                            if (requestId && pendingImageRequests[requestId]) {
                                delete pendingImageRequests[requestId];
                                pendingImagesChanged = true;
                            }
                            await fetch(`${base}/ack`, {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({ ids: [item.id] }),
                            }).catch(() => undefined);
                            done.push(item.id);
                            ui("last", `跳过 #${item.id}：这张卡还没有连到目标节点`);
                            continue;
                        }

                        const structured = requestId ? parseStructuredImageReply(text) : null;
                        const promptText = structured ? structured.prompt : text;
                        const mode = shouldRun ? generationModeOf(match) : "";
                        // 看图请求的回复直接写回原目标节点，不按队列模式克隆新卡。
                        // 连线卡只吃第一条（bridgeFirstDone 标记）；之后每一条各建一张新卡，
                        // 分几次投递也一样，判定只看连线卡用没用过。
                        const reuse = Boolean(requestId) || !clonePerItem || !alreadySeeded;
                        let ops;

                        // v2：参考图落到图片卡上，再连到目标卡。图片卡 content 直接放 URL，
                        // 画布遇到 http 地址会外链渲染，不进 IndexedDB。
                        // v2.6.1：上游已有图片节点时改那张的 content，不再另建。
                        // v2.7.0：支持一次带多张（item.images 数组），按数组顺序依次占用上游图片节点；
                        // 不够就补建并连在末尾，多出来的上游图会断开，保证 image_1..N 与投递顺序一致。
                        const incoming = Array.isArray(item.images) && item.images.length
                            ? item.images.filter((one) => one && one.url)
                            : item.image && item.image.url
                              ? [item.image]
                              : [];
                        if (incoming.length) {
                            const existing = selfMeta.bridgeReuseImage === false ? [] : upstreamImages(current, match.id);
                            if (existing.length > incoming.length) {
                                const connections = current.getConnections?.() || [];
                                const hostIds = new Set(existing.slice(incoming.length).map((one) => one.id));
                                const stale = connections.filter((conn) => conn.toNodeId === match.id && hostIds.has(conn.fromNodeId));
                                if (stale.length) current.applyOps([{ type: "delete_connections", ids: stale.map((conn) => conn.id) }]);
                            }
                            for (let i = 0; i < incoming.length; i += 1) {
                                const source = incoming[i];
                                const host = existing[i];
                                if (host) {
                                    current.applyOps([
                                        { type: "update_node", id: host.id, metadata: { content: source.url, status: "success", prompt: "" } },
                                    ]);
                                    continue;
                                }
                                const size = await imageSizeOf(source.url);
                                const imageId = `bridge-img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                                // 参考图放目标卡左侧，多张时依次往左排，不再叠在同一格。
                                const imagePos = placeNearTarget(graphNodes, match, size.width, size.height, { prefer: "left", extra: placedRects });
                                placedRects.push({ x: imagePos.x, y: imagePos.y, width: size.width, height: size.height });
                                current.applyOps([
                                    {
                                        type: "add_node",
                                        id: imageId,
                                        nodeType: "image",
                                        title: `参考图 ${String(source.name || "").slice(0, 32)}`.trim(),
                                        position: imagePos,
                                        width: size.width,
                                        height: size.height,
                                        metadata: { content: source.url, status: "success", prompt: "" },
                                    },
                                ]);
                                // 先 add 再 connect 分两次提交：同一批里新建的节点还没进图，连线会丢。
                                current.applyOps([{ type: "connect_nodes", fromNodeId: imageId, toNodeId: match.id }]);
                            }
                        }

                        if (reuse) {
                            const metadataPatch = { ...patchFor(match, promptText) };
                            if (structured) {
                                const params = structuredImageResultParams(match, structured, pendingRequest);
                                if (params) metadataPatch.params = params;
                            }
                            ops = [{ type: "update_node", id: match.id, metadata: metadataPatch }];
                            if (mode) ops.push({ type: "run_generation", nodeId: match.id, mode });
                        } else {
                            spawned += 1;
                            slot += 1;
                            const id = `bridge-${match.type}-${Date.now()}-${spawned}`;
                            // 落点：贴着目标卡找空位（优先右侧同一行），不再按“已有节点数 × 卡高”往下漂。
                            const clonePos = placeNearTarget(graphNodes, match, match.width, match.height, { extra: placedRects });
                            placedRects.push({ x: clonePos.x, y: clonePos.y, width: match.width, height: match.height });
                            // 只继承配置，剥掉上一轮的结果与任务状态
                            const pristine = { ...(match.metadata || {}) };
                            RESULT_KEYS.forEach((key) => delete pristine[key]);
                            // 图片卡的 content 是上一张图的数据（常为 base64）。复制九份，画布上就是
                            // 九张一模一样的输入图，体积也翻九倍——生成卡不需要它。
                            if (match.type !== "text") delete pristine.content;
                            // 目标卡本来就靠连线取参考图时，去掉自带的 references，
                            // 改成让九张新卡共连同一张输入图。
                            const sources = upstreamImages(current, match.id);
                            if (sources.length) delete pristine.references;
                            ops = [
                                {
                                    type: "add_node",
                                    id,
                                    nodeType: match.type,
                                    title: `${titleOf(match)} #${slot + 1}`,
                                    position: clonePos,
                                    width: match.width,
                                    height: match.height,
                                    metadata: { ...pristine, ...patchFor(match, promptText) },
                                },
                            ];
                            for (const source of sources) ops.push({ type: "connect_nodes", fromNodeId: source.id, toNodeId: id });
                            if (mode) ops.push({ type: "run_generation", nodeId: id, mode });
                        }

                        current.applyOps(ops);
                        if (reuse && clonePerItem) {
                            alreadySeeded = true;
                            current.applyOps([{ type: "update_node", id: current.node.id, metadata: { bridgeFirstDone: true } }]);
                        }
                        handled += 1;
                        done.push(item.id);
                        await fetch(`${base}/ack`, {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ ids: [item.id] }),
                        }).catch(() => undefined);
                        if (requestId && pendingImageRequests[requestId]) {
                            delete pendingImageRequests[requestId];
                            pendingImagesChanged = true;
                        }
                        summary.push(`#${item.id} ${reuse ? "写原卡" : "新建卡"}${mode ? " · 已排队生成" : ""}`);
                    }

                    if (pendingImagesChanged) {
                        current.applyOps([{ type: "update_node", id: current.node.id, metadata: { bridgeImageRequests: pendingImageRequests } }]);
                    }

                    if (summary.length) {
                        ui("last", summary.length > 1 ? `共 ${summary.length} 条：${summary.join("；")}` : summary[0]);
                    }

                    if (done.length) ui("pending", (n) => Math.max(0, items.length - done.length));
                } catch {
                    ui("connected", false);
                } finally {
                    busy = false;
                }
            };

            drivers.set(ctx.node.id, { tick, ctxRef });
            ensureDriverLoop();
            void tick();
            return () => {
                // 组件卸载只断开 UI 回调；tick 继续在模块级循环里取件，
                // 节点被删时由 ensureDriverLoop 里的 getNode 检查清掉。
                uiRef.current = null;
            };
        }, []);

        const line = { display: "flex", alignItems: "center", gap: 6, minWidth: 0, width: "100%" };

        return h(
            "div",
            {
                style: {
                    height: "100%",
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "10px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                    color: palette.node.text,
                    fontSize: 12,
                    lineHeight: 1.45,
                    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                    overflow: "hidden",
                },
            },

            // ① 状态行
            h(
                "div",
                { style: { ...line, justifyContent: "space-between" } },
                h(
                    "div",
                    { style: { ...line, flex: "1 1 auto" } },
                    h(Dot, { ok: connected }),
                    h(
                        "span",
                        { style: { fontWeight: 700, fontSize: 12, color: mismatch ? BAD : legacy ? WARN : connected ? OK : BAD, whiteSpace: "nowrap" } },
                        mismatch ? "协议不匹配" : legacy ? "旧版邮筒" : connected ? "已连接" : "未连接",
                    ),
                    h(
                        "span",
                        { style: { color: palette.node.faint, fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                        bridgeBase.replace(/^https?:\/\//, ""),
                    ),
                ),
                pending > 0 ? h(Badge, { color: WARN, bg: tint(palette, "warnSoft") }, `${pending} 待取`) : null,
                imagePending > 0 ? h(Badge, { color: ACCENT, bg: tint(palette, "accSoft") }, `看图 ${imagePending}`) : null,
            ),

            // ② 目标（连线）
            h(
                "div",
                {
                    style: {
                        ...line,
                        gap: 8,
                        background: tint(palette, target ? "accSoft" : "warnSoft"),
                        border: `1px solid ${target ? palette.node.stroke : "rgba(217,119,6,.45)"}`,
                        borderRadius: 8,
                        padding: "7px 9px",
                        boxSizing: "border-box",
                    },
                },
                h("span", { style: { fontSize: 10, fontWeight: 700, letterSpacing: ".08em", color: palette.node.faint, flex: "0 0 auto" } }, "写入"),
                h(
                    "span",
                    {
                        style: {
                            flex: "1 1 auto",
                            minWidth: 0,
                            fontWeight: 600,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            color: target ? palette.node.text : WARN,
                        },
                    },
                    target ? `${typeLabel(target.type)} · ${titleOf(target)}` : "未连线 · 拖一条线到目标节点",
                ),
            ),

            // ③ 行为徽标
            h(
                "div",
                { style: { ...line, gap: 6, flexWrap: "nowrap" } },
                h(
                    Badge,
                    { color: autoRun ? OK : palette.node.muted, bg: autoRun ? tint(palette, "okSoft") : tint(palette, "block") },
                    autoRun ? "写入即生成" : "仅写入",
                ),
                target && generationModeOf(target) ? h(Badge, { color: ACCENT, bg: tint(palette, "accSoft") }, generationModeOf(target)) : null,
                h("span", { style: { marginLeft: "auto", fontSize: 9, letterSpacing: ".06em", color: palette.node.faint, whiteSpace: "nowrap" } }, `v${VERSION}`),
            ),

            // ④ 队列
            queue.length
                ? h(
                      "div",
                      { style: { display: "flex", flexDirection: "column", gap: 3, minHeight: 0 } },
                      h("div", { style: { fontSize: 10, fontWeight: 700, letterSpacing: ".08em", color: palette.node.faint } }, `队列 ${pending}`),
                      ...queue.slice(0, 3).map((item) =>
                          h(
                              "div",
                              {
                                  key: item.id,
                                  title: item.text,
                                  style: {
                                      fontSize: 11,
                                      color: palette.node.muted,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                  },
                              },
                              `#${item.id} ${item.text}`,
                          ),
                      ),
                      queue.length > 3 ? h("div", { style: { fontSize: 10, color: palette.node.faint } }, `还有 ${queue.length - 3} 条…`) : null,
                  )
                : null,

            // ⑤ 最近活动
            last
                ? h(
                      "div",
                      {
                          style: {
                              fontSize: 11,
                              color: palette.node.muted,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                          },
                      },
                      last,
                  )
                : null,
        );
    }

    /* ---------- 面板 ---------- */

    function Panel({ ctx }) {
        const palette = paletteOf(ctx.theme);
        const [status, setStatus] = useState("");
        const [draftBase, setDraftBase] = useState("");
        const [queue, setQueue] = useState([]);
        const [confirming, setConfirming] = useState(false);
        const [requirement, setRequirement] = useState(() => String((ctx.node?.metadata || {}).bridgeRequirement || ""));
        const [language, setLanguage] = useState(() => {
            const value = (ctx.node?.metadata || {}).bridgeLanguage;
            return value === "zh" || value === "en" || value === "ja" ? value : "";
        });
        const [systemPrompt, setSystemPrompt] = useState(() => systemPromptOf(ctx.node?.metadata));
        const [sendingImage, setSendingImage] = useState(false);
        const sendingImageRef = useRef(false);

        const meta = ctx.node?.metadata || {};
        const autoRun = meta.bridgeAutoRun !== false;
        const target = linkedTarget(ctx);
        const bridgeBase = baseOf(ctx.node);
        const sourceImages = promptSourceImages(ctx, target);
        const imagePending = Object.keys(meta.bridgeImageRequests || {}).length;
        const clones = (ctx.getNodes() || [])
            .filter((node) => String(node.id).startsWith("bridge-"))
            .map((node) => node.id);

        useEffect(() => {
            let stopped = false;
            const load = async () => {
                try {
                    const response = await fetch(`${bridgeBase}/queue`, { cache: "no-store" });
                    if (!response.ok) return;
                    const data = await response.json();
                    if (!stopped) setQueue(Array.isArray(data && data.items) ? data.items : []);
                } catch {
                    if (!stopped) setQueue([]);
                }
            };
            load();
            const timer = setInterval(load, 2000);
            return () => {
                stopped = true;
                clearInterval(timer);
            };
        }, [bridgeBase]);

        useEffect(() => {
            setDraftBase(String((ctx.node?.metadata || {}).bridgeBase || ""));
        }, [ctx.node?.id, ctx.node?.metadata?.bridgeBase]);

        useEffect(() => {
            setRequirement(String((ctx.node?.metadata || {}).bridgeRequirement || ""));
            const value = (ctx.node?.metadata || {}).bridgeLanguage;
            setLanguage(value === "zh" || value === "en" || value === "ja" ? value : "");
            setSystemPrompt(systemPromptOf(ctx.node?.metadata));
        }, [ctx.node?.id]);

        const persistRequirement = () => {
            const value = requirement.trim();
            if (value === String((ctx.node?.metadata || {}).bridgeRequirement || "")) return;
            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeRequirement: value } }]);
        };

        const changeLanguage = (value) => {
            setLanguage(value);
            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeLanguage: value } }]);
        };

        const persistSystemPrompt = () => {
            const current = (ctx.node?.metadata || {}).bridgeSystemPrompt;
            const baseline = typeof current === "string" ? current : DEFAULT_SYSTEM_PROMPT;
            if (systemPrompt === baseline) return;
            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeSystemPrompt: systemPrompt } }]);
        };

        const resetSystemPrompt = () => {
            setSystemPrompt(DEFAULT_SYSTEM_PROMPT);
            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeSystemPrompt: DEFAULT_SYSTEM_PROMPT } }]);
        };

        const cancelImageRequests = () => {
            const current = (ctx.getNode?.(ctx.node.id) || ctx.node)?.metadata || {};
            const requests = current.bridgeImageRequests || {};
            for (const requestId of Object.keys(requests)) expiredRequestIds.add(requestId);
            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeImageRequests: {} } }]);
            setStatus("已取消等待，可以重新发送");
        };

        const sendImageRequest = async () => {
            if (sendingImageRef.current) return;
            if (!target) {
                setStatus("先把这张卡连到目标节点");
                return;
            }
            const images = promptSourceImages(ctx, target);
            if (!images.length) {
                setStatus("目标节点或这张卡上游还没有图片");
                return;
            }
            sendingImageRef.current = true;
            setSendingImage(true);
            setStatus("正在准备图片…");
            try {
                await checkBridgeContract(bridgeBase);
                const previews = await prepareImagePreviews(images);
                const requestId = `canvas-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                const currentMeta = (ctx.getNode?.(ctx.node.id) || ctx.node)?.metadata || {};
                const pending = { ...(currentMeta.bridgeImageRequests || {}) };
                pending[requestId] = {
                    targetId: target.id,
                    at: Date.now(),
                    requirement: requirement.trim(),
                    language,
                    images: previews.length,
                    imageSizes: previews.map((preview) => ({ width: preview.width, height: preview.height })),
                };
                ctx.applyOps([
                    {
                        type: "update_node",
                        id: ctx.node.id,
                        metadata: {
                            bridgeRequirement: requirement.trim(),
                            bridgeLanguage: language,
                            bridgeSystemPrompt: systemPrompt,
                            bridgeImageRequests: pending,
                        },
                    },
                ]);
                try {
                    await postCanvasImageRequest(bridgeBase, {
                        requestId,
                        requirement: composeRequirementForDsh(systemPrompt, requirement),
                        language,
                        target: target.id,
                        images: previews.map(({ mediaType, data, name }) => ({ mediaType, data, name })),
                    });
                    setStatus(`已发送 ${previews.length} 张图给 DSH`);
                } catch (error) {
                    const latest = (ctx.getNode?.(ctx.node.id) || ctx.node)?.metadata || {};
                    const remaining = { ...(latest.bridgeImageRequests || {}) };
                    delete remaining[requestId];
                    ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeImageRequests: remaining } }]);
                    throw error;
                }
            } catch (error) {
                setStatus(`发送失败：${String(error?.message || error)}`);
            } finally {
                sendingImageRef.current = false;
                setSendingImage(false);
            }
        };

        const row = { display: "flex", alignItems: "center", gap: 8, width: "100%", minWidth: 0 };
        const inputStyle = {
            flex: "1 1 auto",
            minWidth: 0,
            height: 30,
            padding: "0 9px",
            borderRadius: 7,
            border: `1px solid ${palette.node.stroke}`,
            background: palette.node.panel,
            color: palette.node.text,
            fontSize: 12,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            outline: "none",
            boxSizing: "border-box",
        };

        return h(
            "div",
            {
                style: {
                    display: "flex",
                    flexDirection: "column",
                    gap: 9,
                    padding: "10px 12px 12px",
                    width: "100%",
                    boxSizing: "border-box",
                    color: palette.node.text,
                    fontSize: 12,
                    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                },
            },

            // 目标（只读，来自连线）
            h(
                Section,
                { palette, label: "写入目标", hint: target ? typeLabel(target.type) : "未连线" },
                h(
                    "div",
                    {
                        style: {
                            ...row,
                            background: palette.node.panel,
                            border: `1px solid ${target ? palette.node.stroke : "rgba(217,119,6,.45)"}`,
                            borderRadius: 7,
                            padding: "6px 8px",
                            boxSizing: "border-box",
                        },
                    },
                    h(
                        "span",
                        {
                            style: {
                                flex: "1 1 auto",
                                minWidth: 0,
                                fontWeight: 600,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                color: target ? palette.node.text : WARN,
                            },
                        },
                        target ? `${typeLabel(target.type)} · ${titleOf(target)}` : "把这张卡连到目标节点",
                    ),
                    target && generationModeOf(target) ? h(Badge, { color: ACCENT, bg: tint(palette, "accSoft") }, generationModeOf(target)) : null,
                ),
                h(
                    "div",
                    { style: { fontSize: 10, color: palette.node.faint, lineHeight: 1.4 } },
                    target
                        ? "目标由画布连线决定；把线改接到别的节点，写入目标随之改变"
                        : "在画布上从这张卡拖一条线到目标节点，即可自动识别",
                ),
            ),

            // 邮筒地址
            h(
                Section,
                { palette, label: "邮筒地址", hint: "DSH 那台机器" },
                h(
                    "div",
                    { style: row },
                    h("input", {
                        value: draftBase,
                        placeholder: DEFAULT_BASE,
                        spellCheck: false,
                        onChange: (event) => setDraftBase(event.target.value),
                        style: inputStyle,
                    }),
                    h(
                        Button,
                        {
                            size: "small",
                            type: "primary",
                            onClick: () => {
                                const value = String(draftBase || "").trim().replace(/\/+$/, "");
                                ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeBase: value } }]);
                                setStatus(value ? `地址已保存：${value}` : "已恢复默认地址");
                            },
                        },
                        "保存",
                    ),
                ),
            ),

            // 行为
            h(
                Section,
                { palette, label: "写入后", hint: target ? generationModeOf(target) || "不支持生成" : "先连线" },
                h(
                    "label",
                    { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12 } },
                    h("input", {
                        type: "checkbox",
                        checked: autoRun,
                        onChange: () => {
                            ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeAutoRun: !autoRun } }]);
                            setStatus(!autoRun ? "写入后自动生成" : "写入后只写提示词");
                        },
                        style: { width: 15, height: 15, accentColor: ACCENT, cursor: "pointer", margin: 0 },
                    }),
                    h("span", { style: { fontWeight: 500 } }, "自动生成"),
                    h("span", { style: { color: palette.node.faint, fontSize: 10 } }, autoRun ? "写入完成立即开跑" : "只改提示词，你自己点生成"),
                ),
            ),

            // 让 DSH 看图写提示词
            h(
                Section,
                {
                    palette,
                    label: "让 DSH 写提示词",
                    hint: sourceImages.length
                        ? `${Math.min(sourceImages.length, MAX_IMAGE_PREVIEWS)} 张参考图`
                        : "没有参考图",
                },
                h("textarea", {
                    value: requirement,
                    rows: 3,
                    "data-bridge-image-requirement": "true",
                    placeholder: "这次的要求 / 风格，例如：日系电影感、暖色逆光，保留服装和发型…",
                    onChange: (event) => setRequirement(event.target.value),
                    onBlur: persistRequirement,
                    style: {
                        ...inputStyle,
                        height: "auto",
                        minHeight: 62,
                        padding: "6px 9px",
                        fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                        lineHeight: 1.45,
                        resize: "vertical",
                    },
                }),
                h(
                    "div",
                    { style: row },
                    h(
                        "select",
                        {
                            value: language,
                            "data-bridge-image-language": "true",
                            onChange: (event) => changeLanguage(event.target.value),
                            style: { ...inputStyle, flex: "0 0 110px", height: 30, fontFamily: "inherit" },
                        },
                        h("option", { value: "" }, "跟随要求"),
                        h("option", { value: "zh" }, "中文"),
                        h("option", { value: "en" }, "English"),
                        h("option", { value: "ja" }, "日本語"),
                    ),
                    h(
                        "button",
                        {
                            type: "button",
                            "data-bridge-image-send": "true",
                            disabled: sendingImage || !target || !sourceImages.length,
                            onClick: () => void sendImageRequest(),
                            style: {
                                flex: "1 1 auto",
                                height: 30,
                                padding: "0 12px",
                                borderRadius: 7,
                                border: `1px solid ${ACCENT}`,
                                background: ACCENT,
                                color: "#fff",
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: sendingImage || !target || !sourceImages.length ? "not-allowed" : "pointer",
                                opacity: sendingImage || !target || !sourceImages.length ? 0.5 : 1,
                                whiteSpace: "nowrap",
                            },
                        },
                        sendingImage ? "正在准备图片…" : "让 DSH 写提示词",
                    ),
                ),
                h(
                    "div",
                    { style: { fontSize: 10, color: palette.node.faint, lineHeight: 1.45 } },
                    !target
                        ? "先把这张卡连到目标节点，DSH 才能把提示词写回去。"
                        : sourceImages.length
                          ? "图片优先取目标节点上游；目标没有连图时取这张卡上游的图片。最多取 10 张，发压缩预览，原图留在画布。"
                          : "先在画布把图片连到目标节点（或接到这张卡），再点发送。",
                ),
                imagePending
                    ? h(
                          "div",
                          { style: { ...row, flexWrap: "wrap", fontSize: 10, color: ACCENT, lineHeight: 1.45 } },
                          h("span", { style: { flex: "1 1 auto", minWidth: 0 } }, `等待 DSH 写回：${imagePending} 个请求（5 分钟无回写会自动清除）`),
                          h(
                              Button,
                              {
                                  size: "small",
                                  "data-bridge-cancel-image-requests": "true",
                                  onClick: cancelImageRequests,
                              },
                              "取消等待",
                          ),
                      )
                    : null,
            ),

            // 系统提示词
            h(
                Section,
                { palette, label: "系统提示词", hint: "发给 DSH 的任务规范" },
                h("textarea", {
                    value: systemPrompt,
                    rows: 7,
                    "data-bridge-system-prompt": "true",
                    spellCheck: false,
                    onChange: (event) => setSystemPrompt(event.target.value),
                    onBlur: persistSystemPrompt,
                    style: {
                        ...inputStyle,
                        height: "auto",
                        minHeight: 120,
                        padding: "6px 9px",
                        fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                        lineHeight: 1.5,
                        resize: "vertical",
                    },
                }),
                h(
                    "div",
                    { style: { ...row, justifyContent: "space-between" } },
                    h(
                        "span",
                        { style: { fontSize: 10, color: palette.node.faint, lineHeight: 1.45 } },
                        "默认是 Qwen-Image 2.1 提示词改写规范；清空则按普通提示词处理",
                    ),
                    h(Button, { size: "small", onClick: resetSystemPrompt }, "恢复默认"),
                ),
                h(
                    "div",
                    { style: { fontSize: 10, color: palette.node.faint, lineHeight: 1.45 } },
                    "会随图片请求一起发给 DSH。若 DSH 返回 rewritten_prompt / wh_ratio / ratio_follow 的 JSON，画布写回 rewritten_prompt，并按 wh_ratio / ratio_follow 设置 Qwen 编辑画布比例。",
                ),
            ),

            // 队列
            // 清理克隆卡
            h(
                Section,
                { palette, label: "克隆卡", hint: `${clones.length} 张` },
                h(
                    "div",
                    { style: { display: "flex", alignItems: "center", gap: 8, width: "100%", justifyContent: "space-between" } },
                    h(
                        Button,
                        {
                            size: "small",
                            disabled: clones.length === 0,
                            onClick: () => {
                                ctx.applyOps([{ type: "select_nodes", ids: clones }]);
                                setStatus(`已选中 ${clones.length} 张克隆卡`);
                            },
                        },
                        "选中全部",
                    ),
                    h(
                        Button,
                        {
                            size: "small",
                            danger: true,
                            disabled: clones.length === 0,
                            onClick: () => {
                                if (!confirming) {
                                    setConfirming(true);
                                    setStatus(`再点一次「确认删除」，会删掉 ${clones.length} 张克隆卡`);
                                    return;
                                }
                                ctx.applyOps([{ type: "delete_node", ids: clones }]);
                                // 克隆卡清空后，下一条重新落到用户自己连的那张卡上。
                                ctx.applyOps([{ type: "update_node", id: ctx.node.id, metadata: { bridgeFirstDone: false } }]);
                                setConfirming(false);
                                setStatus(`已删除 ${clones.length} 张克隆卡`);
                            },
                        },
                        confirming ? "确认删除" : "删除全部",
                    ),
                ),
                h(
                    "div",
                    { style: { fontSize: 10, color: palette.node.faint, lineHeight: 1.4 } },
                    "只删本插件克隆出来的卡（id 以 bridge- 开头）；你原来连的那张卡不动",
                ),
            ),

            h(
                Section,
                { palette, label: "队列", hint: `${queue.length} 条待取` },
                queue.length
                    ? h(
                          "div",
                          { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 120, overflowY: "auto" } },
                          ...queue.map((item) =>
                              h(
                                  "div",
                                  {
                                      key: item.id,
                                      title: item.text,
                                      style: {
                                          fontSize: 11,
                                          color: palette.node.text,
                                          background: palette.node.panel,
                                          border: `1px solid ${palette.node.stroke}`,
                                          borderRadius: 6,
                                          padding: "4px 7px",
                                          overflow: "hidden",
                                          textOverflow: "ellipsis",
                                          whiteSpace: "nowrap",
                                      },
                                  },
                                  `#${item.id} ${item.text}`,
                              ),
                          ),
                      )
                    : h("div", { style: { fontSize: 11, color: palette.node.faint } }, "队列为空"),
            ),

            // 队列操作
            h(
                "div",
                { style: { ...row, justifyContent: "space-between" } },
                h(
                    Button,
                    {
                        size: "small",
                        onClick: async () => {
                            try {
                                const response = await fetch(`${bridgeBase}/health`, { cache: "no-store" });
                                const data = await response.json();
                                setStatus(`连通，待处理 ${data.pending} 条`);
                            } catch (error) {
                                setStatus(`不可达：${bridgeBase}`);
                            }
                        },
                    },
                    "测试连接",
                ),
                h(
                    Button,
                    {
                        size: "small",
                        danger: true,
                        onClick: async () => {
                            await fetch(`${bridgeBase}/clear`, { method: "POST" }).catch(() => undefined);
                            setStatus("队列已清空");
                        },
                    },
                    "清空队列",
                ),
            ),

            status
                ? h(
                      "div",
                      {
                          style: {
                              fontSize: 11,
                              color: palette.node.text,
                              background: tint(palette, "accSoft"),
                              border: `1px solid ${palette.node.stroke}`,
                              borderRadius: 7,
                              padding: "6px 8px",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                          },
                      },
                      status,
                  )
                : null,
        );
    }

    return {
        id: "prompt-bridge",
        name: "提示词桥",
        version: VERSION,
        description: "轮询 DSH 插件内置的提示词邮筒，写入连线指向的节点，可选写入后自动生成。",
        defaultEnabled: true,
        nodes: [
            {
                type: NODE_TYPE,
                title: "提示词桥",
                icon: h("span", { style: { fontSize: 10, fontWeight: 700, letterSpacing: "-.02em" } }, "BRG"),
                defaultSize: { width: 316, height: 214 },
                defaultMetadata: { bridgeAutoRun: true },
                showInCreateMenu: true,
                autoOpenPanel: true,
                Content,
                Panel,
            },
        ],
    };
}
