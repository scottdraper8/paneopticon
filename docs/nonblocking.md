# Non-blocking dispatch

A Pi tool call occupies the parent turn until `execute()` returns. Results delivered after the call
returns use `sendMessage` or `appendEntry`.

## Calls that hold the parent turn

- `wait` waits for child completion.
- `start` awaits the queue pump: up to 10 seconds for child state and 30 seconds for prompt
  acceptance, one child at a time.
- Kitty and tmux pane setup uses `spawnSync`, which pauses the Pi process.
- `send` awaits the RPC acknowledgement; `stop` awaits abort and process exit.

`list` reads memory only. Child RPC events reach `handleRecord` and go to the pane, and
`agent_settled` resolves in-process `wait` promises. The parent learns of a finished child through
`list` or `wait`.

## Planned design

- `execute()` enqueues work and returns a receipt immediately.
- `start` returns IDs while the queue pump runs. `send` queues and returns. `stop` signals and
  returns. Pane launch runs asynchronously.
- `start` subscribes to the children it creates. Terminal states (accepted, failed, idle, stopped)
  are coalesced and delivered on a later turn, after the user's current exchange. The live stream
  stays in the pane.
- `wait` becomes a later settlement event with the same compact summary, and the tool description
  directs the model to rely on those events.
