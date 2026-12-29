import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { CHANNEL, ReadAloudService, TtsRuntime } from '../lib/index.js'

const checkout = process.env.DSH_CHECKOUT
  ?? resolve(await realpath(new URL('../node_modules/@deepseek-ai/cordis', import.meta.url)), '../..')
const host = path => import(pathToFileURL(join(checkout, path)).href)
const { Context } = await host('vendor/cordis/lib/index.js')
const { default: SessionStore } = await host('packages/core/session/lib/index.js')
const { default: SessionProjections } = await host('packages/session/session-projection/lib/index.js')
const { default: SessionQuery } = await host('packages/session-query/session-query/lib/index.js')
const JsonlPersistence = await host('packages/session/session-persistence-jsonl/lib/index.js')

async function setup(t, { fileMaxChars = 1000, fileSegmentChars = 40, synthesizeOnTurnEnd = false, language } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'read-aloud-source-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions') })
  await ctx.plugin(SessionQuery)
  await ctx.plugin(TtsRuntime, {
    model: 'test', voice: 'test', bitrate: 64000, maxChars: 10000,
    ...language === undefined ? {} : { language },
  })
  const spoken = []
  const specs = []
  ctx.tts.registerProvider({
    id: 'test',
    available: () => true,
    synthesize: async (spec) => {
      spoken.push(spec.text)
      specs.push(spec)
      return { data: Buffer.from(spec.text), mediaType: 'audio/mpeg' }
    },
  })
  await ctx.plugin(ReadAloudService, { ttlDays: 1, synthesizeOnTurnEnd, fileMaxChars, fileSegmentChars })
  const signal = new AbortController().signal
  return { ctx, spoken, specs, signal }
}

const decoded = result => Buffer.from(result.value.data, 'base64').toString()

test('registers a reading source, cleans Markdown, segments, caches by content, and disposes cleanly', async t => {
  const { ctx, spoken, signal } = await setup(t, { fileSegmentChars: 45 })
  const entries = new Map([
    ['d1:core', { kind: 'markdown', text: '## D1. Ship today?\n\n**Context.** All checks passed.\n\n**Options.**\n- Option A: Ship now.\n- Option B: Wait.' }],
    ['d1:copy', { kind: 'markdown', text: '## D1. Ship today?\n\n**Context.** All checks passed.\n\n**Options.**\n- Option A: Ship now.\n- Option B: Wait.' }],
  ])
  const dispose = ctx.readAloud.registerSource('decisions', async ({ key }) => entries.get(key))

  assert.throws(() => ctx.readAloud.registerSource('decisions', async () => undefined), /already registered/)
  assert.throws(() => ctx.readAloud.registerSource('bad:name', async () => undefined), /invalid source name/)

  const first = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 0 }, signal)
  assert.equal(first.ok, true)
  assert.equal(first.value.regenerated, true)
  assert.ok(first.value.count >= 2)
  assert.equal(first.value.truncated, false)

  const cached = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:copy', index: 0 }, signal)
  assert.equal(cached.ok, true)
  assert.equal(cached.value.regenerated, false)
  assert.equal(decoded(cached), decoded(first))
  assert.equal(spoken.length, 1)

  const outOfRange = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 99 }, signal)
  assert.deepEqual(outOfRange, { ok: false, code: 'segment-out-of-range' })

  dispose()
  const afterDispose = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 0 }, signal)
  assert.deepEqual(afterDispose, { ok: false, code: 'source-unknown' })
})

test('handles source refusals and max-char truncation', async t => {
  const { ctx, signal } = await setup(t, { fileMaxChars: 30, fileSegmentChars: 30 })
  ctx.readAloud.registerSource('decisions', async ({ key }) => {
    if (key === 'missing') return undefined
    if (key === 'empty') return { kind: 'markdown', text: '```ts\nconst x = 1\n```' }
    if (key === 'boom') throw new Error('store failed')
    return { kind: 'plain', text: 'One two three four five six seven eight nine ten.' }
  })

  assert.deepEqual(
    await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'unknown', key: 'x', index: 0 }, signal),
    { ok: false, code: 'source-unknown' },
  )
  assert.deepEqual(
    await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'missing', index: 0 }, signal),
    { ok: false, code: 'source-not-found' },
  )
  assert.deepEqual(
    await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'empty', index: 0 }, signal),
    { ok: false, code: 'source-empty' },
  )
  const failed = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'boom', index: 0 }, signal)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'source-read-failed')
  assert.match(failed.detail, /store failed/)

  const truncated = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'long', index: 0 }, signal)
  assert.equal(truncated.ok, true)
  assert.equal(truncated.value.truncated, true)
  assert.equal(CHANNEL, '/dsh-read-aloud')
})

test('pregenerateSource synthesizes all segments when enabled, skips cached ones, and respects language', async t => {
  const { ctx, spoken, specs, signal } = await setup(t, { fileSegmentChars: 40, synthesizeOnTurnEnd: true, language: 'en' })
  ctx.readAloud.registerSource('decisions', async ({ key }) => {
    if (key === 'd1:core') return { kind: 'markdown', text: 'First sentence is long enough.\n\nSecond sentence follows right after.' }
    return undefined
  })

  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'decisions', key: 'd1:core' })
  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'decisions', key: 'missing' })
  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'unknown', key: 'd1:core' })

  // Wait for background pre-generation to synthesize both segments.
  for (let i = 0; i < 50 && spoken.length < 2; i++) await new Promise(r => setTimeout(r, 10))
  await new Promise(r => setTimeout(r, 20))
  assert.equal(spoken.length, 2)
  assert.equal(specs[0].language, 'en')
  assert.equal(specs[1].language, 'en')

  // Playback hits cache without re-synthesizing.
  const p0 = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 0 }, signal)
  const p1 = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 1 }, signal)
  assert.equal(p0.ok && p0.value.regenerated, false)
  assert.equal(p1.ok && p1.value.regenerated, false)
  assert.equal(spoken.length, 2)

  // Calling pregenerateSource again is a cache hit (no extra TTS calls).
  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'decisions', key: 'd1:core' })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(spoken.length, 2)
})

test('pregenerateSource is a no-op when synthesizeOnTurnEnd is false', async t => {
  const { ctx, spoken } = await setup(t, { synthesizeOnTurnEnd: false })
  ctx.readAloud.registerSource('decisions', async () => ({ kind: 'plain', text: 'Never pregenerated.' }))
  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'decisions', key: 'd1:core' })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(spoken.length, 0)
})

test('supports labelled multi-part sources and shares content-addressed cache with single-option keys', async t => {
  const { ctx, spoken, signal } = await setup(t, { fileSegmentChars: 100, synthesizeOnTurnEnd: true })
  ctx.readAloud.registerSource('decisions', async ({ key }) => {
    if (key === 'd1:core') {
      return {
        kind: 'markdown',
        text: 'D1. Ship today?\n\nOption A. Ship now.\n\nOption B. Wait.',
        parts: [
          { label: 'intro', text: 'D1. Ship today?' },
          { label: 'option:A', text: 'Option A. Ship now.' },
          { label: 'option:B', text: 'Option B. Wait.' },
        ],
      }
    }
    if (key === 'd1:option:A') return { kind: 'markdown', text: 'Option A. Ship now.' }
    return undefined
  })

  ctx.readAloud.pregenerateSource({ sessionId: 's1', source: 'decisions', key: 'd1:core' })
  for (let i = 0; i < 50 && spoken.length < 3; i++) await new Promise(r => setTimeout(r, 10))
  await new Promise(r => setTimeout(r, 20))
  assert.equal(spoken.length, 3)

  const p0 = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 0 }, signal)
  const p1 = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 1 }, signal)
  const p2 = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:core', index: 2 }, signal)
  assert.equal(p0.ok && p0.value.label, 'intro')
  assert.equal(p1.ok && p1.value.label, 'option:A')
  assert.equal(p2.ok && p2.value.label, 'option:B')
  assert.equal(p0.ok && p0.value.count, 3)
  assert.equal(p1.ok && p1.value.regenerated, false)

  // Single-option key hits the exact same content-addressed cache entry without re-synthesizing.
  const optA = await ctx.readAloud.sourceAudio({ sessionId: 's1', source: 'decisions', key: 'd1:option:A', index: 0 }, signal)
  assert.equal(optA.ok && optA.value.regenerated, false)
  assert.equal(spoken.length, 3)
})
