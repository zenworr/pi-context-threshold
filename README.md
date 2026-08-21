# pi-context-threshold

A Pi extension that triggers the configured compaction engine from the active model's context-window size.

| Threshold | Trigger |
|---|---|
| Idle | 15% of the context window, with a 150,000-token minimum, four minutes after the latest provider request |
| Normal | 25% of the context window, with a 200,000-token minimum, after the agent settles |
| Emergency | 90% of the context window, with a 250,000-token minimum |

For small context windows, a minimum can exceed the model's limit. Pi's native auto-compaction remains the safeguard before an unreachable custom threshold.

The emergency check runs after assistant messages and individual tool results. It aborts the active operation, blocks tool calls that have not started, and compacts after the agent settles. Pi can start independent sibling tools in parallel. The extension aborts those tools through their shared signal, but a tool that ignores cancellation can continue until it exits.

The idle deadline uses the latest `before_provider_request` timestamp, not the time when the agent settles. A resumed session uses its latest assistant timestamp. If the deadline passes while Pi is active, has pending messages, or contains an editor draft, the extension checks again every 15 seconds and compacts when the session becomes idle. Compaction failures are written to `~/.pi/agent/logs/pi-context-threshold.log` without changing the editor or transcript.

The extension only decides when to compact. It does not alter compaction content or register model-facing tools.

## Install

```bash
pi install git:github.com/zenworr/pi-context-threshold@main
```

## Development

```bash
npm install
npm run check
```
