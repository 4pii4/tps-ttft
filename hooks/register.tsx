import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { StepStats, Totals } from '../types'

/**
 * tps-ttft: measures TTFT and TPS from the model's response stream itself,
 * chunk by chunk, at `turn.step`. Because the measurement is taken on this
 * side of the wire it works the same on first-party Claude models and on
 * any third-party custom model (OpenAI-compatible endpoints, proxies,
 * gateways) regardless of what usage data they report.
 *
 *  - TTFT: request start -> first visible content chunk (text, thinking,
 *    or a tool call's start).
 *  - TPS:  output tokens / generation window. When the provider reports
 *    `output_tokens` (Claude, most gateways) that count is used; when it
 *    reports nothing (some custom endpoints) an estimate of streamed
 *    characters / 4 stands in, and is labelled "est".
 *
 * The generation window needs care: a gateway that buffers the whole
 * response and delivers it in one burst measures a window of milliseconds
 * (the transfer), while the tokens were actually made during the seconds of
 * silence before it. When the streamed span is that short the window is
 * widened to the whole request, which is what the tokens were made over
 * (see `windowOf`).
 */

const live = atom({ plugin: 'tps-ttft', key: 'live' } as const, null)
const last = atom({ plugin: 'tps-ttft', key: 'last' } as const, null)
const history = atom({ plugin: 'tps-ttft', key: 'history' } as const, [], {
  shape: 'history-1',
})
const totals = atom({ plugin: 'tps-ttft', key: 'totals' } as const, {
  steps: 0,
  chars: 0,
  estTokens: 0,
  outputTokens: null,
  tokens: 0,
  estSteps: 0,
} satisfies Totals)

/** ~4 characters per token, the usual estimate for prose+code. */
const CHARS_PER_TOKEN = 4

/** No model makes more than this many tokens in a second; a measured rate
 * above it means the window, not the tokens, is wrong (a buffered burst). */
const PLAUSIBLE_TPS = 500

/** A burst's signature needs at least this much silent waiting before the
 * content arrived, i.e. the request must clearly have taken longer than the
 * streamed span. Without it a genuinely fast short answer stays as measured. */
const BURST_MIN_SILENCE_MS = 250

/**
 * Palette: tokyo-night, matching the CCometixLine status line's theme
 * (preset powerline / palette tokyo-night) so the band reads as one line.
 */
const C = {
  blue: '#7aa2f7', // model
  cyan: '#2ac3de', // TPS
  green: '#9ece6a', // tokens, a fast TTFT
  yellow: '#e0af68', // a middling TTFT
  red: '#f7768e', // a slow TTFT
  magenta: '#bb9af7', // live accent
  fg: '#c0caf5',
  dim: '#565f89',
} as const

/** The divider ccline draws between its powerline segments. */
const Sep = ({ Text }: { Text: any }) => (
  <Text color={C.dim}>{'  '}</Text>
)

function ttftColor(ms: number | null): string {
  if (ms === null) return C.dim
  if (ms < 2000) return C.green
  if (ms < 5000) return C.yellow
  return C.red
}

function fmtMs(ms: number | null): string {
  if (ms === null) return '-'
  return ms >= 10000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 1000).toFixed(1)}s`
}

/**
 * The generation window a step's TPS divides by: first content chunk ->
 * stop, widened to the whole request when that span is too short to have
 * made the tokens over. A gateway that buffers the response and delivers it
 * in one burst (a silent first-chunk -> stop span of milliseconds) is the
 * case: the tokens were made during the request's silent stretch, so the
 * honest window is request start -> stop.
 */
function windowOf(step: StepStats): number | null {
  if (step.genMs === null) return null
  // The span is too short to be real generation time, or the whole response
  // came as a single burst (one content moment).
  if (step.burst) return step.totalMs
  return step.genMs
}

function tpsOf(step: StepStats): number | null {
  const winMs = windowOf(step)
  const genSecs = winMs === null ? null : winMs / 1000
  if (genSecs === null || genSecs <= 0.005) return null
  if (step.outputTokens !== null) return step.outputTokens / genSecs
  if (step.estTokens > 0) return step.estTokens / genSecs
  return null
}

function fmtTps(step: StepStats): string {
  const tps = tpsOf(step)
  if (tps === null) return '-'
  const isEst = step.outputTokens === null && step.estTokens > 0
  return `${tps.toFixed(1)}${isEst ? '~' : ''}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'tps',
      description: 'Open the TPS/TTFT pane (per-request speed metrics)',
    })
    void $.ui.open({ id: 'tps-ttft', title: 'TPS / TTFT' })

    return next(e)
  })

  on('command.run', { command: 'tps' }, async $ => {
    await $.ui.open({ id: 'tps-ttft', title: 'TPS / TTFT' })
    return { text: 'TPS/TTFT pane opened.' }
  })

  on('turn.complete', async ($, e, next) => {
    // Clear the live indicator at end of turn; `last` keeps the final step.
    await update($, live, () => null)
    return next(e)
  })

  on(
    'turn.step',
    async function* ($, e, next) {
      const stream = next(e)
      const startedAt = performance.now()
      let firstAt: number | null = null
      let chars = 0
      /** Span of the streamed content, first content chunk to last one: a
       * burst response squeezes all of it into this. */
      let spanMs = 0

      const step: StepStats = {
        model: e.model,
        turnId: e.turnId,
        index: e.index,
        ttftMs: null,
        genMs: null,
        outputTokens: null,
        chars: 0,
        estTokens: 0,
        totalMs: 0,
        burst: false,
        isLive: true,
      }

      /** Push the running figures to the band on every chunk: the engine
       * folds excess redraws (ten a second), so this is as realtime as
       * the surface can draw, at no redraw cost. */
      const pushLive = (now: number) =>
        update($, live, () => {
          const estTokens = Math.round(chars / CHARS_PER_TOKEN)
          const span = now - firstAt!
          const total = now - startedAt
          // Same burst test as at the step's end, so a live burst shows the
          // widened window too instead of an implausible rate for its ms.
          const isBurst =
            span < total - BURST_MIN_SILENCE_MS &&
            (span > 5
              ? (step.outputTokens ?? estTokens) / (span / 1000)
              : (step.outputTokens ?? estTokens) > 0
                ? Infinity
                : 0) > PLAUSIBLE_TPS
          return {
            ...step,
            chars,
            estTokens,
            genMs: span,
            totalMs: total,
            burst: isBurst,
            isLive: true,
          }
        })

      // Read the whole stream, forwarding every chunk untouched, and time it.
      for await (const c of stream) {
        if (
          c.kind === 'text' ||
          c.kind === 'thinking' ||
          c.kind === 'tool' ||
          c.kind === 'input'
        ) {
          const now = performance.now()
          if (firstAt === null) {
            firstAt = now
            step.ttftMs = now - startedAt
          }
          spanMs = now - firstAt
          // A tool call's streamed JSON arguments are output the model made
          // too, so they count toward the estimate.
          if (c.kind === 'input') chars += c.json.length
          else if (c.kind !== 'tool') chars += c.text.length
          await pushLive(now)
        } else if (c.kind === 'stop') {
          if (c.usage && typeof c.usage.output_tokens === 'number') {
            step.outputTokens = c.usage.output_tokens
          }
        }
        yield c
      }

      const endedAt = performance.now()
      step.totalMs = endedAt - startedAt
      step.chars = chars
      step.estTokens = Math.round(chars / CHARS_PER_TOKEN)
      step.genMs = firstAt === null ? null : spanMs
      // A content span of milliseconds cannot have made this many tokens:
      // the stream arrived buffered in one burst, and the tokens were made
      // over the whole request, not over the burst's transfer time.
      const toks = step.outputTokens ?? step.estTokens
      const totalMs = endedAt - startedAt
      // The rate over the streamed span: a span of ~0 (one content moment)
      // cannot have made any tokens, so it reads as implausible outright.
      const rateOverSpan =
        spanMs > 5 ? toks / (spanMs / 1000) : toks > 0 ? Infinity : 0
      step.burst =
        toks > 0 &&
        spanMs < totalMs - BURST_MIN_SILENCE_MS &&
        rateOverSpan > PLAUSIBLE_TPS
      step.isLive = false

      const finished: StepStats = { ...step }

      // Record only steps that produced content or reported usage: a failed
      // request (auth error, refusal before a message) measures nothing.
      const isReal =
        finished.chars > 0 || finished.outputTokens !== null

      if (isReal) {
        await update($, live, () => finished)
        await update($, last, () => finished)
        await update($, history, list =>
          [...list, finished].slice(-100),
        )
        await update($, totals, t => ({
          steps: t.steps + 1,
          chars: t.chars + finished.chars,
          estTokens: t.estTokens + finished.estTokens,
          outputTokens:
            finished.outputTokens === null
              ? t.outputTokens
              : (t.outputTokens ?? 0) + finished.outputTokens,
          // The effective count: exact where reported, estimated otherwise.
          tokens:
            t.tokens + (finished.outputTokens ?? finished.estTokens),
          estSteps: t.estSteps + (finished.outputTokens === null ? 1 : 0),
        }))
        // One debug line per request: lets a headless run be checked too.
        $.ui.log(
          `tps-ttft: ${finished.model} TTFT ${fmtMs(finished.ttftMs)} ` +
            `TPS ${fmtTps(finished)}${finished.burst ? ' (burst)' : ''} ` +
            `(${finished.outputTokens !== null ? `${finished.outputTokens} tok` : `${finished.estTokens} tok est`}, ` +
            `${(finished.totalMs / 1000).toFixed(2)}s total)`,
          { to: 'debug' },
        )
      }

      return stream.result
    },
  )

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const step = (await read($, live)) ?? (await read($, last))
    if (step === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const tps = tpsOf(step)
    const isEst = tps !== null && step.outputTokens === null
    const tokens =
      step.outputTokens !== null
        ? `${step.outputTokens} tok`
        : step.estTokens > 0
          ? `~${step.estTokens} tok`
          : '0 tok'

    return (
      <Box flexWrap="wrap" columnGap={0}>
        <Text>
          <Text color={C.blue} bold>
            {step.model}
          </Text>
        </Text>
        <Sep Text={Text} />
        <Text>
          <Text color={C.dim}>TTFT </Text>
          <Text color={ttftColor(step.ttftMs)} bold>
            {fmtMs(step.ttftMs)}
          </Text>
        </Text>
        <Sep Text={Text} />
        <Text>
          <Text color={C.cyan} bold>
            {tps === null ? '-' : tps.toFixed(1)}
          </Text>
          <Text color={C.dim}> tok/s{isEst ? ' ~' : ''}</Text>
        </Text>
        <Sep Text={Text} />
        <Text>
          <Text color={C.green}>{tokens}</Text>
        </Text>
        {step.isLive && (
          <Text>
            <Text color={C.dim}> </Text>
            <Text color={C.magenta} bold>
              󰁪
            </Text>
            <Text color={C.magenta}> streaming</Text>
          </Text>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: 'tps-ttft' }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const [liveStep, lastStep, list, t] = await Promise.all([
      read($, live),
      read($, last),
      read($, history),
      read($, totals),
    ])
    const current = liveStep ?? lastStep
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)

    const avgTps = (() => {
      // Sum the per-step windows: burst steps use their widened window, so
      // the average stays honest on a buffered gateway.
      const winSecs = list.reduce((a, s) => a + (windowOf(s) ?? 0), 0) / 1000
      const toks = t.tokens
      return winSecs > 0.25 && toks > 0 ? (toks / winSecs).toFixed(1) : '-'
    })()

    return (
      <Box flexDirection="column">
        <Box>
          <Text color={C.blue} bold>
            {current === null ? 'no model request yet' : current.model}
          </Text>
          {current !== null && (
            <Text>
              <Text color={C.dim}> (step {current.index})</Text>
            </Text>
          )}
        </Box>
        {current !== null && (
          <Box>
            <Text>
              <Text color={C.dim}>TTFT </Text>
              <Text color={ttftColor(current.ttftMs)} bold>
                {fmtMs(current.ttftMs)}
              </Text>
              <Text color={C.dim}> · TPS </Text>
              <Text color={C.cyan} bold>
                {fmtTps(current)}
              </Text>
              <Text color={C.dim}> · </Text>
              <Text color={C.green}>
                {current.outputTokens !== null
                  ? `${current.outputTokens} tok`
                  : `~${current.estTokens} tok`}
              </Text>
            </Text>
          </Box>
        )}
        <Box>
          <Text>
            <Text color={C.dim}>Session: {t.steps} requests · avg </Text>
            <Text color={C.cyan}>{avgTps} tok/s</Text>
            <Text color={C.dim}> · </Text>
            <Text color={C.green}>
              {t.estSteps > 0 ? '~' : ''}
              {t.tokens} tok
            </Text>
            <Text color={C.dim}> total</Text>
          </Text>
        </Box>
        {list.length === 0 && <Text dimColor>No requests measured yet.</Text>}
        {list.slice(-room).map(s => (
          <Text key={`${s.turnId}:${s.index}`}>
            <Text color={C.dim}>
              {s.index} {s.model}:{' '}
            </Text>
            <Text color={ttftColor(s.ttftMs)}>{fmtMs(s.ttftMs)}</Text>
            <Text color={C.dim}> · </Text>
            <Text color={C.cyan}>{fmtTps(s)}</Text>
            <Text color={C.dim}>
              {' '}
              · {s.totalMs > 0 ? `${(s.totalMs / 1000).toFixed(1)}s` : '-'}
            </Text>
          </Text>
        ))}
      </Box>
    )
  })
}
