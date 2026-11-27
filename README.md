# tps-ttft

A Claude Code mod that measures and displays **TPS** (tokens per second) and
**TTFT** (time to first token) for every model request, live as it streams.

```text
/plugin install tps-ttft --marketplace 4pii4/tps-ttft
```

## Why

Claude Code's built-in throughput display relies on usage data the provider
reports. Many third-party custom models (OpenAI-compatible endpoints, proxies,
gateways) report no `output_tokens` or report it unreliably, so speed shows as
blank or wrong. This mod measures timing on this side of the wire — at the
`turn.step` stream, chunk by chunk — so it works identically on first-party
Claude models and on any third-party custom model:

- **TTFT**: request start → first visible content chunk.
- **TPS**: output tokens ÷ generation window (first chunk → stop chunk). When
  the provider reports `output_tokens`, that exact count is used; when it
  reports nothing, an estimate of streamed characters ÷ 4 stands in, marked
  with `~`.
- **Buffered gateways**: when a gateway buffers the whole response and
  delivers it in one burst, the chunk-to-chunk span measures the transfer,
  not the generation. The mod detects this (a span too short to have made
  the tokens over) and widens the window to the whole request, so TPS stays
  honest.

## What you see

- A band above the prompt with the current/last request's model, TTFT, TPS
  and token count, themed in [tokyo-night] colors to match the CCometixLine
  status line. A live request is marked `󰁪 streaming`.
- A `TPS / TTFT` pane (opened with `/tps`) with the current request, session
  totals and a per-request history.

TTFT is colored by how it went: green under 2s, yellow under 5s, red above.

## Install

```text
/plugin install tps-ttft --marketplace 4pii4/tps-ttft
```

MIT licensed.

[tokyo-night]: https://github.com/folke/tokyonight.nvim
