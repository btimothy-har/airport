# Install, upgrade and uninstall

How to install the airport, move to another release, restart the sessions an upgrade leaves running, and remove it.

## Install

The airport is released as one compiled program, attached to a GitHub release `airport-v<version>` of this repository (a semver version) with its sha256 checksum and `install.sh`. The repository is public, so nothing is downloaded with a login. GitHub's latest release is the newest full release: a pre-release is never the latest and has to be named. Only Apple silicon macOS (`darwin-arm64`) has a program.

Besides the tools listed in the [README](../README.md#what-you-need), a machine needs:

- [Herdr app](https://github.com/herdrdev/herdr-app) 0.1.16 or newer, running for the Herdr home: the install makes the `airport` layout through it. The install does not check the version: on 0.1.15 the airport's mods fail to load, and Herdr refuses the `focus` argument the airport makes its tabs with.
- `curl`, `shasum` and `gunzip`, which macOS has.

Neither the install nor `airport upgrade` needs a GitHub login, a token or `gh`. With Herdr open, the first install is one line:

```sh
curl -fsSL https://github.com/btimothy-har/airport/releases/latest/download/install.sh | sh
```

GitHub answers that address with the `install.sh` of the newest full release. When curl fails (`-f`), it writes nothing to the pipe, so nothing runs, and curl's own line is all you see; `sh` then ends with status 0, having been given nothing.

For a Herdr home other than `~/.config/herdr-app`, end the line with `-s --` and the home: `… | sh -s -- ~/.config/herdr-app`. The release writes its own version into the script, so the script and the program always come from one release. The script downloads that release's program and its `.sha256`, checks the program against it, runs the program's own `install` for the home, and checks that the version the install wrote is the release's. A checksum that does not match, a release with no program for this machine and an install that leaves another version each end with `airport install: …` and a non-zero status, and the script's temporary folder is removed however it ends. An `install.sh` taken from a checkout names no version and refuses.

It prints something like this (versions, paths, the commit and the names of live sessions are examples):

```
Downloading the airport 0.1.0…
Installed the airport 0.1.0 (abc1234) into /Users/you/.config/herdr-app/airport (29 files).
Mode: local.
State folder: /Users/you/.local/state/airport.
Linked /Users/you/.local/bin/airport to /Users/you/.config/herdr-app/airport/airport.
Laid extras in /Users/you/.omp/agent: 52 new, 0 refreshed, 0 removed.
Bound in /Users/you/.config/herdr-app/keys.json "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-shift-t airport.tickets
Running the files they started with (type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`):
- repo's controller (terminal t4)
- repo's flight door (terminal t5)
Close and reopen an open ticket board: it keeps the earlier version's script.
```

The first line is the script's own. The `Mode:` line names whether the install left the airport in `local` mode or `server (<server home>/server.url)` mode. The `State folder:` line names the state folder the wrapper recorded, taken from `AIRPORT_HOME`, else `$XDG_STATE_HOME/airport`, else `~/.local/state/airport` as they are when the install runs (`airport upgrade` runs under the wrapper and keeps the recorded folder); when an earlier install recorded a different folder (compared by real path), a `State folder changed:` line prints before it. The `Running the files…` lines appear only when a controller or a flight is live (see [Live sessions](#live-sessions)); the line about the ticket board follows them. The `Laid extras …` line is the extras' (see [Extras](extras.md)); a second install that changes nothing does not print it. It also prints a line when it bound the airport's keys or left them for you to add (see the keys under [Towers](towers.md)), and, when the folder of the link is not on `PATH`, `<folder> is not on PATH: add it to your shell's PATH, or run <herdr home>/airport/airport`.

The link `~/.local/bin/airport` (`$XDG_BIN_HOME/airport` when that is set) points at `<herdr home>/airport/airport`; every `airport` command in these pages is run through it. Anything else already at that path is left as it is, with a note. What the install writes, and where, is in [Where files are kept](where-files-are-kept.md).

Run `airport upgrade <installed version> --force` (the version number `airport version` prints, without the commit in brackets) after `yazi`, `lazygit` or `gh` is installed or moved: the wrapper keeps the folders the programs were found in. The install refuses when `hc`, `herdr-app` or `git` is not on `PATH`, when Herdr is not running for that home, when the source has no controller template or no built flight template (a checkout before `make template`), and when another install is running for the same home.

For development, `make airport` run from a checkout (Herdr open, and a container runtime for the flight prompt template it builds first with `make template`, in the test image, using `$(CONTAINER)`, default `podman`) is the development install. It writes the version `dev <the checkout's commit>`, and its wrapper runs the checkout's sources, copied to `<herdr home>/airport/`, on `bun` (`bun <herdr home>/airport/program/cli/cli.ts`, with the `bun` that ran it) in place of the compiled program. Run it again after pulling to update, and after `bun` is upgraded or moved: the wrapper starts the `bun` that ran the install by its full path. A missing `bun` shows as an `Airport` notification. `airport upgrade` refuses a development install unless you pass `--force`, which replaces it with a release. `make airport HERDR_HOME=<folder>` installs into another Herdr home.

To install the Rust server beside the development program and switch the installed airport to server mode, run `make airport SERVER=1` (release packaging of the server in `install.sh` and the release workflow is not yet included). This builds `airport-server` in release mode, lays it at `<herdr home>/airport/bin/airport-server`, and writes the wrapper unsetting `AIRPORT_SERVER_URL` and exporting `AIRPORT_SERVER_URL_FILE` (plus `AIRPORT_SERVER_HOME` when not the default `~/.local/state/airport-server`). Replacing an existing `bin/airport-server` prints a note that a running server keeps the old build until restarted. A plain `make airport` (and any future release carrying this install) keeps the mode recorded by the earlier install: in server mode it keeps `bin/airport-server` and prints `Mode: server (kept; the server binary was not rebuilt).` (a first install is local). Running `airport upgrade` to a release made before this change (today, every release) returns to local mode and removes `bin/airport-server`, so run `airport server-agent off` first. Server mode requires a running server (`airport server-agent on` on macOS, or `AIRPORT_SERVER_HOME=<server home> <herdr home>/airport/bin/airport-server serve`) before `airport` commands work (while the server is stopped, sessions report `the server could not be reached`), and uses its own store under the server home (the mode switch alone carries no tickets over; to bring local-mode tickets along, follow [Switching from an older airport](switching-from-an-older-airport.md)). On macOS, `airport server-agent on|off|status` installs, unloads/removes, or checks a per-user launchd agent that starts `bin/airport-server serve` at login and keeps it alive (`on` and `off` are refused inside a controller or flight session while `status` stays allowed; `on` refuses while a server for the same home is already running outside launchd; failed `on` or `off` keeps the plist and reports `launchctl`'s output; `AIRPORT_SERVER_AGENT_LABEL`, `AIRPORT_SERVER_AGENT_DIR`, and `AIRPORT_SERVER_AGENT_LAUNCHCTL` override the label, agents folder, and `launchctl` program together for testing, with the label restricted to `^[A-Za-z0-9][A-Za-z0-9._-]*$`). To switch back to local mode explicitly, turn off the login agent first (`airport server-agent off`) and run `make airport SERVER=0` (`install --local`): it refuses before changing anything while the agent's plist exists, otherwise writes the wrapper unsetting `AIRPORT_SERVER_URL`, `AIRPORT_SERVER_URL_FILE`, and `AIRPORT_SERVER_HOME` and removes `bin/airport-server`. Neither mode touches the older state folder's databases. When an install changes mode, running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode, so end and start each session afresh before using it again (do not use `/restart`: end each controller's omp so the airport starts it again, and end each flight's omp and start the flight again with `airport start <id>`).

Under `airport server-agent on`, the plist sets `AIRPORT_SERVER_MANAGED=1` and `KeepAlive`: every 4 hours by default, the server waits up to 75 s for in-progress HTTP requests to finish (open event streams do not delay it and are closed on exit), logs `airport-server serve: restarting on schedule` to `<server home>/server.log`, exits `0`, and launchd starts it again (if still busy after 75 s, it logs `scheduled restart deferred …` and tries again one interval later). Sessions may briefly report the server unreachable during the restart gap. Set `AIRPORT_RESTART_INTERVAL_SECS` when running `airport server-agent on` to override the interval in seconds (`0` disables scheduled restarts); every `on` run rewrites the plist from the current environment, so pass it again on reloads (and re-run `airport server-agent on` once for plists created before this change). `AIRPORT_SERVER_MANAGED=1` makes `serve` exit `0` on schedule—set it only under a supervisor that restarts after exit `0`; a hand-started `airport-server serve` without it never exits on schedule.

## Upgrade

`airport upgrade [<version>] [--force]`: run it in a terminal of yours, never in a controller's or a flight's session, which it refuses with `airport upgrade runs in a terminal of yours, not in a controller's or flight's session` (a guard against running it there by accident, not a protection: it rests on `AIRPORT_ROLE`, which a session can unset):

- `airport upgrade`: to the newest release, `latest`.
- `airport upgrade <version>`: to that version, such as `0.2.0`, newer or older. This is the way back.
- `--force`: replaces a development install or one with no version file, and installs the version already installed again (a repair).

It prints something like this (the versions are examples):

```
Upgrading the airport from 0.1.0 (abc1234) to 0.2.0.
Downloading the airport 0.2.0…
```

and then the install's own lines, as in [Install](#install). The versions in these lines are examples. Going to an older version, the first line is `Moving the airport back from 0.2.0 (abc1234) to 0.1.0.`; installing the version already installed again with `--force`, it is `Installing the airport 0.2.0 again.`. The upgrade downloads the release's `install.sh` (`https://github.com/btimothy-har/airport/releases/latest/download/install.sh`, or `…/releases/download/airport-v<version>/install.sh` for a named version) and runs it with the Herdr home: the download, the checksum and the version check are the first install's. The home is given as `HERDR_APP_HOME` types it when that is an absolute path to this install's home (so a `/tmp/...` home is not named `/private/tmp/...` afterwards), and as its real path otherwise. The download is about 41 MB (the program gzipped; it is 89 MB unpacked). It prints and changes nothing in two cases:

- `The airport is at 0.2.0 already.`
- `The newest release, 0.1.0, is older than this install's 0.2.0: name a version to move back to it.`

It refuses a development install, `airport upgrade: this is a development install (dev (abc1234)): run it again with --force to replace it with a release`, and an install with no version file, `airport upgrade: this install has no version (an install that stopped short): run it again with --force to install a release`. A version that is no semver is refused with `airport upgrade: not a version: <text> (one looks like 0.2.0)`; a release that does not exist with `airport upgrade: there is no release <version>` (`there is no release yet` when there is none); and GitHub failing with `airport upgrade: github.com answered <status> for <url>` or `airport upgrade: could not reach github.com: <why>`.

When `gh` moved since the install, the wrapper still finds it through your shell's `PATH`, and the upgrade's install writes the wrapper again with its new folder.

`airport version` prints the installed build, for example `0.2.0 (abc1234)`, `dev (abc1234)`, or `none (no version file)` when there is no version file. The first line of `airport status` ends with it, `, airport 0.2.0 (abc1234)`.

After every upgrade, restart every controller with `/restart`, and end every flight's omp and start the flight again with `airport start <id>` (see [Live sessions](#live-sessions)): a session that is not restarted is not supported. Close and reopen an open ticket board tab too: one left open keeps the earlier version's script until it is reopened, and a board shows the new data without its pills and chips.

### Live sessions

An install or upgrade never restarts a session and never types into one. It names each live controller and flight (the last lines of the install's output above). When the live sessions cannot be listed, it says ``Could not list the live sessions (<message>): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>` ``. Restart a controller with `/restart` typed while its input box is empty; typed over a draft, it would go out with the draft. omp then starts again in place, in the same terminal and the same conversation, on the new files. A controller's prompt is written again by the install, so `/restart` loads it. A flight keeps its command line through `/restart`, and its role file, `<state folder>/spaces/<workspace id>/flight-<id>.md` beside the controller's `controller.md`, is written only when the airport launches it: a flight restarted with `/restart` gets the newly installed template with its `{{flight}}`, `{{tower}}` and `{{where}}` tokens unfilled, so end its omp and start the flight again, so that its new launch line and role file are made (`airport start` refuses a flight whose omp still runs).

A session whose airport build (version and commit) is not the installed one says so in its footer, checked every minute: `airport 0.2.0 (abc1234) is installed; this session runs 0.1.0 (abc1234): /restart when the input box is empty`. The line goes away once the two match. `/restart` keeps the session's environment, so a changed state folder (`AIRPORT_HOME`) needs a session started afresh, not restarted. It keeps the session's command line too, so a session started before an upgrade has the new prompts and code but not a change to its command line: end a controller's omp so the airport types its new command in the tower tab, and end a flight's omp and start the flight again.

## Uninstall

Switch to another layout (`herdr-app do layout.switch --name main`), stop and remove the macOS server login agent if enabled (`airport server-agent off`, which unloads and removes `~/Library/LaunchAgents/com.btimothy-har.airport.server.plist`), then remove `<herdr home>/layouts/airport.json`, `<herdr home>/layouts/.state/airport.json`, `<herdr home>/mods/airport/`, `<herdr home>/mods/airport-tickets/`, `<herdr home>/airport/` (which includes `<herdr home>/airport/bin/airport-server` when installed in server mode), the airport's bindings (`airport.yazi`, `airport.lazygit`, `airport.tickets`, and `airport.tower` if you bound it) from the `layout:airport` section of `<herdr home>/keys.json` (or from the section you moved them to), the link `~/.local/bin/airport` (or `$XDG_BIN_HOME/airport`) when it points at `<herdr home>/airport/airport`, the state folder (`~/.local/state/airport/` unless it was set otherwise at install), and the server's home folder (`~/.local/state/airport-server/`, or `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, when server mode was used). The state folder holds every local-mode ticket, in `airport.db`, every controller's scratchpad, in `scratchpad.db`, and the messages handed to flights' sessions, in `deliveries.db` with its `wake` folder; the server home holds the server-mode tickets (`airport.db`) and tokens (`human-token`, `tokens/`): removing either deletes them. Close the `tower` tabs by hand. The flights' working copies (under `~/.airport/wt/`) and branches stay.

The extras are in omp's agent folder (see [Extras](extras.md)): delete the files `airport-extras.json` lists (each key is a path below the agent folder), or only the ones you want, then `airport-extras.json` itself (with it gone, a later install treats a file that is still there as yours and leaves it) and, when no install is running, `airport-extras.lock`. A file you delete is laid again by the next install; to keep one away, put a file of your own at its place. The roster `WATCHDOG.yml` is one of the listed files.
