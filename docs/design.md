# Design: interactive panes, agent roster, and multiplexer adapters

Planned changes to paneopticon. The `dispatch` tool, coalesced reports, and the queue described in
the README stay as they are.

## Interactive child terminals

Each pane runs a full interactive Pi session for its child. The user reads, scrolls, types into,
and configures the child directly in its pane; the child's footer shows its model and thinking
level, and `/model` and the thinking controls change them.

### Control channel

- The parent opens a Unix domain socket in a private temporary directory (mode `0700`) and starts
  each child with `PANEOPTICON_SOCKET`, `PANEOPTICON_TOKEN`, and `PANEOPTICON_AGENT_ID` in its
  environment.
- paneopticon loads in the child as well. In child mode it connects to the socket, authenticates
  with the token, and bridges Pi events and commands.
- Child to parent: `ready` (model, thinking level, session file), `run_start` (with the origin:
  `parent` or `user`), `activity` (the latest tool call or assistant line), `model_change`,
  `settled` (final assistant text), `error`, and `exit`.
- Parent to child: `prompt`, `steer`, and `follow_up` (delivered with `pi.sendUserMessage` and the
  matching `deliverAs`), `abort` (`ctx.abort()`), and `shutdown` (`ctx.shutdown()`).
- A run the user starts by typing in the child pane reports `run_start` with origin `user`. Its
  settlement updates the roster; a report to the parent is sent for parent-initiated runs.

### Sessions

Children keep session files so a finished child can be reopened in a pane later with its full
history. `dispatch list` includes each child's session file.

### Headless mode

Without a supported multiplexer, or in print and RPC modes, children run Pi in RPC mode with the
current log-rendering behavior.

## Agent roster

- A widget above the editor lists every child on one line: a status glyph, the role or ID, the
  model, and the latest activity. Glyphs: `●` running, `○` idle, `…` queued, `✓` finished, `✗`
  failed. The widget is hidden when no children exist.
- `/agents` opens an overlay with the same list. Keys on a selected child: `Enter` shows it in a
  pane, `m` sends it a message, `s` stops it, `r` reopens a finished child's session, and `Esc`
  closes the overlay. A keyboard shortcut opens the overlay.

### Slots

Visible panes are slots; their count follows the current height-aware capacity. Children beyond the
slot count keep running in a parked location provided by the multiplexer adapter. Showing a parked
child moves its terminal into a slot and parks the slot's previous occupant. A finished child's
pane closes after five seconds, which frees its slot for the next queued or parked child.

## Multiplexer adapters

Every adapter implements: `detect`, `open(command, cwd, env, title)` returning a pane handle,
`close`, `park`, `show(slot)`, `columns`, `focus`, and `setTitle`. Detection uses the innermost
multiplexer, checked in this order: `TMUX`, `ZELLIJ`, `HERDR_PANE_ID`, `WEZTERM_PANE`,
`KITTY_WINDOW_ID`, and `TERM_PROGRAM` for iTerm2.

| Multiplexer | Open and close                                               | Park and show                                           | Notes                                                             |
| ----------- | ------------------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------- |
| kitty       | `kitty @ launch` returns a window ID; `close-window --match` | `detach-window` into a background tab and back           | Requires `allow_remote_control`                                   |
| tmux        | `split-window -P -F '#{pane_id}'`; `kill-pane`               | `break-pane -d` into a hidden window; `join-pane`       | `select-pane -T` and `pane-border-status` show titles             |
| zellij      | `zellij action new-pane` returns `terminal_N`; `close-pane --pane-id` | `move-pane --pane-id`, or a dedicated tab               | Pane IDs from 0.44 onward; `list-panes --json` reports state      |
| WezTerm     | `wezterm cli split-pane` returns a pane ID; `kill-pane --pane-id` | `move-pane-to-new-tab`; `split-pane --move-pane-id`     |                                                                   |
| Herdr       | `herdr pane split --direction right --no-focus` returns a pane ID; `pane close` | `pane move` and `pane swap`                             | Refuses nesting; reports agent status per pane                    |
| iTerm2      | Python API or AppleScript split                              | Separate tab                                            | To be confirmed against the iTerm2 Python API                     |

cmux, Ghostty, Rex, and Otty are candidates for later adapters once their scripting interfaces are
confirmed.

## Open questions

- Whether a user-started run in a child pane reports to the parent when it settles.
- How long finished children's session files are kept and where.
- The parked location for kitty when the parent window is the only window in its tab.
