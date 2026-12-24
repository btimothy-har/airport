# Commands

Every `airport` command, with what it prints and when it is refused.

| Command | What it does |
|---|---|
| `airport open tower\|yazi\|lazygit` | Gives the workspace you are in a tower (or puts a closed tab or pane back), or focuses/opens yazi or lazygit. |
| `airport choose` | Opens the folder chooser to create or focus a workspace and give it a tower. |
| `airport tower release [<folder>]` | Frees a folder's tower claim (the current directory when `<folder>` is omitted), revokes the former holder's controller token and removes its on-disk `controller.token`. Prints `no tower holds <place key>` when unclaimed (listing held folders if any exist), or `Released folder <place key> (was held by tower <id>) and revoked its controller token.` Refused when no airport server is configured (`folder claims need an airport server: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE`), in airport sessions and in a shell an omp agent started (the shell and session checks guard against a mistake, not a barrier: they rest on `AIRPORT_ROLE` and `OMPCODE`, which a session can unset, and a process of the same OS user can read the host token file). |
| `airport tower end [<folder>]` | Ends a folder's active tower (the current directory when `<folder>` is omitted): revokes every token for that tower, ends its live sessions, returns any held tickets to the queue, clears its folder claim and workspace attachment, and removes `<home>/spaces/<tower id>/controller.token`. Refuses while the tower still has open flights (`close them before ending the tower`), when no active tower exists for the folder (`no active tower for <place key>`), and inside airport sessions or agent shells (runs in a plain terminal). Prints `Ended tower <id> for <place key>.` (appending `(released tickets: #<n>, …)` when held tickets were returned). |
| `airport tower flights [<folder>]` | Read-only lookup that lists the open flights of the folder's tower by callsign and flight id. Uses the current directory when `<folder>` is omitted. |
| `airport place set\|list\|show\|remove …` | Manages optional working-copy settings held in the server, set per repository or ancestor folder and inherited by subfolders: `set [<folder>] [--worktree-folder <dir> \| --clear-worktree-folder] [--extra-path <rel>]… [--clear-extra-paths] [--setup-command <cmd> \| --clear-setup-command]` (partial updates preserve other fields; warns when `worktree_folder` does not exist yet), `list`, `show [<folder>]` (shows the matching rule and which ancestor folder it was inherited from), and `remove [<folder>]`. Refused when no airport server is configured. `set`, `list` and `remove` are refused in airport sessions and in a shell an omp agent started; `show` is refused in a flight's session (a guard against a mistake, not a barrier: it rests on `AIRPORT_ROLE`, `AIRPORT_FLIGHT` and `OMPCODE`, which a session can unset, and a process of the same OS user can read the host token file). |
| `airport install [<herdr home>] [--server <bin>] [--no-extras]` | Installs or updates the airport program, prompts, extensions, Herdr key-bridge mod, and extras from a checkout. |
| `airport server-agent on\|off\|status\|restart …` | Installs, stops, inspects, or restarts the macOS LaunchAgent that keeps `airport-server` running. |
| `airport version` | Prints the installed build. |

Here `airport` is `<herdr home>/airport/airport`. Flight operations (`new`, `start`, `close`, `status`, `send`, `assign`, `sessions`, `updates`, `watch`, `checkpoints`) and `flightplan` live on `airport-server` and are driven through the controller's and flights' session tools (and `/park` inside a flight session). `flight status` shows no ticket title, ticket text or note text:

```
Tower alpha: 2 flights, airport 0.2.0 (abc1234)
- kestrel-42 (fl_0123456789abcdef) [live] Checkout flow
  repo r, terminal t7 (working), worktree <session worktree>, omp session 01234567-89ab-7cde-8f01-23456789abcd
  session file <session file>
  working copy <copy>, branch <branch>
  holds: #3 claimed
  assigned, not claimed yet: #7
- heron-21 (fl_fedcba9876543210) [ended] Search
  repo r, terminal t9
  working copy <copy>, branch <branch>
  condition: ended

Queue of r
ready: #2, #7
new: #4
done: #5 (kestrel-42)
```
