import { expect, mock, test } from 'claude-code/testing'

const MINUTE = 60_000
const OPUS = 'claude-opus-5-5'
const SONNET = 'claude-sonnet-5-5'

// One request over a 120k prompt: warm reads it, cold writes it again.
const WARM = { input_tokens: 2_000, output_tokens: 500, cache_read_input_tokens: 110_000, cache_creation_input_tokens: 8_000 }
const COLD = { input_tokens: 2_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 118_000 }

const usageWith = (api: any) => ({
  startedAt: 0,
  rateLimits: [{ kind: 'five_hour', percentUsed: 40, resetsAt: new Date(3 * 3_600_000).toISOString() }],
  context: { tokens: 120_000, window: 200_000, percent: 60, breakdown: api ? { apiUsage: api } : undefined },
})

const BAND = { plugin: 'usage-mini', component: 'AbovePrompt', requestId: 'above', props: {} } as const

async function world($: any, on: any, answer: string | null = 'Cancel', seed?: Record<string, unknown>) {
  const clock = mock.clock(on, { now: 1_000_000 })
  // With a seed, the test keeps the store object, so it can read what is left at the end.
  const store: Record<string, unknown> = { ...seed }
  if (seed) {
    on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
    on('store.set', (_: any, e: any) => ((store[e.key] = e.value), { value: undefined }))
    on('store.delete', (_: any, e: any) => (delete store[e.key], { value: undefined }))
    on('store.keys', () => ({ value: Object.keys(store) }))
  } else mock.store(on)
  const logs: string[] = []
  const status: (string | undefined)[] = []
  const entered: string[] = []
  const questions: { text: string; labels: string[] }[] = []
  const seen: { model: string; effort?: string }[] = []
  const stepUsage: any[] = []
  const forks: any[] = []
  const filled: string[] = []
  let api: any = null
  on('session.usage', () => ({ value: usageWith(api) }))
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('prompt.fill', (_: any, e: any) => (filled.push(e.text), { isFilled: true }))
  on('prompt.submit', (_: any, e: any) => (entered.push(e.text), { text: e.text }))
  on('ui.log', (_: any, e: any) => (logs.push(e.text), { value: undefined }))
  on('ui.status', (_: any, e: any) => (status.push(e.text), { value: undefined }))
  on('classic.PreModelSwitch', () => ({}))
  on('classic.PostModelSwitch', () => ({}))
  on('tool.call', { tool: 'AskUserQuestion' }, (_: any, e: any) => {
    const q = e.questions[0]
    const labels = q.options.map((o: any) => o.label)
    questions.push({ text: q.question, labels })
    const pick = typeof answer === 'string' ? labels.find((l: string) => l.startsWith(answer)) ?? answer : null
    if (pick === null) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [q.question]: pick } } }
  })
  on('turn.step', async function* (_: any, e: any) {
    seen.push({ model: e.model, effort: e.effort })
    const u = stepUsage.shift() ?? null
    api = u ?? api
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: u }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: u }
  })
  on('model.fork', () => {
    const value = forks.length < 99 ? { isAnswered: true, text: 'warm', usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 0 } } : null
    forks.push(value)
    return { value }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  let turns = 0
  const step = async (u: any, opts: { model?: string; effort?: string; index?: number; turnId?: string } = {}) => {
    stepUsage.push({ ...u, model: opts.model ?? OPUS })
    const turnId = opts.turnId ?? `t${++turns}`
    for await (const c of $.turn.step({ turnId, index: opts.index ?? 0, model: opts.model ?? OPUS, effort: opts.effort, messageCount: 3 })) void c
    return turnId
  }
  const send = (text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  const run = (args: string) => $.command.run({ command: 'usage-mini', args } as any)
  return { clock, logs, status, entered, questions, seen, forks, filled, step, send, run, store }
}

const switchTo = (to: string, from = OPUS) => ({
  session_id: 's1',
  hook_event_name: 'PostModelSwitch',
  from_model: from,
  to_model: to,
  requested_model: to,
  source: 'command',
  context_tokens: 120_000,
  prompt_cache_warm: true,
  cache_ttl: '1h',
  estimated_cache_write_usd: 1.44,
  pricing: 'catalog',
})

test('session start removes cache entries of other sessions older than 30 days', async ($: any, on: any) => {
  const DAY = 24 * 60 * MINUTE
  const now = 1_000_000
  const w = await world($, on, 'Cancel', {
    'cache:old': { signature: 'a', at: now - 31 * DAY },
    'cache:new': { signature: 'b', at: now - 29 * DAY },
    'cache:bad': 'not an entry',
    'cache:s1': { signature: 'c', at: now - 60 * DAY },
    perMessageEffort: [OPUS],
  })
  // Kept: the 29-day entry, the current session's 60-day entry, and the effort key.
  expect(Object.keys(w.store).sort()).toEqual(['cache:new', 'cache:s1', 'perMessageEffort'])
})

test('/usage-mini test holds a warm send once', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  expect((await w.run('test')).text).toContain('Test armed')
  const r: any = await w.send('hello')
  expect(typeof r.drop).toBe('string')
  expect(w.questions[0].text).toContain('Test')
  expect(w.entered).toEqual([])
  // Used once: the next warm send goes through.
  const again: any = await w.send('hello')
  expect(again.drop).toBe(undefined)
})

test('a model switch makes the cache cold for the new model, and a switch back is warm', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  await w.clock.advance(2 * MINUTE)
  await $.classic.PostModelSwitch(switchTo(SONNET) as any)
  const r: any = await w.send('next')
  expect(typeof r.drop).toBe('string')
  expect(w.questions[0].text).toContain('changed the model')

  await $.classic.PostModelSwitch(switchTo(OPUS, SONNET) as any)
  const back: any = await w.send('next')
  expect(back.drop).toBe(undefined)
})

test('/model asks first while the cache is warm, and the send after a yes is not held again', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  const pre: any = await $.classic.PreModelSwitch({ ...switchTo(SONNET), hook_event_name: 'PreModelSwitch' } as any)
  expect(pre.permissionDecision).toBe('ask')
  expect(pre.permissionDecisionReason).toContain('$1.44')
  expect(pre.permissionDecisionReason).toContain('120k')
  await $.classic.PostModelSwitch(switchTo(SONNET) as any)
  const r: any = await w.send('next')
  expect(r.drop).toBe(undefined)
  expect(w.questions).toEqual([])
})

test('the receipt says what a cold send paid', async ($: any, on: any) => {
  const w = await world($, on, 'Send anyway')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  const r: any = await w.send('next')
  expect(r.drop).toBe(undefined)
  await w.step(COLD)
  expect(w.logs.some(l => l.includes('cold send paid: 118k'))).toBe(true)
  expect((await w.run('stats')).text).toContain('Rewrites of the whole conversation: 1 (118k tokens)')
})

test('a rewrite while the cache looked warm is reported', async ($: any, on: any) => {
  const w = await world($, on)
  await w.step(WARM)
  await w.clock.advance(5 * MINUTE)
  await w.step(COLD)
  expect(w.logs.some(l => l.includes('re-wrote 118k tokens to the cache while it was warm'))).toBe(true)
})

test('the cache time is when the request went out, not when the band saw the reply', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  await w.clock.advance(30 * MINUTE)
  await $.session.measure({ ...usageWith({ ...WARM, model: OPUS }), changed: ['context'] })
  await w.clock.advance(31 * MINUTE)
  const r: any = await w.send('next')
  expect(typeof r.drop).toBe('string')
})

test('an effort change on a warm cache asks, and "keep" holds the old level for the whole turn', async ($: any, on: any) => {
  const w = await world($, on, 'Keep high')
  await w.step(WARM, { effort: 'high' })
  const turn = await w.step(WARM, { effort: 'low' })
  await w.step(WARM, { effort: 'low', index: 1, turnId: turn })
  expect(w.questions[0].labels).toEqual(['Keep high for this turn', 'Use low (re-writes the cache)'])
  expect(w.seen.map(s => s.effort)).toEqual(['high', 'high', 'high'])
})

test('a new effort level that kept the cache is learned, and the mod stops asking on that model', async ($: any, on: any) => {
  const w = await world($, on, 'Use low')
  await w.step(WARM, { effort: 'high' })
  await w.step(WARM, { effort: 'low' })
  expect(w.logs.some(l => l.includes('kept the cache'))).toBe(true)
  await w.step(WARM, { effort: 'medium' })
  expect(w.questions.length).toBe(1)
  expect(w.seen.map(s => s.effort)).toEqual(['high', 'low', 'medium'])
})

test('keepwarm pings before the cache goes cold, and the send after the break is not held', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  expect((await w.run('keepwarm on')).text).toContain('Keepwarm on')
  await w.step(WARM)
  await w.clock.advance(49 * MINUTE)
  expect(w.forks.length).toBe(0)
  await w.clock.advance(2 * MINUTE)
  expect(w.forks.length).toBe(1)
  await w.clock.advance(20 * MINUTE)
  const r: any = await w.send('back from lunch')
  expect(r.drop).toBe(undefined)
  expect((await w.run('')).text).toContain('1 pings')
})

test('keepwarm stops after 3 pings per break at 1h', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.run('keepwarm on')
  await w.step(WARM)
  await w.clock.advance(5 * 60 * MINUTE)
  expect(w.forks.length).toBe(3)
})

test('stats count the cache tokens read and written', async ($: any, on: any) => {
  const w = await world($, on)
  await w.step(WARM)
  await w.step(WARM)
  const text = (await w.run('')).text
  expect(text).toContain('2 requests, 220k tokens read from the cache, 16k written')
  expect(text).toContain('Keepwarm: off')
})

test('the status display puts the state on the status line, with no band row', { options: { display: 'status' } } as any, async ($: any, on: any) => {
  const w = await world($, on)
  await w.step(WARM)
  expect(w.status.at(-1)).toContain('cache warm')
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
  expect(await ui.find({ type: 'Text', text: /ctx/ })).toBeFalsy()
  await ui.unmount()
})

test('the guardTokens option lets a smaller cold send through', { options: { guardTokens: 200_000 } } as any, async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  const r: any = await w.send('next')
  expect(r.drop).toBe(undefined)
})

test('a /compact that fails gives the /compact line back, and the band does not say "compacting"', async ($: any, on: any) => {
  // The engine's /compact runs the compaction inside the command. The test starts both by hand.
  let endCommand = () => {}
  on('command.run', { command: 'compact' }, () => new Promise(r => (endCommand = () => r({ text: 'Error during compaction' }))))
  // The summarizer gave back nothing: the engine skips the compaction with this reason.
  on('session.compact', () => ({ skip: 'summarization produced empty response' }))
  const w = await world($, on, 'Edit compact prompt')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  await w.send('next')
  await w.clock.advance(1_000)
  expect(w.filled.at(-1)?.startsWith('/compact ')).toBe(true)
  w.filled.length = 0

  const command = $.command.run({ command: 'compact', args: 'x' } as any)
  await w.clock.settle()
  await $.session.compact({ instructions: 'x', messages: [{ role: 'user', text: 'old', toolUses: [] }] } as any).catch(() => undefined)
  endCommand()
  await command
  await w.clock.settle()
  expect(w.logs.filter(l => l.includes('compaction failed'))).toEqual([
    'usage-mini: compaction failed (summarization produced empty response). Nothing was sent. Press Enter to try again, or type /usage-mini cancel.',
  ])
  expect(w.filled.at(-1)?.startsWith('/compact ')).toBe(true)
  expect(w.entered).toEqual([])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
  expect(await ui.find({ type: 'Text', text: /Compacting/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /Edit the \/compact prompt/ })).toBeTruthy()
  await ui.unmount()
})

test('a /compact whose summarizer throws gives the /compact line back', async ($: any, on: any) => {
  let endCommand = () => {}
  on('command.run', { command: 'compact' }, () => new Promise(r => (endCommand = () => r({ text: 'Error during compaction' }))))
  // The test kit skips a hook that throws, and then has no compaction to run: next() throws
  // "no implementation". That is the same path as a summarizer that throws in the engine.
  on('session.compact', () => {
    throw new Error('summarizer crashed')
  })
  const w = await world($, on, 'Edit compact prompt')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  await w.send('next')
  await w.clock.advance(1_000)
  w.filled.length = 0

  const command = $.command.run({ command: 'compact', args: 'x' } as any)
  await w.clock.settle()
  const thrown = await $.session
    .compact({ instructions: 'x', messages: [{ role: 'user', text: 'old', toolUses: [] }] } as any)
    .then(() => undefined, (err: unknown) => err)
  endCommand()
  await command
  await w.clock.settle()
  // The mod gives the error on: it does not swallow it.
  expect(String(thrown)).toContain('no implementation for session.compact')
  const failed = w.logs.filter(l => l.includes('compaction failed'))
  expect(failed.length).toBe(1)
  expect(failed[0]).toContain('no implementation for session.compact')
  expect(failed[0]).toContain('Nothing was sent.')
  expect(w.filled.at(-1)?.startsWith('/compact ')).toBe(true)
  expect(w.entered).toEqual([])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
  expect(await ui.find({ type: 'Text', text: /Compacting/ })).toBeFalsy()
  await ui.unmount()
})

test('a compaction logs a receipt: size before and after, and what the summarizer read from the cache', async ($: any, on: any) => {
  on('session.compact', () => ({
    messages: [{ role: 'user', text: 'summary', toolUses: [] }],
    tokensBefore: 180_000,
    tokensAfter: 12_000,
    usage: { input_tokens: 5_000, output_tokens: 3_000, cache_read_input_tokens: 170_000, cache_creation_input_tokens: 2_000 },
  }))
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  await $.session.compact({ instructions: 'x', messages: [{ role: 'user', text: 'old', toolUses: [] }] } as any)
  await w.clock.settle()
  expect(w.logs.filter(l => l.includes('compaction:'))).toEqual([
    'usage-mini: compaction: 180k to 12k tokens. summarizer: 170k read from the cache, 2k written, 5k uncached, 3k out.',
  ])
})

test('a /model switch the person refused does not let a later cold switch skip the guard', async ($: any, on: any) => {
  const w = await world($, on, 'Cancel')
  await w.step(WARM)
  const pre: any = await $.classic.PreModelSwitch({ ...switchTo(SONNET), hook_event_name: 'PreModelSwitch' } as any)
  expect(pre.permissionDecision).toBe('ask')
  // The person says no: no PostModelSwitch comes. Later, on a cold cache, /model asks nothing.
  await w.clock.advance(61 * MINUTE)
  const cold = { ...switchTo(SONNET), prompt_cache_warm: false }
  const again: any = await $.classic.PreModelSwitch({ ...cold, hook_event_name: 'PreModelSwitch' } as any)
  expect(again.permissionDecision).toBe(undefined)
  await $.classic.PostModelSwitch(cold as any)
  const r: any = await w.send('next')
  expect(typeof r.drop).toBe('string')
})

test('a /compact command that only queues a turn keeps the hold, and the compaction after it sends the prompt', async ($: any, on: any) => {
  // An SDK host: the command prints nothing and the compaction runs later, inside a turn.
  on('command.run', { command: 'compact' }, () => ({}))
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }] }))
  const w = await world($, on, 'Edit compact prompt')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  await w.send('next')
  await w.clock.advance(1_000)
  await $.command.run({ command: 'compact', args: 'x' } as any)
  await w.clock.settle()
  expect(w.logs.some(l => l.includes('compaction failed'))).toBe(false)
  await $.session.compact({ instructions: 'x', messages: [{ role: 'user', text: 'old', toolUses: [] }] } as any)
  await w.clock.settle()
  expect(w.entered).toEqual(['next'])
})

test('a "running" hold left by a lost /compact is shown as the /compact line, not "compacting"', async ($: any, on: any) => {
  on('command.run', { command: 'compact' }, () => ({ text: 'Error during compaction' }))
  const w = await world($, on, 'Edit compact prompt')
  await w.step(WARM)
  await w.clock.advance(61 * MINUTE)
  await w.send('next')
  await w.clock.advance(1_000)
  await $.command.run({ command: 'compact', args: 'x' } as any)
  await w.clock.settle()
  expect(w.logs.some(l => l.includes('compaction failed (the compaction did not start)'))).toBe(true)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as any)
  expect(await ui.find({ type: 'Text', text: /Compacting/ })).toBeFalsy()
  await ui.unmount()
})
