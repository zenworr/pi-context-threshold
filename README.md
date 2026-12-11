# pi-context-threshold

Compact Pi sessions before the context gets large, based on the model's context window.

```sh
pi install git:github.com/zenworr/pi-context-threshold@main
```

| When | Compacts at |
|---|---|
| Idle for 4 minutes | 15% of the window (at least 150k tokens) |
| Agent finishes a turn | 25% (at least 200k tokens) |
| Any time | 90% (at least 250k tokens); stops the current turn first |

Uses your configured compaction. No settings. Errors go to `~/.pi/agent/logs/pi-context-threshold.log`.

## License

MIT
