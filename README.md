# pi-context-threshold

A small Pi extension that triggers the configured compaction engine at fixed context thresholds.

- Compact after an agent settles at 250,000 context tokens.
- Compact at 150,000 tokens after four idle minutes.
- Apply the same thresholds to every model.
- Restart the idle window while Pi is active, has pending messages, or the editor contains a draft.
- Log compaction failures to `~/.pi/agent/logs/pi-context-threshold.log` without writing into the editor or transcript.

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
