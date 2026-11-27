export type StepStats = {
  /** Which model answered, as the request named it. */
  model: string
  /** Turn id this step belonged to. */
  turnId: string
  /** Step index within the turn. */
  index: number
  /** Milliseconds from request start to first content chunk (TTFT). */
  ttftMs: number | null
  /** Milliseconds from first content chunk to the stop chunk (generation window). */
  genMs: number | null
  /** Total output tokens for the step, if the provider reported usage. */
  outputTokens: number | null
  /** Chars of text+thinking streamed (estimate fallback when no usage). */
  chars: number
  /** Estimated tokens when the provider reports none (~4 chars/token). */
  estTokens: number
  /** Total step wall time, ms. */
  totalMs: number
  /** true while the step is still streaming. */
  isLive: boolean
}

export type Totals = {
  steps: number
  chars: number
  estTokens: number
  outputTokens: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'tps-ttft': {
      live: StepStats | null
      last: StepStats | null
      history: Shaped<StepStats[]>
      totals: Totals
    }
  }
}
