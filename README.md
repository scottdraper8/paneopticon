# paneopticon

A [Pi](https://pi.dev) extension that runs long-lived child Pi sessions and shows each one in a
live terminal pane.

## Install

```sh
pi install git:github.com/scottdraper8/paneopticon
```

## Tool

The extension registers a `dispatch` tool. Every action returns immediately.

| Action  | Effect                                                                    |
| ------- | ------------------------------------------------------------------------- |
| `start` | Starts one or more children from `tasks`                                  |
| `send`  | Sends a message to a child; `delivery` is `auto`, `steer`, or `follow_up` |
| `list`  | Reports every child, or one child by `id`                                 |
| `stop`  | Stops a child                                                             |

Each task sets `task` and optionally `role`, `model`, `thinking`, and `cwd`. Unset fields use the
parent session's values. Children run Pi in RPC mode with the `dispatch` tool removed, so they
complete their task without starting agents of their own.

## Reports

When a child finishes a run, fails, or exits, paneopticon sends its status and final message to the
parent session as a `paneopticon-settled` message. Reports that arrive within 1.5 seconds of each
other are combined. An idle parent starts a new turn to handle the report; a busy parent receives it
after its current run. `stop` ends a child quietly.

## Panes

- In Kitty, the parent stays full height on the left and child panes stack on the right. Up to ten
  children are visible at once, fewer in short windows; further children queue and take the next
  free slot.
- In tmux, each child opens in a tmux split.
- A pane shows the provider and model, thinking level, prompt, streamed reasoning, tool activity,
  and recent output. The final response appears in the pane footer for five seconds before the
  pane closes.
- Ending the parent session stops every child, closes their panes, and restores the Kitty layout.

## Environment

| Variable                 | Purpose                                         |
| ------------------------ | ----------------------------------------------- |
| `PANEOPTICON_EXECUTABLE` | Command used to start child Pi processes         |

[`docs/design.md`](docs/design.md) describes the planned interactive panes, agent roster, and
multiplexer adapters.

## Development

Requires Node.js 22.19 or later, pnpm 12.18.0, pre-commit 4.7.0, and unstale.

```sh
pnpm install
pre-commit install
pnpm run check
```

`pnpm run check` runs the policy check, Biome, and the TypeScript compiler. `pre-commit run
--all-files` runs those plus gitleaks, actionlint, markdownlint, and the unstale advisory check.

## Release

Pushing a `vX.Y.Z` tag that matches `package.json` and points at a commit on `main` publishes the
package to npm with provenance through npm trusted publishing. The repository is registered as the
package's trusted publisher on npmjs.com before the first tag.

## License

[AGPL-3.0-only](LICENSE)
