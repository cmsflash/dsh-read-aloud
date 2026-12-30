import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { OpenAiTtsProvider, TtsRuntime } from '../lib/index.js'

const checkout = process.env.DSH_CHECKOUT
  ?? resolve(await realpath(new URL('../node_modules/@deepseek-ai/cordis', import.meta.url)), '../..')
const host = path => import(pathToFileURL(join(checkout, path)).href)
const { Context } = await host('vendor/cordis/lib/index.js')

async function setupRuntime(t, config) {
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(TtsRuntime, {
    model: 'mistral/voxtral-mini-tts-3-1',
    voice: 'voice_485',
    language: 'en',
    bitrate: 64000,
    maxChars: 1000,
    provider: 'litellm',
    fallbacks: [
      { model: 'minimax/speech-2.6-hd', voice: 'alloy' },
      { model: 'openai/gpt-4o-mini-tts', voice: 'alloy' },
    ],
    fallbackQuotaCooldownMs: 900_000,
    fallbackTransientCooldownMs: 60_000,
    ...config,
  })
  return ctx
}

test('uses primary target with its own voice and language when healthy', async t => {
  const ctx = await setupRuntime(t)
  const seen = []
  ctx.tts.registerProvider({
    id: 'litellm',
    available: () => true,
    synthesize: async spec => {
      seen.push(spec)
      return { data: Buffer.from(`audio:${spec.model}`), mediaType: 'audio/mpeg' }
    },
  })
  const audio = await ctx.tts.synthesize({ text: 'Hello' })
  assert.equal(Buffer.from(audio.data).toString(), 'audio:mistral/voxtral-mini-tts-3-1')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].voice, 'voice_485')
  assert.equal(seen[0].language, 'en')
})

test('falls back on HTTP 402 via OpenAiTtsProvider, cools down primary, and recovers after cooldown expires', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)

  const ctx = await setupRuntime(t)
  ctx.tts.registerProvider(new OpenAiTtsProvider({
    id: 'litellm',
    apiKey: 'test-key',
    baseURL: 'https://litellm.example/v1',
    timeoutMs: 5000,
  }))

  let mistralStatus = 402
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    if (body.model === 'mistral/voxtral-mini-tts-3-1' && mistralStatus !== 200) {
      return new Response('{"error":"billing_api_budget_exhausted"}', { status: mistralStatus })
    }
    return new Response(Buffer.from(`ok:${body.model}:${body.voice}:${body.language ?? ''}`), { status: 200 })
  })

  const r1 = await ctx.tts.synthesize({ text: 'First' })
  assert.equal(Buffer.from(r1.data).toString(), 'ok:minimax/speech-2.6-hd:alloy:')
  assert.deepEqual(bodies.map(b => b.model), ['mistral/voxtral-mini-tts-3-1', 'minimax/speech-2.6-hd'])
  assert.equal(bodies[0].voice, 'voice_485')
  assert.equal(bodies[0].language, 'en')
  assert.equal(bodies[1].voice, 'alloy')
  assert.equal('language' in bodies[1], false)

  now += 300_000
  const r2 = await ctx.tts.synthesize({ text: 'Second' })
  assert.equal(Buffer.from(r2.data).toString(), 'ok:minimax/speech-2.6-hd:alloy:')
  assert.deepEqual(bodies.map(b => b.model), [
    'mistral/voxtral-mini-tts-3-1',
    'minimax/speech-2.6-hd',
    'minimax/speech-2.6-hd',
  ])

  now += 600_001
  mistralStatus = 200
  const r3 = await ctx.tts.synthesize({ text: 'Third' })
  assert.equal(Buffer.from(r3.data).toString(), 'ok:mistral/voxtral-mini-tts-3-1:voice_485:en')
  assert.equal(bodies.at(-1).model, 'mistral/voxtral-mini-tts-3-1')
})

test('applies transient cooldown on 429/5xx/transport errors and no cooldown on 403 guardrail blocks', async t => {
  let now = 2_000_000
  t.mock.method(Date, 'now', () => now)

  const ctx = await setupRuntime(t)
  ctx.tts.registerProvider(new OpenAiTtsProvider({
    id: 'litellm',
    apiKey: 'test-key',
    baseURL: 'https://litellm.example/v1',
    timeoutMs: 5000,
  }))

  let mode = '403'
  const attempted = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    attempted.push(body.model)
    if (body.model === 'mistral/voxtral-mini-tts-3-1') {
      if (mode === '403') return new Response('guardrail_violation', { status: 403 })
      if (mode === '429') return new Response('rate_limited', { status: 429 })
      if (mode === 'net') throw new Error('ECONNRESET')
    }
    return new Response(Buffer.from(`ok:${body.model}`), { status: 200 })
  })

  const r403 = await ctx.tts.synthesize({ text: 'Guardrail' })
  assert.equal(Buffer.from(r403.data).toString(), 'ok:minimax/speech-2.6-hd')
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1', 'minimax/speech-2.6-hd'])

  mode = '429'
  attempted.length = 0
  const r429 = await ctx.tts.synthesize({ text: 'Burst' })
  assert.equal(Buffer.from(r429.data).toString(), 'ok:minimax/speech-2.6-hd')
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1', 'minimax/speech-2.6-hd'])

  now += 30_000
  attempted.length = 0
  await ctx.tts.synthesize({ text: 'During cooldown' })
  assert.deepEqual(attempted, ['minimax/speech-2.6-hd'])

  now += 31_000
  mode = 'net'
  attempted.length = 0
  await ctx.tts.synthesize({ text: 'Net fail' })
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1', 'minimax/speech-2.6-hd'])
})

test('does not fall back on 400 bad request or aborted signal, and retries cooled target only as last resort', async t => {
  let now = 3_000_000
  t.mock.method(Date, 'now', () => now)

  const ctx = await setupRuntime(t, {
    fallbacks: [{ model: 'minimax/speech-2.6-hd', voice: 'alloy' }],
  })
  ctx.tts.registerProvider(new OpenAiTtsProvider({
    id: 'litellm',
    apiKey: 'test-key',
    baseURL: 'https://litellm.example/v1',
    timeoutMs: 5000,
  }))

  let attempted = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    attempted.push(body.model)
    return new Response('bad request', { status: 400 })
  })
  await assert.rejects(() => ctx.tts.synthesize({ text: 'Bad' }), /returned 400/)
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1'])

  const controller = new AbortController()
  attempted = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    attempted.push(body.model)
    controller.abort()
    throw new Error('aborted')
  })
  await assert.rejects(() => ctx.tts.synthesize({ text: 'Abort' }, controller.signal))
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1'])

  let primaryRecovered = false
  attempted = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    attempted.push(body.model)
    if (body.model === 'mistral/voxtral-mini-tts-3-1') {
      return primaryRecovered
        ? new Response(Buffer.from('recovered'), { status: 200 })
        : new Response('quota', { status: 402 })
    }
    return new Response(Buffer.from('minimax-ok'), { status: 200 })
  })
  await ctx.tts.synthesize({ text: 'Cool primary' })
  assert.deepEqual(attempted, ['mistral/voxtral-mini-tts-3-1', 'minimax/speech-2.6-hd'])

  primaryRecovered = true
  attempted = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    attempted.push(body.model)
    if (body.model === 'minimax/speech-2.6-hd') return new Response('down', { status: 503 })
    return new Response(Buffer.from('primary-last-resort'), { status: 200 })
  })
  const recovered = await ctx.tts.synthesize({ text: 'Last resort' })
  assert.equal(Buffer.from(recovered.data).toString(), 'primary-last-resort')
  assert.deepEqual(attempted, ['minimax/speech-2.6-hd', 'mistral/voxtral-mini-tts-3-1'])
})

test('falls back across different configured providers when primary provider is unavailable', async t => {
  const ctx = await setupRuntime(t, {
    provider: 'litellm',
    fallbacks: [{ model: 'gpt-4o-mini-tts', voice: 'alloy', provider: 'openai' }],
  })
  ctx.tts.registerProvider({ id: 'litellm', available: () => false, synthesize: async () => { throw new Error('unused') } })
  ctx.tts.registerProvider({ id: 'openai', available: () => true, synthesize: async spec => ({ data: Buffer.from(`openai:${spec.model}`), mediaType: 'audio/mpeg' }) })
  const audio = await ctx.tts.synthesize({ text: 'Cross provider' })
  assert.equal(Buffer.from(audio.data).toString(), 'openai:gpt-4o-mini-tts')
})
