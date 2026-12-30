// src/index.ts
import z2 from "@deepseek-ai/schemastery";

// src/tts.ts
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";

// src/tts-types.ts
var SpeechError = class extends Error {
  /**
   * @param message - human-readable description.
   * @param code - the stable failure code.
   * @param status - upstream HTTP status when the route returned a non-2xx reply.
   */
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "SpeechError";
  }
};

// src/tts.ts
var DEFAULT_FALLBACK_QUOTA_COOLDOWN_MS = 9e5;
var DEFAULT_FALLBACK_TRANSIENT_COOLDOWN_MS = 6e4;
var TtsRuntime = class extends Service {
  static Config = z.object({
    model: z.string().required(),
    bitrate: z.number().step(1).min(1).required(),
    maxChars: z.number().step(1).min(1).required(),
    provider: z.string(),
    voice: z.string().required(),
    language: z.string(),
    fallbacks: z.array(z.object({
      model: z.string().required(),
      voice: z.string().required(),
      language: z.string(),
      provider: z.string()
    })),
    fallbackQuotaCooldownMs: z.number().step(1).min(0).default(DEFAULT_FALLBACK_QUOTA_COOLDOWN_MS),
    fallbackTransientCooldownMs: z.number().step(1).min(0).default(DEFAULT_FALLBACK_TRANSIENT_COOLDOWN_MS)
  });
  providers = /* @__PURE__ */ new Map();
  config;
  cooldowns = /* @__PURE__ */ new Map();
  constructor(ctx, config) {
    super(ctx, "tts");
    this.config = config;
  }
  /**
   * Register a synthesis provider.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   * @throws {@link SpeechError} `SPEECH_DUPLICATE_PROVIDER` when the id is taken.
   */
  registerProvider(provider) {
    if (this.providers.has(provider.id)) {
      throw new SpeechError(
        `a speech provider with id "${provider.id}" is already registered`,
        "SPEECH_DUPLICATE_PROVIDER"
      );
    }
    const providers = this.providers;
    const dispose = this.ctx.effect(function* () {
      providers.set(provider.id, provider);
      yield () => providers.delete(provider.id);
    }, "speech.registerProvider()");
    return () => void dispose();
  }
  /**
   * Apply deployment policy to one request. This is the only place defaults are
   * filled, so a provider always receives a complete spec.
   * @param request - the caller's text and optional voice.
   * @returns the resolved spec, with `truncated` set when text exceeded `maxChars`.
   * @throws {@link SpeechError} `SPEECH_EMPTY_TEXT` when the text is blank.
   */
  resolve(request) {
    return this.resolveForTarget(request, this.primaryTarget());
  }
  primaryTarget() {
    return {
      model: this.config.model,
      voice: this.config.voice,
      ...this.config.language === void 0 ? {} : { language: this.config.language },
      ...this.config.provider === void 0 ? {} : { provider: this.config.provider }
    };
  }
  resolveForTarget(request, target) {
    const text = request.text.trim();
    if (text.length === 0) {
      throw new SpeechError("speech synthesis requires non-blank text", "SPEECH_EMPTY_TEXT");
    }
    const truncated = text.length > this.config.maxChars;
    const language = request.language ?? target.language;
    return {
      text: truncated ? text.slice(0, this.config.maxChars) : text,
      model: target.model,
      bitrate: this.config.bitrate,
      voice: request.voice ?? target.voice,
      ...language === void 0 ? {} : { language },
      truncated
    };
  }
  /**
   * Resolve one request and synthesize it through the selected provider.
   *
   * Policy and selection failures surface as rejections rather than synchronous
   * throws, so one `catch` covers every way synthesis can fail.
   *
   * @param request - the caller's text and optional voice.
   * @param signal - optional cancellation forwarded to the provider.
   * @returns the encoded audio and any usage the backend reported.
   * @throws {@link SpeechError} when no provider can run or the backend fails.
   */
  async synthesize(request, signal) {
    const primary = this.primaryTarget();
    const fallbacks = this.config.fallbacks ?? [];
    if (fallbacks.length === 0) {
      const spec = this.resolveForTarget(request, primary);
      return this.selectProvider(primary.provider).synthesize(spec, signal);
    }
    this.resolveForTarget(request, primary);
    const candidates = [
      primary,
      ...fallbacks.map((target) => ({
        ...target,
        ...target.provider === void 0 && this.config.provider !== void 0 ? { provider: this.config.provider } : {}
      }))
    ];
    const now = Date.now();
    const active = [];
    const cooled = [];
    for (const candidate of candidates) {
      const until = this.cooldowns.get(this.targetKey(candidate)) ?? 0;
      if (until > now) cooled.push(candidate);
      else active.push(candidate);
    }
    const ordered = [...active, ...cooled];
    for (let i = 0; i < ordered.length; i++) {
      const target = ordered[i];
      const key = this.targetKey(target);
      try {
        const provider = this.selectProvider(target.provider);
        const audio = await provider.synthesize(this.resolveForTarget(request, target), signal);
        this.cooldowns.delete(key);
        return audio;
      } catch (error) {
        if (signal?.aborted) throw error;
        const { fallback, cooldownMs } = this.classifyFailure(error);
        if (cooldownMs > 0) this.cooldowns.set(key, Date.now() + cooldownMs);
        const next = ordered[i + 1];
        if (!fallback || next === void 0) throw error;
        const cooldownNote = cooldownMs > 0 ? ` (cooling down ${Math.round(cooldownMs / 1e3)}s)` : "";
        this.ctx.logger.warn(
          `tts: ${target.model} failed${cooldownNote}, falling back to ${next.model}: ${String(error)}`
        );
      }
    }
    throw new SpeechError("no speech synthesis target succeeded", "SPEECH_REQUEST_FAILED");
  }
  targetKey(target) {
    return `${target.provider ?? ""}:${target.model}`;
  }
  classifyFailure(error) {
    if (!(error instanceof SpeechError)) return { fallback: false, cooldownMs: 0 };
    if (error.code === "SPEECH_PROVIDER_CONFIGURED_MISSING" || error.code === "SPEECH_PROVIDER_CONFIGURED_UNAVAILABLE") {
      return { fallback: true, cooldownMs: 0 };
    }
    if (error.code !== "SPEECH_REQUEST_FAILED") return { fallback: false, cooldownMs: 0 };
    const quotaMs = this.config.fallbackQuotaCooldownMs ?? DEFAULT_FALLBACK_QUOTA_COOLDOWN_MS;
    const transientMs = this.config.fallbackTransientCooldownMs ?? DEFAULT_FALLBACK_TRANSIENT_COOLDOWN_MS;
    if (error.status === 402) return { fallback: true, cooldownMs: quotaMs };
    if (error.status === 429 || error.status === void 0 || error.status >= 500) {
      return { fallback: true, cooldownMs: transientMs };
    }
    if (error.status === 403) return { fallback: true, cooldownMs: 0 };
    return { fallback: false, cooldownMs: 0 };
  }
  /** Resolve the selected provider or throw the matching {@link SpeechError}. */
  selectProvider(configuredId = this.config.provider) {
    if (configuredId !== void 0) {
      const provider = this.providers.get(configuredId);
      if (provider === void 0) {
        throw new SpeechError(
          `configured speech provider "${configuredId}" is not registered`,
          "SPEECH_PROVIDER_CONFIGURED_MISSING"
        );
      }
      if (!provider.available()) {
        throw new SpeechError(
          `configured speech provider "${configuredId}" is registered but unavailable`,
          "SPEECH_PROVIDER_CONFIGURED_UNAVAILABLE"
        );
      }
      return provider;
    }
    const usable = [...this.providers.values()].filter((provider) => provider.available());
    const [single] = usable;
    if (single === void 0) {
      throw new SpeechError("no usable speech provider is registered", "SPEECH_PROVIDER_UNAVAILABLE");
    }
    if (usable.length > 1) {
      const ids = usable.map((provider) => provider.id).join(", ");
      throw new SpeechError(
        `multiple usable speech providers are registered (${ids}); configure one explicitly`,
        "SPEECH_PROVIDER_AMBIGUOUS"
      );
    }
    return single;
  }
};

// src/provider.ts
var USER_AGENT = "deepseek-harness";
var OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
var OpenAiTtsProvider = class {
  constructor(options) {
    this.options = options;
    this.id = options.id;
  }
  id;
  /**
   * Whether a route credential is present.
   * @returns true when the route holds a non-empty API key.
   */
  available() {
    return this.options.apiKey.length > 0;
  }
  /**
   * Synthesize one resolved spec through this route.
   * @param spec - the seam-resolved request.
   * @param signal - optional cancellation forwarded to the route.
   * @returns the encoded audio; usage fields stay absent because the
   *   OpenAI-shaped response body carries audio bytes and no usage envelope.
   * @throws {@link SpeechError} `SPEECH_REQUEST_FAILED` on a non-2xx reply,
   *   an empty body, or a transport failure.
   */
  async synthesize(spec, signal) {
    const url = `${this.options.baseURL.replace(/\/+$/, "")}/audio/speech`;
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "authorization": `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT
      },
      // `voice` is required by this route: OpenAI and a gateway alike answer a
      // request without it with an opaque 500 rather than a 4xx.
      body: JSON.stringify({
        model: spec.model,
        input: spec.text,
        voice: spec.voice,
        ...spec.language === void 0 ? {} : { language: spec.language },
        response_format: "mp3",
        extra_body: { bitrate: spec.bitrate }
      }),
      signal: signal === void 0 ? timeout : AbortSignal.any([signal, timeout])
    }).catch((cause) => {
      throw new SpeechError(`speech route request failed: ${String(cause)}`, "SPEECH_REQUEST_FAILED");
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new SpeechError(
        `speech route returned ${response.status}${detail.length > 0 ? `: ${detail}` : ""}`,
        "SPEECH_REQUEST_FAILED",
        response.status
      );
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength === 0) {
      throw new SpeechError("speech route returned an empty audio body", "SPEECH_REQUEST_FAILED");
    }
    return { data, mediaType: "audio/mpeg" };
  }
};

// src/service.ts
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join as join2 } from "node:path";
import { Service as Service2 } from "@deepseek-ai/cordis";

// src/store.ts
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
var EXTENSION = ".mp3";
var ReadAloudStore = class {
  constructor(directory, ttlMs) {
    this.directory = directory;
    this.ttlMs = ttlMs;
  }
  /** Resolve one message id to its artifact path. */
  pathFor(messageId) {
    return join(this.directory, `${encodeURIComponent(messageId)}${EXTENSION}`);
  }
  /**
   * Read one cached artifact.
   * @param messageId - the message whose audio is wanted.
   * @returns the audio, or `undefined` on a miss or an expired entry.
   */
  async read(messageId) {
    const path = this.pathFor(messageId);
    const stats = await stat(path).catch(() => void 0);
    if (stats === void 0) return void 0;
    if (Date.now() - stats.mtimeMs > this.ttlMs) return void 0;
    const data = await readFile(path).catch(() => void 0);
    return data === void 0 ? void 0 : { data: new Uint8Array(data), mediaType: "audio/mpeg" };
  }
  /**
   * Publish one artifact atomically, so a concurrent read never observes a
   * partially written file.
   * @param messageId - the message the audio belongs to.
   * @param data - encoded audio bytes.
   */
  async write(messageId, data) {
    await mkdir(this.directory, { recursive: true, mode: 448 });
    const staging = join(this.directory, `.${randomUUID()}.tmp`);
    await writeFile(staging, data, { mode: 384 });
    await rename(staging, this.pathFor(messageId)).catch(async (cause) => {
      await unlink(staging).catch(() => {
      });
      throw cause;
    });
  }
  /**
   * Delete every artifact older than the retention window.
   * @returns the number of files removed.
   */
  async sweep() {
    const entries = await readdir(this.directory).catch(() => void 0);
    if (entries === void 0) return 0;
    const cutoff = Date.now() - this.ttlMs;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.endsWith(EXTENSION)) continue;
      const path = join(this.directory, entry);
      const stats = await stat(path).catch(() => void 0);
      if (stats === void 0 || stats.mtimeMs >= cutoff) continue;
      const gone = await unlink(path).then(() => true).catch(() => false);
      if (gone) removed += 1;
    }
    return removed;
  }
};

// src/text.ts
function spokenText(content) {
  return content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}
function closingMessageOf(events, turn) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === void 0 || event.type !== "assistant/message") continue;
    if (event.data.turn !== turn) continue;
    const message = event.data.message;
    const text = spokenText(message.content).trim();
    return text.length === 0 ? void 0 : { messageId: message.id, text };
  }
  return void 0;
}
function spokenTextOf(events, messageId) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === void 0 || event.type !== "assistant/message") continue;
    if (event.data.message.id !== messageId) continue;
    const closing = closingMessageOf(events, event.data.turn);
    return closing?.messageId === messageId ? closing.text : void 0;
  }
  return void 0;
}

// src/speakable.ts
var KINDS = /* @__PURE__ */ new Map([
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["mdx", "markdown"],
  ["txt", "plain"],
  ["text", "plain"]
]);
function speakableKind(path) {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const name2 = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = name2.lastIndexOf(".");
  return dot <= 0 ? void 0 : KINDS.get(name2.slice(dot + 1));
}

// src/speech-text.ts
var FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u;
function inline(text) {
  const code = [];
  return text.replace(/<!--[\s\S]*?-->/g, "").replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_all, _ticks, body) => `\0${code.push(body.trim()) - 1}\0`).replace(/!\[([^\]]*)\]\((?:<[^>]*>|[^)]*)\)/g, "$1").replace(/\[([^\]]+)\]\((?:<[^>]*>|[^)]*)\)/g, "$1").replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1").replace(/\[\^[^\]]+\]/g, "").replace(/<(?:https?:\/\/|mailto:)[^>]+>/g, "").replace(/https?:\/\/\S+/g, "").replace(/<br\s*\/?>/gi, " ").replace(/<\/?[A-Za-z][^>]*>/g, "").replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])/g, "$1").replace(/(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])/g, "$1").replace(/~~(.+?)~~/g, "$1").replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<![\s\\])\$/g, "$1").replace(/\\([\\`*_{}[\]()#+\-.!$|>~])/g, "$1").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\0(\d+)\0/g, (_all, index) => code[Number(index)] ?? "").replace(/[ \t]+/g, " ").trim();
}
function sentence(text) {
  return /[.!?。！？:：;；…]$/u.test(text) ? text : `${text}.`;
}
function speakableText(source, kind) {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = (kind === "markdown" ? normalized.replace(FRONTMATTER, "") : normalized.replace(/^\uFEFF/, "")).split("\n");
  const blocks = [];
  let open = false;
  let fence;
  let math = false;
  let comment = false;
  const start = (text) => {
    if (text === "") return;
    blocks.push(text);
    open = true;
  };
  const extend = (text) => {
    if (text === "") return;
    if (open) blocks[blocks.length - 1] += ` ${text}`;
    else start(text);
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (kind === "plain") {
      if (line === "") open = false;
      else extend(line);
      continue;
    }
    if (fence !== void 0) {
      if (line.startsWith(fence) && /^[`~]+$/.test(line)) fence = void 0;
      continue;
    }
    if (math) {
      if (line.endsWith("$$")) math = false;
      continue;
    }
    if (comment) {
      if (line.includes("-->")) comment = false;
      continue;
    }
    const fenced = /^(`{3,}|~{3,})/.exec(line);
    if (fenced !== null) {
      fence = fenced[1];
      open = false;
      continue;
    }
    if (line.startsWith("$$")) {
      math = !(line.length > 3 && line.endsWith("$$"));
      open = false;
      continue;
    }
    if (line.startsWith("<!--") && !line.includes("-->")) {
      comment = true;
      continue;
    }
    if (line === "" || /^([-*_=])(?:\s*\1){2,}$/.test(line)) {
      open = false;
      continue;
    }
    if (/^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(line)) continue;
    if (/^\[[^\]]+\]:\s*\S+/.test(line)) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (heading !== null) {
      open = false;
      start(inline(heading[1] ?? ""));
      open = false;
      continue;
    }
    if (line.startsWith("|")) {
      open = false;
      start(line.split("|").map(inline).filter((cell) => cell !== "").join(", "));
      open = false;
      continue;
    }
    const body = line.replace(/^(?:>\s?)+/, "");
    const item = /^(?:[-*+]|(\d+)[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(body);
    if (item !== null) {
      open = false;
      const words = inline(item[2] ?? "");
      start(item[1] === void 0 || words === "" ? words : `${item[1]}. ${words}`);
      continue;
    }
    extend(inline(body));
  }
  return blocks.map(sentence).join("\n");
}
function pieces(block, limit) {
  const out = [];
  let rest = block;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const stop = Math.max(...[". ", "! ", "? ", "; ", "\u3002", "\uFF01", "\uFF1F", "\uFF1B"].map((mark) => window.lastIndexOf(mark)));
    const space = window.lastIndexOf(" ");
    const at = stop >= limit / 2 ? stop + 1 : space > 0 ? space : limit;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest !== "") out.push(rest);
  return out;
}
function splitSegments(text, limit) {
  const segments = [];
  let current = "";
  for (const block of text.split("\n")) {
    for (const piece of pieces(block.trim(), limit)) {
      if (current !== "" && current.length + 1 + piece.length > limit) {
        segments.push(current);
        current = "";
      }
      current = current === "" ? piece : `${current}
${piece}`;
    }
  }
  if (current !== "") segments.push(current);
  return segments;
}

// src/service.ts
var DAY_MS = 864e5;
var FileRefusal = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
};
var FILE_FAILURES = {
  "workspace-file/not-found": "file-not-found",
  "workspace-file/not-regular-file": "file-not-found",
  "workspace-file/not-text": "file-not-text",
  "workspace-file/too-large": "file-too-large"
};
function fileFailureOf(error) {
  if (error instanceof FileRefusal) return { ok: false, code: error.code };
  const code = typeof error === "object" && error !== null && "code" in error ? FILE_FAILURES[String(error.code)] : void 0;
  return code === void 0 ? { ok: false, code: "file-read-failed", detail: String(error) } : { ok: false, code };
}
var ReadAloudService = class extends Service2 {
  static inject = ["sessions", "sessionQuery", "tts"];
  store;
  synthesizeOnTurnEnd;
  fileMaxChars;
  fileSegmentChars;
  /** In-flight synthesis per cache key, so a turn-end job and a play request share one call. */
  inFlight = /* @__PURE__ */ new Map();
  sources = /* @__PURE__ */ new Map();
  /**
   * @param ctx - Host context carrying the Session store and the tts seam.
   * @param config - Required retention and trigger policy.
   */
  constructor(ctx, config) {
    super(ctx, "readAloud");
    const home = process.env.DSH_HOME ?? join2(homedir(), ".dsh");
    this.store = new ReadAloudStore(join2(home, "cache", "read-aloud"), config.ttlDays * DAY_MS);
    this.synthesizeOnTurnEnd = config.synthesizeOnTurnEnd;
    this.fileMaxChars = config.fileMaxChars;
    this.fileSegmentChars = config.fileSegmentChars;
  }
  /** Sweep expired artifacts once at startup, then follow completed turns. */
  [Service2.init]() {
    this.detach(this.store.sweep(), "sweeping the audio cache");
    if (!this.synthesizeOnTurnEnd) return;
    this.ctx.on("session/event", (session, event) => {
      if (event.type !== "turn/end") return;
      if (event.data.reason.kind !== "completed") return;
      if (session.header.delegationDepth > 0) return;
      if (this.isNestedSession(session.id)) return;
      this.detach(
        this.synthesizeClosingMessage(session.id, event.data.turn),
        `synthesizing closing audio for session ${session.id}, turn ${event.data.turn}`
      );
    });
  }
  /**
   * Consume a background promise nobody awaits, reporting a rejection as a
   * warning.
   *
   * Read-aloud audio is a regenerable cache, so a failed background job costs
   * one unplayable message: playback resynthesizes on demand and reports its
   * own failure through {@link ReadAloudService.audio}. An unhandled rejection
   * here would instead reach the Host's `unhandledRejection` fail-loud handler
   * and exit the process, so this boundary is what keeps a transient speech
   * route or filesystem failure from taking the server down with it.
   *
   * @param work - the promise to consume; its value is discarded.
   * @param description - what was being attempted, used in the warning.
   */
  detach(work, description) {
    void work.catch((error) => {
      this.ctx.logger.warn(`read-aloud: ${description} failed: ${String(error)}`);
    });
  }
  /**
   * Read one message's audio, synthesizing it when the cache does not hold it.
   * @param request - the Session and message to read aloud.
   * @returns base64 audio, or an explicit failure.
   */
  async audio(request) {
    const cached = await this.store.read(request.messageId);
    if (cached !== void 0) return success(cached.data, false);
    let text;
    try {
      text = await this.readSessionText(request.sessionId, (events) => spokenTextOf(events, request.messageId));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SESSION_QUERY_SESSION_NOT_FOUND") {
        return this.refuse(request, { ok: false, code: "session-not-found" });
      }
      return this.refuse(request, { ok: false, code: "session-read-failed", detail: String(error) });
    }
    if (text === void 0) return this.refuse(request, { ok: false, code: "message-not-found" });
    try {
      return success(await this.ensureAudio(request.messageId, text), true);
    } catch (error) {
      return this.refuse(request, { ok: false, code: "synthesis-failed", detail: String(error) });
    }
  }
  async fileAudio(request, signal) {
    const kind = speakableKind(request.path);
    if (kind === void 0 || !isAbsolute(request.path)) return this.refuseFile(request, { ok: false, code: "file-unsupported" });
    let source;
    try {
      source = await this.readFileSource(request.sessionId, request.path, signal);
    } catch (error) {
      return this.refuseFile(request, fileFailureOf(error));
    }
    return this.segmentedAudio(
      { text: source.text, kind, truncated: source.truncated, index: request.index, keyPrefix: "file" },
      (code) => this.refuseFile(request, { ok: false, code: code === "empty" ? "file-empty" : code }),
      (error) => this.refuseFile(request, { ok: false, code: "synthesis-failed", detail: String(error) })
    );
  }
  /**
   * Register a named Host-side reading source (for example, `'decisions'`).
   * @param name - non-empty source identifier without colons.
   * @param resolver - resolves one reading's text and format by identity.
   * @returns disposer that unregisters this source.
   */
  registerSource(name2, resolver) {
    if (name2.trim() === "" || name2.includes(":")) {
      throw new Error(`read-aloud: invalid source name "${name2}"`);
    }
    if (this.sources.has(name2)) {
      throw new Error(`read-aloud: source "${name2}" is already registered`);
    }
    this.sources.set(name2, resolver);
    return () => {
      if (this.sources.get(name2) === resolver) this.sources.delete(name2);
    };
  }
  async sourceAudio(request, signal) {
    const resolver = this.sources.get(request.source);
    if (resolver === void 0) return this.refuseSource(request, { ok: false, code: "source-unknown" });
    let content;
    try {
      content = await resolver({ sessionId: request.sessionId, key: request.key }, signal);
    } catch (error) {
      return this.refuseSource(request, { ok: false, code: "source-read-failed", detail: String(error) });
    }
    if (content === void 0) return this.refuseSource(request, { ok: false, code: "source-not-found" });
    const { segments, truncated } = this.resolveSourceSegments(content);
    return this.deliverSegment(
      { segments, truncated, index: request.index, keyPrefix: "source" },
      (code) => this.refuseSource(request, { ok: false, code: code === "empty" ? "source-empty" : code }),
      (error) => this.refuseSource(request, { ok: false, code: "synthesis-failed", detail: String(error) })
    );
  }
  /**
   * Synthesize every uncached segment of a registered source reading in the background.
   * Honors `synthesizeOnTurnEnd` so eager synthesis stays controlled by one policy switch.
   * @param request - owning session, source name, and item key to pre-generate.
   */
  pregenerateSource(request) {
    if (!this.synthesizeOnTurnEnd) return;
    this.detach(
      this.synthesizeSource(request),
      `pregenerating audio for source ${request.source}:${request.key} in session ${request.sessionId}`
    );
  }
  async synthesizeSource(request) {
    const resolver = this.sources.get(request.source);
    if (resolver === void 0) return;
    const content = await resolver({ sessionId: request.sessionId, key: request.key }, new AbortController().signal);
    if (content === void 0) return;
    const { segments } = this.resolveSourceSegments(content);
    for (const segment of segments) {
      const spec = this.ctx.tts.resolve({ text: segment.text });
      const key = segmentCacheKey("source", spec);
      if (await this.store.read(key) !== void 0) continue;
      await this.ensureAudio(key, segment.text);
    }
  }
  resolveSourceSegments(content) {
    if (content.parts === void 0) {
      const exceeded = content.text.length > this.fileMaxChars;
      const text = exceeded ? content.text.slice(0, this.fileMaxChars) : content.text;
      return {
        segments: splitSegments(speakableText(text, content.kind), this.fileSegmentChars).map((part) => ({ text: part })),
        truncated: content.truncated === true || exceeded
      };
    }
    const segments = [];
    let remaining = this.fileMaxChars;
    let truncated = content.truncated === true;
    for (const part of content.parts) {
      if (remaining <= 0) {
        if (part.text.length > 0) truncated = true;
        break;
      }
      const slice = part.text.length > remaining ? part.text.slice(0, remaining) : part.text;
      if (part.text.length > remaining) truncated = true;
      remaining -= slice.length;
      for (const chunk of splitSegments(speakableText(slice, content.kind), this.fileSegmentChars)) {
        segments.push(part.label === void 0 ? { text: chunk } : { text: chunk, label: part.label });
      }
    }
    return { segments, truncated };
  }
  isNestedSession(sessionId) {
    const registry = this.ctx.get("workspaceRegistry");
    if (registry === void 0) return false;
    try {
      return registry.sessionParents?.[sessionId] !== void 0;
    } catch (_error) {
      return false;
    }
  }
  async segmentedAudio(input, onEmptyOrRange, onSynthesisFailed) {
    const segments = splitSegments(speakableText(input.text, input.kind), this.fileSegmentChars).map((text) => ({ text }));
    return this.deliverSegment({ segments, truncated: input.truncated, index: input.index, keyPrefix: input.keyPrefix }, onEmptyOrRange, onSynthesisFailed);
  }
  async deliverSegment(input, onEmptyOrRange, onSynthesisFailed) {
    if (input.segments.length === 0) return onEmptyOrRange("empty");
    const segment = input.segments[input.index];
    if (segment === void 0) return onEmptyOrRange("segment-out-of-range");
    const spec = this.ctx.tts.resolve({ text: segment.text });
    const key = segmentCacheKey(input.keyPrefix, spec);
    const reading = {
      index: input.index,
      count: input.segments.length,
      truncated: input.truncated,
      ...segment.label === void 0 ? {} : { label: segment.label }
    };
    try {
      const cached = await this.store.read(key);
      const data = cached?.data ?? await this.ensureAudio(key, segment.text);
      return { ok: true, value: { ...success(data, cached === void 0).value, ...reading } };
    } catch (error) {
      return onSynthesisFailed(error);
    }
  }
  async readFileSource(sessionId, path, signal) {
    const files = this.ctx.get("workspaceFiles");
    if (files === void 0) throw new FileRefusal("file-read-unavailable");
    const live = this.ctx.sessions.get(sessionId)?.header;
    const persistence = this.ctx.get("sessionPersistence");
    const header = live ?? (await persistence?.stat(sessionId))?.header;
    if (header === void 0) throw new FileRefusal("session-not-found");
    const workspaceRoot = header.cwd ?? this.ctx.get("sandboxPolicy")?.workspaceRoot;
    if (workspaceRoot === void 0) throw new FileRefusal("file-read-unavailable");
    let text = "";
    let offset = 1;
    for (; ; ) {
      const page = await files.read({ sessionId, workspaceRoot }, path, { offset }, signal);
      if (page.lines > 0) text += `${offset === 1 ? "" : "\n"}${page.text}`;
      if (text.length > this.fileMaxChars) return { text: text.slice(0, this.fileMaxChars), truncated: true };
      if (page.eof || page.lines === 0) return { text, truncated: false };
      offset += page.lines;
    }
  }
  refuseFile(request, failure) {
    const detail = failure.detail === void 0 ? "" : `: ${failure.detail}`;
    this.ctx.logger.warn(
      `read-aloud: audio for part ${request.index} of file ${request.path} in session ${request.sessionId} refused (${failure.code})${detail}`
    );
    return failure;
  }
  refuseSource(request, failure) {
    const detail = failure.detail === void 0 ? "" : `: ${failure.detail}`;
    this.ctx.logger.warn(
      `read-aloud: audio for part ${request.index} of source ${request.source}:${request.key} in session ${request.sessionId} refused (${failure.code})${detail}`
    );
    return failure;
  }
  /**
   * Log a refused audio request and return it unchanged.
   *
   * A refused request reaches the browser as a result code rather than a
   * thrown error, so nothing else records it: the reader sees one tooltip and
   * the Host keeps no trace. Logging here is what makes an on-demand failure
   * diagnosable afterwards, as the turn-end job already is.
   *
   * @param request - the addressed Session and message.
   * @param failure - the failure being returned to the caller.
   * @returns `failure`, unchanged.
   */
  refuse(request, failure) {
    const detail = failure.detail === void 0 ? "" : `: ${failure.detail}`;
    this.ctx.logger.warn(
      `read-aloud: audio for message ${request.messageId} in session ${request.sessionId} refused (${failure.code})${detail}`
    );
    return failure;
  }
  /**
   * Record a playback failure the browser half observed.
   *
   * Decoding and audio-element playback run after this process has already
   * answered, so their failures are invisible here and would otherwise leave
   * the reader's "could not play" tooltip as the only evidence.
   *
   * @param report - the addressed message, the stage that failed, and why.
   */
  reportPlaybackFailure(report) {
    this.ctx.logger.warn(
      `read-aloud: playback of message ${report.messageId} in session ${report.sessionId} failed at ${report.stage}: ${report.reason}`
    );
  }
  async readSessionText(sessionId, select) {
    const observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: "none" });
    try {
      return select(observation.events);
    } finally {
      observation[Symbol.dispose]();
    }
  }
  async synthesizeClosingMessage(sessionId, turn) {
    const closing = await this.readSessionText(sessionId, (events) => closingMessageOf(events, turn));
    if (closing !== void 0) await this.ensureAudio(closing.messageId, closing.text);
  }
  /**
   * Synthesize and cache one reading's audio, joining any in-flight call for
   * the same key so a turn-end job and a playback request never bill twice.
   * @param messageId - the cache key: a message id, or a file part's content key.
   * @param text - the prose to speak.
   * @returns the synthesized audio bytes.
   */
  ensureAudio(messageId, text) {
    const existing = this.inFlight.get(messageId);
    if (existing !== void 0) return existing;
    const pending = this.synthesizeAndStore(messageId, text).finally(() => this.inFlight.delete(messageId));
    this.inFlight.set(messageId, pending);
    return pending;
  }
  async synthesizeAndStore(messageId, text) {
    const audio = await this.ctx.tts.synthesize({ text });
    await this.store.write(messageId, audio.data);
    return audio.data;
  }
};
function segmentCacheKey(keyPrefix, spec) {
  const parts = spec.language === void 0 ? [spec.model, spec.voice, String(spec.bitrate), spec.text] : [spec.model, spec.voice, String(spec.bitrate), spec.language, spec.text];
  return `${keyPrefix}-${createHash("sha256").update(parts.join("\0")).digest("hex")}`;
}
function success(data, regenerated) {
  return {
    ok: true,
    value: { data: Buffer.from(data).toString("base64"), mediaType: "audio/mpeg", regenerated }
  };
}

// src/rpc.ts
var CHANNEL = "/dsh-read-aloud";
function record(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}
function id(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}
function partIndex(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("index must be a non-negative integer");
  }
  return value;
}
var STAGES = ["request", "decode", "play"];
function stage(value) {
  if (!STAGES.includes(value)) {
    throw new Error(`stage must be one of ${STAGES.join(", ")}`);
  }
  return value;
}
function registerReadAloudRpc(ctx, service) {
  return ctx.connection.rpc.handle(CHANNEL, async (endpoint, rawPayload, signal) => {
    if (signal.aborted) throw new Error("The request was cancelled.");
    const payload = record(rawPayload, "payload");
    switch (endpoint) {
      case "audio": {
        const result = await service.audio({
          sessionId: id(payload.sessionId, "sessionId"),
          messageId: id(payload.messageId, "messageId")
        });
        return { ok: true, value: result };
      }
      case "file-audio": {
        const result = await service.fileAudio({
          sessionId: id(payload.sessionId, "sessionId"),
          path: id(payload.path, "path"),
          index: partIndex(payload.index)
        }, signal);
        return { ok: true, value: result };
      }
      case "source-audio": {
        const result = await service.sourceAudio({
          sessionId: id(payload.sessionId, "sessionId"),
          source: id(payload.source, "source"),
          key: id(payload.key, "key"),
          index: partIndex(payload.index)
        }, signal);
        return { ok: true, value: result };
      }
      case "playback-failed": {
        service.reportPlaybackFailure({
          sessionId: id(payload.sessionId, "sessionId"),
          messageId: id(payload.messageId, "messageId"),
          stage: stage(payload.stage),
          reason: id(payload.reason, "reason")
        });
        return { ok: true, value: void 0 };
      }
      default:
        throw new Error(`unknown read-aloud endpoint: ${endpoint}`);
    }
  }, { authority: "trusted-host" });
}

// src/index.ts
var name = "read-aloud";
var inject = ["sessions", "connection"];
var Config = z2.object({
  model: z2.string().required(),
  voice: z2.string().required(),
  language: z2.string(),
  bitrate: z2.number().step(1).min(1).required(),
  maxChars: z2.number().step(1).min(1).required(),
  provider: z2.string(),
  fallbacks: z2.array(z2.object({
    model: z2.string().required(),
    voice: z2.string().required(),
    language: z2.string(),
    provider: z2.string()
  })),
  fallbackQuotaCooldownMs: z2.number().step(1).min(0).default(DEFAULT_FALLBACK_QUOTA_COOLDOWN_MS),
  fallbackTransientCooldownMs: z2.number().step(1).min(0).default(DEFAULT_FALLBACK_TRANSIENT_COOLDOWN_MS),
  providers: z2.dict(z2.object({
    apiKeyEnv: z2.string(),
    apiKey: z2.string(),
    baseURL: z2.string(),
    baseURLEnv: z2.string(),
    timeoutMs: z2.number().step(1).min(1)
  })).required(),
  ttlDays: z2.number().step(1).min(1).required(),
  synthesizeOnTurnEnd: z2.boolean().required(),
  // Defaulted, unlike the fields above, so a deployment whose config row
  // predates file reading keeps loading and keeps reading replies.
  fileMaxChars: z2.number().step(1).min(1).default(1e5),
  fileSegmentChars: z2.number().step(1).min(1).default(1500)
});
var DEFAULT_TIMEOUT_MS = 12e4;
function apply(ctx, config) {
  if (config.fileSegmentChars > config.maxChars) {
    throw new Error(
      `read-aloud: fileSegmentChars (${config.fileSegmentChars}) must not exceed maxChars (${config.maxChars})`
    );
  }
  ctx.plugin(TtsRuntime, {
    model: config.model,
    voice: config.voice,
    ...config.language === void 0 ? {} : { language: config.language },
    bitrate: config.bitrate,
    maxChars: config.maxChars,
    ...config.provider === void 0 ? {} : { provider: config.provider },
    ...config.fallbacks === void 0 ? {} : { fallbacks: config.fallbacks },
    ...config.fallbackQuotaCooldownMs === void 0 ? {} : { fallbackQuotaCooldownMs: config.fallbackQuotaCooldownMs },
    ...config.fallbackTransientCooldownMs === void 0 ? {} : { fallbackTransientCooldownMs: config.fallbackTransientCooldownMs }
  });
  ctx.inject(["tts", "credentials"], async (scope) => {
    try {
      const credentials = scope.get("credentials");
      const secret = async (ref) => ref === void 0 ? void 0 : (await credentials.resolve(ref))?.value;
      for (const [id2, route] of Object.entries(config.providers)) {
        scope.tts.registerProvider(new OpenAiTtsProvider({
          id: id2,
          apiKey: route.apiKey ?? await secret(route.apiKeyEnv) ?? "",
          baseURL: route.baseURL ?? await secret(route.baseURLEnv) ?? OPENAI_DEFAULT_BASE_URL,
          timeoutMs: route.timeoutMs ?? DEFAULT_TIMEOUT_MS
        }));
      }
    } catch (error) {
      scope.logger.warn(`read-aloud: registering speech routes failed: ${String(error)}`);
    }
  });
  ctx.plugin(ReadAloudService, {
    ttlDays: config.ttlDays,
    synthesizeOnTurnEnd: config.synthesizeOnTurnEnd,
    fileMaxChars: config.fileMaxChars,
    fileSegmentChars: config.fileSegmentChars
  });
  ctx.inject(["readAloud", "connection", "webServer"], (scoped) => {
    scoped.effect(() => {
      const dispose = registerReadAloudRpc(scoped, scoped.readAloud);
      return () => void dispose();
    }, "read-aloud: rpc channel");
  });
}
export {
  CHANNEL,
  Config,
  OPENAI_DEFAULT_BASE_URL,
  OpenAiTtsProvider,
  ReadAloudService,
  TtsRuntime,
  apply,
  inject,
  name,
  speakableKind,
  speakableText,
  splitSegments
};
