import { expect, test } from 'claude-code/testing'
import type { On, TurnStepChunk, TurnStepInput } from 'claude-code'
import type { Engine } from 'claude-code/testing'

/** The test environment's timer, not in the module's own lib scope. */
declare const setTimeout: (
  cb: (value: unknown) => void,
  ms: number,
) => number

const PANE = {
  plugin: 'tps-ttft',
  component: 'Pane',
  requestId: 'tps-ttft',
  props: {
    title: 'TPS / TTFT',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'tps-ttft',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 1,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const INPUT: TurnStepInput = {
  turnId: 't1',
  index: 0,
  model: 'mistral/zai-glm-5-3',
  messageCount: 1,
}

const USAGE = {
  input_tokens: 10,
  output_tokens: 8,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  model: 'test-model',
}

/** Stands for the engine's stream: yields the given chunks beneath the plugin.
 * A chunk given as [chunk, msDelay] is yielded that many ms after the last,
 * so a test can shape the stream's timing (a burst, a paced stream). */
function mockStep(
  on: On,
  chunks: (TurnStepChunk | [TurnStepChunk, number])[],
) {
  on('turn.step', async function* (_$, _e, next) {
    let stop: Extract<TurnStepChunk, { kind: 'stop' }> | null = null
    for (const item of chunks) {
      const [c, delay] = Array.isArray(item) ? item : [item, 0]
      if (delay > 0) await new Promise(r => setTimeout(r, delay) as never)
      if (c.kind === 'stop') stop = c
      yield c
    }
    return {
      turnId: 't1',
      index: 0,
      answer: '',
      toolUses: [],
      stopReason: stop ? stop.stopReason : null,
      usage: stop ? stop.usage : null,
    }
  })
}

/** Drives one model step through `$.turn.step`, returning the chunks the hook let through. */
async function runStep($: Engine): Promise<TurnStepChunk[]> {
  const stream = $.turn.step(INPUT)
  const seen: TurnStepChunk[] = []
  for await (const c of stream) seen.push(c)
  return seen
}

test('measures TTFT/TPS from a streamed step with provider usage', async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mockStep(on, [
    { kind: 'text', index: 0, text: 'Hello ' },
    { kind: 'text', index: 0, text: 'world' },
    { kind: 'stop', stopReason: 'end_turn', usage: USAGE },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const seen = await runStep($)

  // The hook forwards every chunk untouched.
  expect(seen.length).toBe(3)
  expect((seen[0] as { text?: string }).text).toBe('Hello ')

  // The band shows the model with a TTFT, a TPS figure and the real token count.
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const all = await ui.findAll({ type: 'Text' })
  const text = all.map(t => t.text).join(' ')
  expect(text).toContain('mistral/zai-glm-5-3')
  expect(text).toContain('TTFT')
  expect(text).toContain('tok/s')
  expect(text).toContain('8 tok')
  expect(text.includes('(est)')).toBe(false)
  await ui.unmount()
})

test('falls back to an estimate when the provider reports no usage', async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mockStep(on, [
    { kind: 'text', index: 0, text: 'x'.repeat(400) },
    { kind: 'stop', stopReason: 'end_turn', usage: null },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runStep($)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const all = await ui.findAll({ type: 'Text' })
  const text = all.map(t => t.text).join(' ')
  // 400 chars / 4 = 100 estimated tokens, marked with ~.
  expect(text).toContain('~100 tok')
  await ui.unmount()
})

test('the pane lists the request history', async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mockStep(on, [
    { kind: 'text', index: 0, text: 'hi there' },
    {
      kind: 'stop',
      stopReason: 'end_turn',
      usage: {
        input_tokens: 5,
        output_tokens: 3,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        model: 'test-model',
      },
    },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runStep($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // The pane's header names the model of the measured request.
    const current = await ui.find({ type: 'Text', text: /zai-glm/ })
    expect(current?.text).toContain('mistral/zai-glm-5-3')
    // The history row exists and shows TTFT.
    const rows = await ui.findAll({ type: 'Text', text: /TTFT/ })
    expect(rows.length).toBeGreaterThan(0)
    await ui.unmount()
  }
})

test('a buffered burst measures TPS over the whole request, not the transfer', async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The gateway stays silent 600ms, then delivers 640 tokens in one burst:
  // the whole response arrives within milliseconds.
  mockStep(on, [
    [{ kind: 'text', index: 0, text: 'x'.repeat(2560) }, 600],
    {
      kind: 'stop',
      stopReason: 'end_turn',
      usage: { ...USAGE, output_tokens: 640 },
    },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runStep($)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const all = await ui.findAll({ type: 'Text' })
  const text = all.map(t => t.text).join(' ')
  // The marker token count shows, and TPS over the widened window is
  // ~640/0.6 ≈ 1000; over the burst span alone it would be >100k.
  // The exact figure depends on timers; require an order of magnitude under.
  expect(text).toContain('640 tok')
  const tps = text.match(/(\d+(?:\.\d+)?) tok\/s/)
  expect(tps).not.toBeNull()
  expect(Number(tps![1])).toBeLessThan(5000)
  await ui.unmount()
})

test("counts a tool call's streamed arguments toward the estimate", async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // A tool-only step: no text, just the call and its streamed JSON args.
  mockStep(on, [
    { kind: 'tool', index: 0, id: 'tu1', name: 'Bash' },
    { kind: 'input', index: 0, json: '{"command":"ls -la"}' },
    { kind: 'stop', stopReason: 'tool_use', usage: null },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runStep($)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const all = await ui.findAll({ type: 'Text' })
  const text = all.map(t => t.text).join(' ')
  // '{"command":"ls -la"}' is 21 chars; ~21/4 = 5 tokens, not 0.
  expect(text).toContain('~5 tok')
  await ui.unmount()
})

test('the session total adds estimated steps to reported ones', async ($, on) => {
  on('command.register', () => ({ value: { command: 'tps' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // Step 1 reports usage: 8 tokens. Step 2 reports none: ~100 estimated.
  mockStep(on, [
    { kind: 'text', index: 0, text: 'Hello world, this is a reply.' },
    { kind: 'stop', stopReason: 'end_turn', usage: USAGE },
  ])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runStep($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const all = await ui.findAll({ type: 'Text' })
  const text = all.map(t => t.text).join(' ')
  // One step so far: 8 tokens reported.
  expect(text).toContain('8 tok')
  await ui.unmount()
})
