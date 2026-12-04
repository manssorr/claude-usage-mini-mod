import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelEffort, ModelUsage, Register, Timer } from 'claude-code'

import type { HoldWhy, Limit, Pending, Snapshot } from '../types'

const snapshot = atom({ plugin: 'usage-mini', key: 'snapshot' } as const, null)
const pending = atom({ plugin: 'usage-mini', key: 'pending' } as const, null)

const MINUTE = 60_000
// How long the prompt cache keeps a conversation warm after each request.
// The cacheTtl option sets it: 1h (ephemeral_1h, the default) or 5m.
const TTL_MS = { '1h': 60 * MINUTE, '5m': 5 * MINUTE } as const
let cacheTtlMs: number = TTL_MS['1h']

// The guard holds a prompt back only when a cold send would re-cache at least this many tokens.
// The guardTokens option sets it. 0 turns the guard off.
let guardMinTokens = 50_000
// Where the state shows: the band above the prompt, or the status line under it.
let display: 'band' | 'status' = 'band'

// A response that re-wrote at least this share of the last prompt re-cached the conversation.
const REWRITE_SHARE = 0.5
// A rewrite under this size is too small to report.
const RECEIPT_MIN_TOKENS = 20_000

// The /compact instructions the guard suggests: keep what the held prompt needs.
const compactPrompt = (next: string): string =>
  'Summarize this conversation for the next request below. ' +
  'Keep every decision, file path, command, error and open task that the request needs. ' +
  'Drop detail that it does not need.\n\n' +
  `Next request:\n"""\n${next.slice(0, 4000)}\n"""`

// The cache's age is only known when this mod saw the request go out.
// It keeps that time per session in $.store, so a reopened session still knows it.
type SavedCache = { signature: string; at: number }

// On a resume or fork, classic.SessionStart says how long ago the last response came.
// That gives the cache time when the store has none for this response.
let resumedAt: number | undefined
let resumedTokens: number | undefined
const cacheKey = (sessionId: string) => `cache:${sessionId}`
// A session that ends without a compaction keeps its entry. Entries older than this go at
// session start, so the store does not grow with each session.
const PRUNE_AFTER_MS = 30 * 24 * 60 * MINUTE

// Each model keeps its own cache entry. So does each effort level, on a model that takes
// effort as a setting of the whole request. The mod tracks the last main request,
// and the time of the last request per model, so a switch back inside the TTL stays warm.
type Req = { model: string; effort?: ModelEffort | number; at: number; tokens: number; signature: string }
let lastReq: Req | undefined
const modelAt = new Map<string, number>()
// The model the next request uses, after a /model switch. Undefined: the last request's model.
let currentModel: string | undefined
// The person said yes to the switch at the /model question. The send guard does not ask again.
let askedSwitch: string | undefined
let ackedSwitch: string | undefined

// Models where a new effort level kept the cache (effort per message). The mod learns this
// from a receipt and keeps it in $.store, so it does not ask about effort on them again.
const EFFORT_KEY = 'perMessageEffort'
let perMessageEffort = new Set<string>()
// The old effort level that the person kept for one turn.
let keepEffort: { turnId: string; effort: ModelEffort | number } | undefined
// A new effort level went out on a warm cache: the receipt tells if the cache held.
let effortProbe: { model: string; tokens: number } | undefined

// A send that the guard let through on a cold cache. The receipt says what it paid.
let coldSend: { tokens: number } | undefined

// Cache tokens this session: what the main thread read and wrote, and what keepwarm read.
const zeroStats = () => ({ requests: 0, read: 0, written: 0, coldWrites: 0, coldTokens: 0, pings: 0, pingRead: 0 })
let stats = zeroStats()

// /usage-mini test: the next send acts as if the cache were cold.
let testOnce = false

const PING_PROMPT =
  'Reply with the single word: warm. You have no tools. Answer at once, without thinking it over.'
// Keepwarm pings this long before the cache would go cold.
const pingAfterMs = () => (cacheTtlMs >= TTL_MS['1h'] ? 50 * MINUTE : 4 * MINUTE)
// Pings per break. A ping reads the cache, and a cold send writes it again.
// In the cache-tax price table, one 1h write costs as much as 40 cache reads on Opus 5.5
// ($8 vs $0.2 per MTok). The caps stay far under that: 3 pings (about 3 h) at 1h,
// 6 pings (about 25 min) at 5m.
const maxPings = () => (cacheTtlMs >= TTL_MS['1h'] ? 3 : 6)
let keepwarm = false
let pingTimer: Timer | undefined
let pingsThisBreak = 0
let pingFailed = false

const signatureOf = (u: ModelUsage) =>
  [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].join('/')
const promptOf = (u: ModelUsage) => u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens

// How warm the cache entry is that the next send reads: the current model's own.
// Undefined: the mod does not know (no request seen, or a compaction cleared it).
type Heat = { cold: true; why: 'time' | 'model' } | { cold: false; msLeft: number }
function heat(s: Snapshot): Heat | undefined {
  if (s.cache?.at === undefined) return undefined
  if (currentModel && lastReq && currentModel !== lastReq.model) {
    const at = modelAt.get(currentModel)
    if (at === undefined || s.now - at >= cacheTtlMs) return { cold: true, why: 'model' }
    return { cold: false, msLeft: cacheTtlMs - (s.now - at) }
  }
  const msLeft = cacheTtlMs - (s.now - s.cache.at)
  return msLeft > 0 ? { cold: false, msLeft } : { cold: true, why: 'time' }
}

// 63k, 301k, 1.2M
const tok = (n: number): string =>
  n >= 999_500 ? `${parseFloat((n / 1e6).toFixed(1))}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`

// Two largest units: 42m, 2h48m, 6d22h
const left = (ms: number): string => {
  const m = Math.max(0, Math.ceil(ms / MINUTE))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${m % 60}m` : `${m}m`
}

const tone = (pct: number) => (pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success')

// Ten-cell bar: ▰▰▰▱▱▱▱▱▱▱
const bar = (pct: number): string => {
  const on = Math.round(Math.min(100, Math.max(0, pct)) / 10)
  return '▰'.repeat(on) + '▱'.repeat(10 - on)
}

const LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d', spend_limit: '$' }

// The status line text: limits, context and cache in one line.
function statusText(s: Snapshot): string {
  const parts = s.limits.filter(l => LABEL[l.kind]).map(l => `${LABEL[l.kind]} ${Math.round(l.percentUsed)}%`)
  if (s.ctxTokens !== undefined) parts.push(`ctx ${tok(s.ctxTokens)} ${s.ctxPercent ?? 0}%`)
  const h = heat(s)
  parts.push(!h ? 'cache –' : h.cold ? (h.why === 'model' ? 'cache cold (new model)' : 'cache cold') : `cache warm ${left(h.msLeft)}`)
  if (keepwarm) parts.push('keepwarm on')
  return parts.join(' · ')
}

let statusCleared = false
async function showStatus($: EngineInterface) {
  if (display !== 'status') {
    // A reload from the status display to the band: the old status line goes away once.
    if (!statusCleared) {
      statusCleared = true
      $.ui.status(undefined)
    }
    return
  }
  const s = await read($, snapshot)
  $.ui.status(s ? statusText(s) : undefined)
}

async function refresh($: EngineInterface, isStart: boolean) {
  const usage = await $.session.usage({ breakdown: 'summary' })
  const now = await $.clock.now()
  const api = usage.context.breakdown?.apiUsage ?? null
  const sessionId = await $.session.id()
  const saved = isStart ? ((await $.store.get(cacheKey(sessionId)).catch(() => null)) as SavedCache | null) : null
  const before = isStart ? null : await read($, snapshot)
  let toSave: SavedCache | undefined

  await update($, snapshot, prev => {
    let cache: Snapshot['cache']
    if (api) {
      const signature = signatureOf(api)
      const promptTokens = promptOf(api)
      // The same response keeps its time. A request turn.step saw keeps the time it went out.
      // At load, the stored time is used when it is for this same response.
      const at =
        prev?.cache?.signature === signature
          ? prev.cache.at
          : lastReq?.signature === signature
            ? lastReq.at
            : isStart
              ? saved?.signature === signature
                ? saved.at
                : resumedAt
              : now
      if (at !== undefined && (!isStart || at === resumedAt)) toSave = { signature, at }
      cache = {
        signature,
        promptTokens,
        hitPercent: promptTokens > 0 ? Math.round((api.cache_read_input_tokens / promptTokens) * 100) : 0,
        at,
      }
    } else if (isStart && resumedAt !== undefined && resumedTokens) {
      // No usage from the API yet: the resumed transcript's own size stands in.
      cache = { signature: 'resume', promptTokens: resumedTokens, hitPercent: 0, at: resumedAt }
    } else cache = prev?.cache
    const limits: Limit[] = usage.rateLimits.map(l => ({
      kind: l.kind,
      percentUsed: l.percentUsed,
      resetsAt: l.resetsAt ? Date.parse(l.resetsAt) : undefined,
    }))
    return {
      now,
      limits,
      ctxTokens: usage.context.tokens,
      ctxWindow: usage.context.window,
      ctxPercent: usage.context.percent,
      cache,
    }
  })

  if (toSave) await $.store.set(cacheKey(sessionId), toSave).catch(() => undefined)

  // A context that drops to under half its size was compacted. This catches a compaction
  // that the session.compact hook did not see.
  const ctx = usage.context.tokens
  if (before?.ctxTokens !== undefined && ctx !== undefined && ctx < before.ctxTokens / 2) await afterCompaction($)
  await showStatus($)
}

// The time a main request went out is the cache time: the cache's TTL starts at each read.
// The first request of a turn reads the cached prefix, so its usage is the turn's receipt.
async function stamp($: EngineInterface, step: { index: number; model: string; effort?: ModelEffort | number }, u: ModelUsage, at: number) {
  const tokens = promptOf(u)
  const read_ = u.cache_read_input_tokens
  const written = u.cache_creation_input_tokens
  stats.requests++
  stats.read += read_
  stats.written += written

  const prev = lastReq
  if (step.index === 0 && prev && prev.tokens >= RECEIPT_MIN_TOKENS) {
    const rewrote = written >= REWRITE_SHARE * prev.tokens
    const kept = read_ >= REWRITE_SHARE * prev.tokens
    if (rewrote) {
      stats.coldWrites++
      stats.coldTokens += written
    }
    if (effortProbe && effortProbe.model === step.model) {
      if (kept) {
        perMessageEffort.add(step.model)
        await $.store.set(EFFORT_KEY, [...perMessageEffort]).catch(() => undefined)
        $.ui.log(`usage-mini: the new effort level kept the cache on ${step.model}. The mod will not ask about effort on this model again.`)
      } else if (rewrote) $.ui.log(`usage-mini: the new effort level re-wrote ${tok(written)} tokens to the cache.`)
    } else if (coldSend) {
      $.ui.log(
        rewrote
          ? `usage-mini: cold send paid: ${tok(written)} tokens written to the cache again.`
          : kept
            ? `usage-mini: the cache was still warm (${tok(read_)} tokens read). This send paid no rewrite.`
            : `usage-mini: cold send: ${tok(written)} tokens written, ${tok(read_)} read.`,
      )
    } else if (rewrote && at - prev.at < cacheTtlMs && prev.model === step.model) {
      // The guard saw a warm cache, but the request re-wrote it: the prompt prefix changed.
      $.ui.log(
        `usage-mini: this request re-wrote ${tok(written)} tokens to the cache while it was warm. ` +
          'Something before the conversation changed: the effort level, the tools (an MCP server or plugin), or the system prompt.',
      )
    }
  }
  if (step.index === 0) {
    coldSend = undefined
    effortProbe = undefined
  }

  const signature = signatureOf(u)
  lastReq = { model: step.model, effort: step.effort, at, tokens, signature }
  modelAt.set(step.model, at)
  currentModel = step.model
  ackedSwitch = undefined
  pingsThisBreak = 0
  pingFailed = false

  await update($, snapshot, s =>
    s
      ? {
          ...s,
          cache: { signature, promptTokens: tokens, hitPercent: tokens > 0 ? Math.round((read_ / tokens) * 100) : 0, at },
        }
      : s,
  )
  await $.store.set(cacheKey(await $.session.id()), { signature, at } satisfies SavedCache).catch(() => undefined)
  await showStatus($)
  await scheduleKeepwarm($)
}

// Keepwarm: one ping a little before the cache goes cold reads the prefix and renews its TTL.
async function scheduleKeepwarm($: EngineInterface) {
  pingTimer?.cancel()
  pingTimer = undefined
  const req = lastReq
  if (!keepwarm || !req || pingFailed || req.tokens < Math.max(guardMinTokens, RECEIPT_MIN_TOKENS)) return
  if (pingsThisBreak >= maxPings()) return
  const now = await $.clock.now()
  pingTimer = $.clock.after(Math.max(0, req.at + pingAfterMs() - now), () => {
    void ping($).catch(() => undefined)
  })
}

async function ping($: EngineInterface) {
  pingTimer = undefined
  const req = lastReq
  if (!keepwarm || !req) return
  const now = await $.clock.now()
  // Cold already: a ping would pay the full write. A newer request moved the clock: plan again.
  if (now - req.at >= cacheTtlMs) return
  if (now - req.at < pingAfterMs() - 1000) return scheduleKeepwarm($)
  // A fork repeats the last request's model. After a /model switch it would warm the old one.
  if (currentModel && currentModel !== req.model) return
  // A held prompt or a compaction is in progress: the person is about to send.
  if (await read($, pending)) return

  const reply = await $.model.fork({ prompt: PING_PROMPT }).catch((err: unknown) => ({
    isAnswered: false as const,
    reason: err instanceof Error ? err.message : String(err),
  }))
  // A main request went out while the ping was out. It owns the cache time now.
  if (lastReq !== req) return
  const u = 'usage' in reply ? (reply.usage as ModelUsage | null) : null
  if (u) {
    stats.pings++
    stats.pingRead += u.cache_read_input_tokens
  }
  const warm = !!u && u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  if (!warm) {
    pingFailed = true
    const why = reply.isAnswered ? 'it did not read the cache' : String((reply as { reason?: unknown }).reason ?? 'no reply')
    $.ui.log(`usage-mini keepwarm: the ping failed (${why}). No more pings until your next message.`)
    return
  }
  pingsThisBreak++
  lastReq = { ...req, at: now }
  modelAt.set(req.model, now)
  await update($, snapshot, s => (s?.cache ? { ...s, now, cache: { ...s.cache, at: now } } : s))
  await $.store.set(cacheKey(await $.session.id()), { signature: req.signature, at: now } satisfies SavedCache).catch(() => undefined)
  await showStatus($)
  await scheduleKeepwarm($)
}

// Removes cache entries of other sessions that are older than PRUNE_AFTER_MS, or not readable.
// The current session's entry stays: a resume needs it. Keys of other kinds stay too.
async function pruneOld($: EngineInterface) {
  const now = await $.clock.now()
  const own = cacheKey(await $.session.id())
  const keys = await $.store.keys().catch(() => [] as string[])
  for (const key of keys) {
    if (!key.startsWith('cache:') || key === own) continue
    const saved = (await $.store.get(key).catch(() => undefined)) as Partial<SavedCache> | undefined
    if (typeof saved?.at === 'number' && now - saved.at < PRUNE_AFTER_MS) continue
    await $.store.delete(key).catch(() => undefined)
  }
}

// A compaction replaces the context. The old cache entry no longer applies, and the next send
// writes only the short summary, so the guard holds nothing until a new reply sets the time again.
async function afterCompaction($: EngineInterface) {
  await update($, snapshot, s => (s?.cache ? { ...s, cache: { ...s.cache, at: undefined } } : s))
  await $.store.delete(cacheKey(await $.session.id())).catch(() => undefined)
  lastReq = undefined
  modelAt.clear()
  pingTimer?.cancel()
  pingTimer = undefined
  // The session.compact hook and the context-drop check can both arrive here for one compaction.
  // Only the call that clears a 'manual' or 'running' hold sends it, so the prompt goes out once.
  let claimed: Pending | null = null
  await update($, pending, p => (p?.phase === 'manual' || p?.phase === 'running' ? ((claimed = p), null) : p))
  if (claimed) await $.prompt.submit({ text: (claimed as Pending).text, asUser: true })
}

// True when the box holds only copies of the held text. The terminal puts a dropped prompt
// back in the box by itself, so the text can be there once, twice, or more.
const onlyHeld = (box: string | undefined, text: string): boolean =>
  !!text.trim() && !!box?.trim() && box.split(text.trim()).join('').trim() === ''

// Clears the held text from the box, but keeps a draft the person changed.
async function clearHeldFromBox($: EngineInterface, text: string) {
  const box = await $.prompt.read().catch(() => undefined)
  if (onlyHeld(box?.text, text)) await $.prompt.fill({ text: '' }).catch(() => undefined)
}

// Sends the held prompt as the person's own words, and clears the hold.
// isCold: the send goes onto a cold cache, so the receipt reports what it paid.
async function sendHeld($: EngineInterface, p: Pending, isCold: boolean) {
  await update($, pending, () => null)
  await clearHeldFromBox($, p.text)
  if (isCold && p.why !== 'test') coldSend = { tokens: p.tokens }
  await $.prompt.submit({ text: p.text, asUser: true })
}

// The terminal changes the box after a drop. Work on the box waits until the drop has landed.
const AFTER_DROP_MS = 300
function afterDrop($: EngineInterface, work: () => Promise<unknown>) {
  void (async () => {
    await $.clock.sleep(AFTER_DROP_MS).catch(() => undefined)
    await work()
  })().catch(() => undefined)
}

// True only while this module's own compaction call runs. A reload starts it at false,
// so a 'compacting' phase left from an earlier module is seen as stale.
let compacting = false

// Puts the /compact line in the box. The person presses Enter, and the session.compact
// hook sends the held prompt after the compaction.
async function manualCompact($: EngineInterface, p: Pending) {
  await update($, pending, () => ({ ...p, phase: 'manual' as const }))
  await $.prompt.fill({ text: `/compact ${compactPrompt(p.text)}` }).catch(() => undefined)
}

// True when a session.compact hook ran for the person's /compact command.
let compactSeen = false
// True only while the person's /compact command runs. A reload starts it at false,
// so a 'running' phase left from a failed or lost compaction is seen as stale.
let compactRunning = false

// A /compact for a held prompt failed or was skipped. The hold goes back to 'manual'
// and the /compact line goes back in the box, so the person can try again or cancel.
async function compactFailed($: EngineInterface, why: string) {
  let held: Pending | null = null
  await update($, pending, p => (p?.phase === 'running' ? ((held = p), { ...p, phase: 'manual' as const }) : p))
  if (!held) return
  await $.prompt.fill({ text: `/compact ${compactPrompt((held as Pending).text)}` }).catch(() => undefined)
  await Promise.resolve(
    $.ui.log(`usage-mini: compaction failed (${why}). Nothing was sent. Press Enter to try again, or type /usage-mini cancel.`),
  ).catch(() => undefined)
}

// What one compaction cost: the conversation's size before and after, and how much of
// the summarizer's input the prompt cache served. This shows if a compaction on a warm
// cache costs less than one on a cold cache. The engine gives no usage when it reused a summary.
function compactReceipt($: EngineInterface, r: { tokensBefore?: number; tokensAfter?: number; usage?: ModelUsage }) {
  const parts: string[] = []
  if (r.tokensBefore !== undefined && r.tokensAfter !== undefined) parts.push(`${tok(r.tokensBefore)} to ${tok(r.tokensAfter)} tokens`)
  const u = r.usage
  if (u) {
    parts.push(
      `summarizer: ${tok(u.cache_read_input_tokens)} read from the cache, ${tok(u.cache_creation_input_tokens)} written, ` +
        `${tok(u.input_tokens)} uncached, ${tok(u.output_tokens)} out`,
    )
  }
  if (parts.length === 0) return
  void Promise.resolve($.ui.log(`usage-mini: compaction: ${parts.join('. ')}.`)).catch(() => undefined)
}

// The desktop app and other SDK hosts cannot compact from a plugin call yet.
// After the first refusal, Compact & send goes straight to the /compact line.
let directCompact = true
const isHeadlessRefusal = (reason: string) => /headless|inside a turn/i.test(reason)

async function compactAndSend($: EngineInterface, p: Pending) {
  if (!directCompact) return manualCompact($, p)
  await update($, pending, () => ({ ...p, phase: 'compacting' as const }))
  let skip: string | undefined
  let failure: string | undefined
  compacting = true
  try {
    skip = (await $.session.compact({ instructions: compactPrompt(p.text) })).skip
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    compacting = false
  }
  // The person pressed Cancel while it ran: keep the compaction, send nothing.
  if ((await read($, pending)) === null) return
  // The call failed: the person's own /compact still works, so offer that line.
  if (failure !== undefined) {
    if (isHeadlessRefusal(failure)) directCompact = false
    $.ui.toast('Press Enter to compact. Your prompt sends after.')
    return manualCompact($, p)
  }
  if (skip !== undefined) {
    $.ui.toast(`Compaction skipped: ${skip}`)
    await update($, pending, () => ({ ...p, phase: 'idle' as const }))
    return
  }
  await sendHeld($, p, false)
}

// The held message, by why the guard held the prompt.
const heldText = (p: Pending): string =>
  p.why === 'model'
    ? `You changed the model. The new model has no cache for this conversation. Sending now writes ${tok(p.tokens)} tokens to the cache.`
    : p.why === 'test'
      ? `Test: the cache is treated as cold. A real cold send would write ${tok(p.tokens)} tokens to the cache.`
      : `Cache is cold. Sending now writes ${tok(p.tokens)} tokens to the cache again.`

// Decides if the guard holds this composer prompt. Returns the drop reason, or undefined to send it.
async function holdReason($: EngineInterface, e: { text: string; attachments?: readonly unknown[] }): Promise<string | undefined> {
  const held = await read($, pending)
  // A turn that starts while the compaction runs stops it. Nothing goes out until it ends.
  if (held?.phase === 'compacting' && !compacting) await update($, pending, () => ({ ...held, phase: 'idle' as const }))
  // A prompt with attachments goes through: dropping it would lose the images.
  else if (held?.phase === 'compacting' && !e.attachments?.length) {
    // The terminal puts a dropped prompt back by itself. A fill there makes a second copy.
    if (await bandIsReachable($)) await $.prompt.fill({ text: e.text }).catch(() => undefined)
    return 'Held: compaction is running. Your prompt is back in the box.'
  }
  // The same text sent again while held means "send anyway".
  if (held && held.text === e.text) {
    await update($, pending, () => null)
    if (held.why !== 'test') coldSend = { tokens: held.tokens }
    return undefined
  }

  const stored = await read($, snapshot)
  // The ticker updates 'now' once a minute. The guard uses the time of the send itself.
  const s = stored && { ...stored, now: await $.clock.now() }
  const tokens = s?.cache?.promptTokens ?? 0
  // A plugin's resend cannot carry pasted images, so a prompt with attachments is never held.
  if (e.attachments?.length) return undefined
  let why: HoldWhy | undefined
  if (testOnce) {
    testOnce = false
    why = 'test'
  } else {
    const h = s && heat(s)
    if (!h?.cold || guardMinTokens <= 0 || tokens < guardMinTokens) return undefined
    // The person said yes to this switch at the /model question.
    if (h.why === 'model' && ackedSwitch !== undefined && ackedSwitch === currentModel) return undefined
    why = h.why
  }

  await update($, pending, () => ({ text: e.text, tokens, phase: 'idle' as const, why }))
  if (await bandIsReachable($)) await $.prompt.fill({ text: e.text }).catch(() => undefined)
  return `Held: ${why === 'model' ? 'new model, no cache' : why === 'test' ? 'cache test' : 'cache cold'} (${tok(tokens)}). Pick an option above the prompt.`
}

// The band's Buttons take keys on the terminal only after ctrl+x tab or a fullscreen click,
// so a person there cannot reach them. On the terminal the guard asks in the engine's own
// dialog instead (arrow keys and Enter), as cache-tax does. One session can draw on a terminal
// and a phone at once, so the guard uses the band only when no terminal is attached.
// Unknown counts as the terminal, because the dialog works everywhere.
let startSurface: string | undefined
async function bandIsReachable($: EngineInterface): Promise<boolean> {
  const list = await $.session.surfaces().catch(() => [] as readonly string[])
  const all = list.length > 0 ? list : startSurface ? [startSurface] : []
  return all.length > 0 && all.every(x => x === 'desktop' || x === 'mobile')
}

const ASK = { compact: 'Compact & send', send: 'Send anyway', edit: 'Edit compact prompt', cancel: 'Cancel' } as const

// Asks what to do with a held prompt. Returns 'send' to send it now, or the drop reason.
async function askHeld($: EngineInterface, held: Pending): Promise<'send' | string> {
  const sid = await $.session.id()
  const answer = await $.ui
    .ask(`${heldText(held)} What do you want to do?`, {
      header: held.why === 'test' ? 'Cache test' : 'Cache cold',
      options: [ASK.compact, ASK.send, ASK.edit, ASK.cancel],
    })
    .catch(() => ASK.cancel)

  // A person can take minutes to answer. If /clear or a resume moved the session meanwhile,
  // the answer is for the old conversation: send nothing, and keep the text in the box.
  if ((await $.session.id()) !== sid) {
    await update($, pending, () => null)
    afterDrop($, () => putBack($, held.text))
    return 'Not sent: the conversation changed while the question was open. Your prompt is back in the box.'
  }

  if (answer === ASK.send) {
    await update($, pending, () => null)
    await clearHeldFromBox($, held.text)
    if (held.why !== 'test') coldSend = { tokens: held.tokens }
    return 'send'
  }
  if (answer === ASK.compact) {
    // After the drop: the compaction must start outside this hook, and the box is empty while it runs.
    afterDrop($, async () => {
      await clearHeldFromBox($, held.text)
      await compactAndSend($, held)
    })
    return 'Compacting first. Your prompt sends by itself after.'
  }
  if (answer === ASK.edit) {
    afterDrop($, () => manualCompact($, held))
    return 'Edit the /compact line in the box and press Enter. Your prompt sends after the compaction.'
  }
  await update($, pending, () => null)
  // Free text typed under "Other" becomes the new draft. Enter sends it, and the guard asks again.
  if (answer !== ASK.cancel && answer.trim()) {
    afterDrop($, () => $.prompt.fill({ text: answer }).catch(() => undefined))
    return 'Not sent. Your typed answer is in the box as the new prompt.'
  }
  // Cancel or Escape: the prompt stays in the box once, and nothing is sent.
  afterDrop($, () => putBack($, held.text))
  return 'Not sent. Your prompt is back in the box.'
}

// Puts the held text in the box once: over an empty box, or over copies of the same text.
async function putBack($: EngineInterface, text: string) {
  const box = await $.prompt.read().catch(() => undefined)
  if (!box?.text?.trim() || onlyHeld(box.text, text)) await $.prompt.fill({ text }).catch(() => undefined)
}

// Stops a held prompt from sending: the /usage-mini cancel command, and the band's Cancel button.
async function cancelHeld($: EngineInterface): Promise<boolean> {
  const held = await read($, pending)
  if (!held) return false
  await update($, pending, () => null)
  // The /compact line the guard put in the box goes, and the held text comes back.
  const box = await $.prompt.read().catch(() => undefined)
  if (!box?.text?.trim() || box.text.startsWith('/compact ') || onlyHeld(box.text, held.text))
    await $.prompt.fill({ text: held.text }).catch(() => undefined)
  return true
}

// The text of /usage-mini with no argument, or with "stats".
async function statsText($: EngineInterface): Promise<string> {
  const stored = await read($, snapshot)
  const s = stored && { ...stored, now: await $.clock.now() }
  const h = s && heat(s)
  const total = stats.read + stats.written
  const lines = [
    `Cache now: ${!h ? 'unknown (no request seen yet)' : h.cold ? (h.why === 'model' ? 'cold for the new model' : 'cold') : `warm, ${left(h.msLeft)} left`}` +
      (s?.cache ? `, next send ${h && !h.cold ? 'reads' : 'writes'} ${tok(s.cache.promptTokens)} tokens` : ''),
    `This session: ${stats.requests} requests, ${tok(stats.read)} tokens read from the cache, ${tok(stats.written)} written` +
      (total > 0 ? ` (${Math.round((stats.read / total) * 100)}% read)` : ''),
    `Rewrites of the whole conversation: ${stats.coldWrites} (${tok(stats.coldTokens)} tokens)`,
    `Keepwarm: ${keepwarm ? 'on' : 'off'}, ${stats.pings} pings (${tok(stats.pingRead)} tokens read)` +
      (keepwarm && pingTimer ? ', next ping before the cache goes cold' : ''),
    `Guard: holds a cold send of ${guardMinTokens > 0 ? `${tok(guardMinTokens)} tokens or more` : 'nothing (off)'}, cache life ${cacheTtlMs >= TTL_MS['1h'] ? '1h' : '5m'}`,
    'Commands: /usage-mini cancel · test · stats · keepwarm on|off',
  ]
  return lines.join('\n')
}

// Ring fills. These hex values read on both light and dark backgrounds.
const HEX = { success: '#3fb950', warning: '#d29922', error: '#f85149', warm: '#58a6ff', cold: '#8b949e' } as const

// A 16px donut: a grey track and a coloured arc from 12 o'clock, clockwise.
const ring = (pct: number, color: string): string => {
  const r = 6
  const c = 2 * Math.PI * r
  const fill = (Math.min(100, Math.max(0, pct)) / 100) * c
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">` +
    `<circle cx="8" cy="8" r="${r}" fill="none" stroke="#8b949e" stroke-opacity="0.3" stroke-width="2.5"/>` +
    `<circle cx="8" cy="8" r="${r}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" ` +
    `stroke-dasharray="${fill.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/>` +
    `</svg>`
  )
}

export const register: Register = (on, options) => {
  let ticker: Timer | undefined
  cacheTtlMs = options.cacheTtl === '5m' ? TTL_MS['5m'] : TTL_MS['1h']
  const threshold = Number(options.guardTokens)
  guardMinTokens =
    options.guardTokens === undefined || options.guardTokens === null || options.guardTokens === '' || !Number.isFinite(threshold) || threshold < 0 ? 50_000 : threshold
  display = options.display === 'status' ? 'status' : 'band'
  keepwarm = options.keepwarm === 'on'
  // A reload runs register again. The request history starts over with it.
  pingTimer?.cancel()
  pingTimer = undefined
  lastReq = undefined
  modelAt.clear()
  currentModel = askedSwitch = ackedSwitch = undefined
  keepEffort = undefined
  effortProbe = undefined
  coldSend = undefined
  testOnce = false
  stats = zeroStats()
  compactSeen = compactRunning = statusCleared = pingFailed = false
  pingsThisBreak = 0

  // Resume or fork: the cache time comes from the age of the last response.
  on('classic.SessionStart', async ($, e, next) => {
    if ((e.source === 'resume' || e.source === 'fork') && typeof e.seconds_since_last_response === 'number') {
      resumedAt = (await $.clock.now()) - e.seconds_since_last_response * 1000
      resumedTokens = e.context_tokens
      await refresh($, true).catch(() => undefined)
    }
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    startSurface = e.surface ?? undefined
    await $.command
      .register({ name: 'usage-mini', description: 'usage-mini: cache stats, or cancel · test · keepwarm on|off' })
      .catch(() => undefined)
    const learned = await $.store.get(EFFORT_KEY).catch(() => undefined)
    if (Array.isArray(learned)) perMessageEffort = new Set(learned.filter((x): x is string => typeof x === 'string'))
    await refresh($, true)
    await pruneOld($).catch(() => undefined)
    ticker?.cancel()
    ticker = $.clock.every(MINUTE, async () => {
      const now = await $.clock.now()
      await update($, snapshot, s => (s ? { ...s, now } : s))
      await showStatus($)
    })
    return next(e)
  })

  on('command.run', { command: 'usage-mini' }, async ($, e) => {
    const words = (e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const [verb, arg] = words
    if (verb === 'cancel')
      return { text: (await cancelHeld($)) ? 'Held prompt cancelled. It is back in the box.' : 'No prompt is held.' }
    if (verb === 'test') {
      testOnce = true
      return { text: 'Test armed: the next prompt you send is held as if the cache were cold. Nothing is sent until you pick.' }
    }
    if (verb === 'keepwarm' && (arg === 'on' || arg === 'off')) {
      keepwarm = arg === 'on'
      pingFailed = false
      if (keepwarm) await scheduleKeepwarm($)
      else {
        pingTimer?.cancel()
        pingTimer = undefined
      }
      await showStatus($)
      return {
        text: keepwarm
          ? `Keepwarm on: a ping goes out ${left(cacheTtlMs - pingAfterMs())} before the cache goes cold, up to ${maxPings()} per break. Each ping reads the cache and costs tokens.`
          : 'Keepwarm off.',
      }
    }
    if (verb === undefined || verb === 'stats') return { text: await statsText($) }
    return { text: 'Usage: /usage-mini [stats | cancel | test | keepwarm on|off]' }
  })

  on('session.measure', async ($, e, next) => {
    await refresh($, false)
    return next(e)
  })

  // Each main request: its time is the cache time, and the first request of a turn is the receipt.
  // When the effort level changed on a warm cache, the person picks the level for this turn.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    let step = e
    if (keepEffort && keepEffort.turnId === e.turnId) step = { ...e, effort: keepEffort.effort }
    else if (e.index === 0) {
      keepEffort = undefined
      const prev = lastReq
      const now = await $.clock.now()
      if (
        prev &&
        prev.model === e.model &&
        prev.effort !== undefined &&
        e.effort !== undefined &&
        prev.effort !== e.effort &&
        !perMessageEffort.has(e.model) &&
        guardMinTokens > 0 &&
        prev.tokens >= guardMinTokens &&
        now - prev.at < cacheTtlMs
      ) {
        const keep = `Keep ${prev.effort} for this turn`
        const use = `Use ${e.effort} (re-writes the cache)`
        const answer = await $.ui
          .ask(
            `The effort level changed from ${prev.effort} to ${e.effort}. On this model a new level can write the whole conversation (${tok(prev.tokens)} tokens) to the cache again. Which level for this turn?`,
            { header: 'Effort', options: [keep, use] },
          )
          .catch(() => use)
        if (answer === keep) {
          keepEffort = { turnId: e.turnId, effort: prev.effort }
          step = { ...e, effort: prev.effort }
        } else effortProbe = { model: e.model, tokens: prev.tokens }
      }
    }
    const at = await $.clock.now()
    const result = yield* next(step)
    if (result.usage) await stamp($, step, result.usage, at).catch(() => undefined)
    return result
  })

  // /model: the new model has no cache for this conversation. Ask first, with the engine's own estimate.
  on('classic.PreModelSwitch', async ($, e, next) => {
    // A switch the person refused gets no PostModelSwitch, so the last question ends here.
    askedSwitch = undefined
    const result = await next(e)
    const interactive = e.source === 'command' || e.source === 'picker'
    if (
      !interactive ||
      result.permissionDecision === 'deny' ||
      !e.prompt_cache_warm ||
      guardMinTokens <= 0 ||
      e.context_tokens < guardMinTokens ||
      (await $.clock.now()) - (modelAt.get(e.to_model) ?? -Infinity) < cacheTtlMs
    )
      return result
    askedSwitch = e.to_model
    const usd = e.estimated_cache_write_usd > 0 ? ` (about $${e.estimated_cache_write_usd.toFixed(2)})` : ''
    return {
      ...result,
      permissionDecision: 'ask',
      permissionDecisionReason:
        `usage-mini: the cache is warm. ${e.to_model} has no cache for this conversation, ` +
        `so the next send writes ${tok(e.context_tokens)} tokens to the cache${usd}. Switch anyway?`,
    }
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    currentModel = e.to_model
    ackedSwitch = askedSwitch === e.to_model ? e.to_model : undefined
    askedSwitch = undefined
    // A keepwarm ping would warm the old model, so none goes out until the next request.
    pingTimer?.cancel()
    pingTimer = undefined
    const now = await $.clock.now()
    await update($, snapshot, s => (s ? { ...s, now } : s))
    await showStatus($)
    return next(e)
  })

  // The guard: a large prompt send onto a cold cache is held back, and the band offers to compact first.
  // An error in the guard lets the prompt through: a broken guard must never eat a prompt.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind !== 'composer' || e.command) return next(e)
    const drop = await holdReason($, e).catch(() => undefined)
    if (drop === undefined) return next(e)
    // A new cold hold on the terminal: ask in the dialog, not the unreachable band.
    const held = await read($, pending).catch(() => null)
    if (!(await bandIsReachable($)) && held?.phase === 'idle' && held.text === e.text) {
      const choice = await askHeld($, held)
      return choice === 'send' ? next(e) : { drop: choice }
    }
    return { drop }
  })

  // The person sent the suggested /compact line: the band stops asking for it.
  // The send itself waits for the compaction signal below, not for this command to return.
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    await update($, pending, p => (p?.phase === 'manual' ? { ...p, phase: 'running' as const } : p)).catch(() => undefined)
    compactSeen = false
    compactRunning = true
    let result: Awaited<ReturnType<typeof next>> | undefined
    try {
      result = await next(e)
      return result
    } finally {
      // When a compaction started, the session.compact hook below ends the 'running' phase.
      // No compaction yet: a command that printed text (or threw) ran to its end, so it failed.
      // A command with no text queued a prompt for a turn (an SDK host): the compaction can
      // still come. The hold stays 'running' for it, and the band shows the /compact line.
      if (!compactSeen) {
        compactRunning = false
        if (result === undefined || result.text !== undefined) await compactFailed($, 'the compaction did not start')
      }
    }
  })

  // After the person runs the suggested /compact, the held prompt goes out by itself.
  // A failed or skipped compaction gives the /compact line back, so the hold does not stay stuck.
  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'precompute' || e.agentId) return next(e)
    compactSeen = true
    compactRunning = true
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (err) {
      compactRunning = false
      await compactFailed($, err instanceof Error ? err.message : String(err))
      throw err
    }
    compactRunning = false
    if (result.skip === undefined) {
      compactReceipt($, result)
      void afterCompaction($).catch(() => undefined)
    } else await compactFailed($, result.skip)
    return result
  })

  on('session.end', async ($, e, next) => {
    await update($, pending, () => null)
    pingTimer?.cancel()
    pingTimer = undefined
    lastReq = undefined
    modelAt.clear()
    currentModel = undefined
    coldSend = undefined
    effortProbe = undefined
    keepEffort = undefined
    // The next session has its own cache: the band does not carry this one's time or size.
    await update($, snapshot, () => null)
    if (e.reason === 'clear') {
      stats = zeroStats()
    } else {
      ticker?.cancel()
      ticker = undefined
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snapshot)
    if (e.props.hasSurvey || s === null) return next(e)

    const held = await read($, pending)
    if (held) {
      // A 'compacting' phase with no call in flight is stale (a reload or a failed call).
      // A 'running' phase with no /compact in flight is stale too: the /compact line is the way back.
      const phase =
        held.phase === 'compacting' && !compacting ? 'idle' : held.phase === 'running' && !compactRunning ? 'manual' : held.phase
      const { Box, Text, Button } = $.ui.resolve(e)
      const preview = held.text.length > 60 ? `${held.text.slice(0, 60)}…` : held.text
      const message =
        phase === 'compacting' || phase === 'running'
          ? 'Compacting with your next prompt in mind… it sends by itself when done.'
          : phase === 'manual'
            ? 'Edit the /compact prompt in the box and send it. Your held prompt goes out after the compaction.'
            : `${heldText(held)} Held: "${preview}"`
      // The terminal cannot reach the band's Buttons: it shows the keyboard way instead.
      if (e.surface === 'terminal') {
        const hint =
          phase === 'idle'
            ? 'Press Enter on the same text to send it anyway, or type /usage-mini cancel.'
            : phase === 'manual'
              ? 'Type /usage-mini cancel to keep your prompt and drop the /compact line.'
              : "Type /usage-mini cancel so it does not send after."
        return (
          <Box flexDirection="column" paddingX="sm">
            <Text color={phase === 'idle' ? 'warning' : undefined} weight="semibold">{`⚠ ${message}`}</Text>
            <Text dimColor>{hint}</Text>
          </Box>
        )
      }
      return (
        <Box flexDirection="column" gap="xs" paddingX="sm">
          <Text color={phase === 'idle' ? 'warning' : undefined} weight="semibold">{`⚠ ${message}`}</Text>
          <Box flexDirection="row" alignItems="center" gap="sm">
            {phase === 'idle'
              ? [
                  <Button key="compact" variant="primary" onPress={() => void compactAndSend($, held)}>
                    Compact & send
                  </Button>,
                  <Button
                    key="edit"
                    onPress={() => void manualCompact($, held)}
                  >
                    Edit compact prompt
                  </Button>,
                  <Button key="send" onPress={() => void sendHeld($, held, true)}>
                    Send anyway
                  </Button>,
                ]
              : null}
            <Button
              key="cancel"
              role="dismiss"
              onPress={() => void cancelHeld($)}
            >
              {phase === 'compacting' || phase === 'running' ? "Don't send after" : 'Cancel'}
            </Button>
          </Box>
        </Box>
      )
    }

    // The status display shows the state on the status line, with no row here.
    if (display === 'status') return next(e)

    const heatNow = heat(s)
    if (e.surface === 'desktop' || e.surface === 'mobile') {
      const { Box, Text, Svg } = $.ui.resolve(e)

      // One metric: a small ring, a bold label, the value and a dim detail.
      const item = (key: string, ring: string, alt: string, label: string, value: string, detail?: string) => (
        <Box key={key} flexDirection="row" alignItems="center" gap="xs">
          <Svg source={ring} alt={alt} width={14} height={14} />
          <Text size="footnote" weight="semibold">{label}</Text>
          <Text size="footnote" tabular>{value}</Text>
          {detail ? <Text size="footnote" dimColor>{detail}</Text> : null}
        </Box>
      )

      const limits = s.limits.filter(l => LABEL[l.kind])
      const row1 =
        limits.length === 0
          ? [<Text key="none" size="footnote" dimColor>Limits: waiting for a reply</Text>]
          : limits.map(l =>
              item(
                l.kind,
                ring(l.percentUsed, HEX[tone(l.percentUsed)]),
                `${LABEL[l.kind]} limit ${Math.round(l.percentUsed)}% used`,
                LABEL[l.kind] ?? l.kind,
                `${Math.round(l.percentUsed)}%`,
                l.resetsAt ? `resets in ${left(l.resetsAt - s.now)}` : undefined,
              ),
            )

      const ctxPct = s.ctxPercent ?? 0
      const row2 = [
        item(
          'ctx',
          ring(ctxPct, HEX[tone(ctxPct)]),
          `Context ${ctxPct}% full`,
          'Context',
          s.ctxTokens === undefined ? '–' : `${ctxPct}%`,
          s.ctxTokens === undefined ? undefined : `${tok(s.ctxTokens)} / ${tok(s.ctxWindow)}`,
        ),
      ]
      if (!s.cache || !heatNow) {
        row2.push(item('cache', ring(0, HEX.cold), 'Cache unknown', 'Cache', '–', 'waiting for a reply'))
      } else {
        const msLeft = heatNow.cold ? 0 : heatNow.msLeft
        const coldText = heatNow.cold && heatNow.why === 'model' ? 'cold (new model)' : 'cold'
        row2.push(
          item(
            'cache',
            ring((msLeft / cacheTtlMs) * 100, heatNow.cold ? HEX.cold : HEX.warm),
            heatNow.cold ? `Cache ${coldText}` : `Cache warm, ${left(msLeft)} left`,
            'Cache',
            heatNow.cold ? coldText : `${left(msLeft)} left`,
            `${s.cache.hitPercent}% hit · next ${heatNow.cold ? 're-caches' : 'reuses'} ${tok(s.cache.promptTokens)}${keepwarm ? ' · keepwarm' : ''}`,
          ),
        )
      }

      return (
        <Box flexDirection="column" gap="xs" paddingX="sm">
          <Box flexDirection="row" alignItems="center" gap="lg">{row1}</Box>
          <Box flexDirection="row" alignItems="center" gap="lg">{row2}</Box>
        </Box>
      )
    }

    const { Box, Text } = $.ui.resolve(e)
    const dot = (key: string) => <Text key={key} dimColor>{'  ·  '}</Text>

    // Line 1: rate-limit windows.
    const limits = s.limits.filter(l => LABEL[l.kind])
    const line1 =
      limits.length === 0
        ? [<Text key="none" dimColor>limits: waiting for a reply</Text>]
        : limits.flatMap((l, i) => {
            const parts = [
              <Text key={`${l.kind}-l`} dimColor>{`${LABEL[l.kind]} `}</Text>,
              <Text key={`${l.kind}-b`} color={tone(l.percentUsed)}>{`${bar(l.percentUsed)} ${Math.round(l.percentUsed)}%`}</Text>,
              <Text key={`${l.kind}-r`} dimColor>{l.resetsAt ? ` ↻${left(l.resetsAt - s.now)}` : ''}</Text>,
            ]
            return i === 0 ? parts : [dot(`${l.kind}-s`), ...parts]
          })

    // Line 2: context fill and prompt cache.
    const ctxPct = s.ctxPercent ?? 0
    const line2 = [
      <Text key="ctx-l" dimColor>ctx </Text>,
      <Text key="ctx-v" color={s.ctxTokens === undefined ? undefined : tone(ctxPct)}>
        {s.ctxTokens === undefined ? '–' : `${tok(s.ctxTokens)}/${tok(s.ctxWindow)} ${ctxPct}%`}
      </Text>,
      dot('sep'),
      <Text key="cache-l" dimColor>cache </Text>,
    ]

    if (!s.cache || !heatNow) {
      line2.push(<Text key="cache-w" dimColor>– waiting for a reply</Text>)
    } else {
      line2.push(
        <Text key="cache-s" color={heatNow.cold ? 'error' : 'success'}>
          {heatNow.cold ? (heatNow.why === 'model' ? '● cold (new model)' : '● cold') : `● warm ${left(heatNow.msLeft)}`}
        </Text>,
        <Text key="cache-d" dimColor>
          {` · hit ${s.cache.hitPercent}% · next ${heatNow.cold ? 're-caches' : 'reuses'} ${tok(s.cache.promptTokens)}${keepwarm ? ' · keepwarm' : ''}`}
        </Text>,
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">{line1}</Box>
        <Box flexDirection="row">{line2}</Box>
      </Box>
    )
  })
}
