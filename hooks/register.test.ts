import { expect, test } from 'claude-code/testing'
import type { On, TurnStepChunk, TurnStepInput } from 'claude-code'
import type { Engine } from 'claude-code/testing'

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

/** Stands for the engine's stream: yields the given chunks beneath the plugin. */
function mockStep(on: On, chunks: TurnStepChunk[]) {
  on('turn.step', async function* (_$, _e, next) {
    let stop: Extract<TurnStepChunk, { kind: 'stop' }> | null = null
    for (const c of chunks) {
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
