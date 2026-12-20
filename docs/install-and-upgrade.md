# Install, upgrade and uninstall

How to install and update the airport from a checkout, restart live sessions, and uninstall.

## Install

Releases are paused. Install from a checkout of this repository. You need:

- `make` and the Rust toolchain specified in [`rust-toolchain.toml`](../rust-toolchain.toml).
- `podman` or another container runtime (set `CONTAINER` to use it). The install runs `make template` to build the flight prompt in the test image.
- [Herdr](https://github.com/herdrdev/herdr-app) 0.1.16 or newer, running for the Herdr home you are installing into. It provides `herdr-app` and `hc`.
- `omp`, `bun`, `git`, and a POSIX login shell such as zsh or bash (see [What you need](../README.md#what-you-need)).

Already running an airport installed from a release? Follow [Switching from an older airport](switching-from-an-older-airport.md) before running `make airport SERVER=1`.

With Herdr open, run from the checkout root:

```sh
make airport SERVER=1
```

Use `SERVER=1` for the first install or to rebuild the server. The install writes the Rust binaries to `<herdr home>/airport/bin/airport` and `<herdr home>/airport/bin/airport-server`. The wrapper at `<herdr home>/airport/airport` records the state folder and server URL file and runs `bin/airport`. `airport version` reports the installed build as `dev (<commit>)`; the install prints the mode and state folder.

The link `~/.local/bin/airport` (or `$XDG_BIN_HOME/airport`) points to the wrapper. If another file or link is already there, the install leaves it alone and reports the wrapper's path. Use that path if the link is unavailable or its directory is not on `PATH`.

Set `HERDR_HOME` for a Herdr home other than `~/.config/herdr-app`. If you use a custom `AIRPORT_HOME`, pass it on every install; pass a custom `AIRPORT_SERVER_HOME` when rebuilding the server. See [Where files are kept](where-files-are-kept.md) for the defaults and the files the install writes. If you are moving tickets from an older local-mode airport, follow [Switching from an older airport](switching-from-an-older-airport.md) before running `make airport SERVER=1`.

On macOS, run this in a terminal outside an airport session to start the server now and at login:

```sh
airport server-agent on
```

Stop any server for the same home that you started by hand before enabling the agent. On other Unix hosts, run `<herdr home>/airport/bin/airport-server serve` under your service manager, setting `AIRPORT_SERVER_HOME` (and `AIRPORT_ADMIN_TOKEN_FILE` or `XDG_CONFIG_HOME` whenever the server home is not `~/.local/state/airport-server`) if needed.

With the login agent enabled, the server restarts every four hours by default. It waits up to 75 seconds for in-progress requests to finish (open event streams do not delay the restart), then exits and launchd starts it again. If still busy, it logs the deferral in `<server home>/server.log` and tries again one interval later. Set `AIRPORT_RESTART_INTERVAL_SECS` when running `airport server-agent on` to choose a different interval in seconds (`0` disables scheduled restarts). Each `on` rewrites the agent configuration; pass the setting again to keep it.

## Upgrade

Pull the repository and run `make airport` (or `make airport SERVER=0`) from the checkout root. This updates the CLI and installed files while keeping the existing server binary, `server-version`, and server URL file setting. To update the server binary too, use `make airport SERVER=1`, then run `airport server-agent on` (required on the first upgrade that moves `human-token` so the launchd plist pins `AIRPORT_ADMIN_TOKEN_FILE`; thereafter `airport server-agent restart` suffices) in a plain terminal, or restart the server through your service manager. Copying a new binary does not restart a running server.

Already running an airport installed from a release? Follow [Switching from an older airport](switching-from-an-older-airport.md) before running `make airport SERVER=1`. Running plain `make airport` over a local-mode release install refuses with `airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)`.

`airport upgrade` does not install anything. In a plain terminal it prints `releases are paused: update by pulling the repository and running make airport` and exits with status 1. It refuses to run in a controller or flight session.

After updating, restart the controllers and flights as described below, and close and reopen any open ticket board tab so it loads the new script.

### Live sessions

An install never restarts a session or types into one. It lists the live controllers and flights it can find. In each controller, type `/restart` with the input box empty to resume the same conversation in place with the new files. End each flight's omp and run `airport start <id>` to relaunch it with its newly rendered prompt and launch command; `/restart` alone does not do that. If changing modes or state folders, end and start sessions afresh instead of using `/restart`, which keeps their old environment.

The session footer warns when its airport build no longer matches the installed build or when the running server is out of date. If a plain `make airport` left an older server binary installed, the footer tells you to run `make airport SERVER=1` before `airport server-agent restart`. Run those commands in a plain terminal, not in omp's input box.

## Uninstall

Switch to another layout (`herdr-app do layout.switch --name main`) and close the `tower` tabs by hand. Stop the server before removing its files: on macOS, `airport server-agent off` unloads and removes `~/Library/LaunchAgents/com.btimothy-har.airport.server.plist`; if you started the server yourself, stop it with its service manager or terminal.

Remove the following:

- `<herdr home>/layouts/airport.json` and `<herdr home>/layouts/.state/airport.json`.
- `<herdr home>/mods/airport/` and `<herdr home>/mods/airport-tickets/`.
- `<herdr home>/airport/`, including the wrapper and `bin/airport` and `bin/airport-server`.
- The airport bindings (`airport.yazi`, `airport.lazygit`, `airport.tower`, `airport.tickets`) from `layout:airport` in `<herdr home>/keys.json`, or from the section you moved them to.
- The `~/.local/bin/airport` (or `$XDG_BIN_HOME/airport`) link, only if it points to this install's wrapper.

To delete your data too, remove the state folder, server home, and person token (`$XDG_CONFIG_HOME/airport/human-token` or `~/.config/airport/human-token`) listed in [Where files are kept](where-files-are-kept.md). This deletes server tickets, tokens, and backups in the server home, as well as any data in the state folder you remove. Keep any older state folder you still need. Flight working copies under `~/.airport/wt/` and their branches are not removed.

The extras are in omp's agent folder (see [Extras](extras.md)). Delete the files `airport-extras.json` lists (each key is a path below the agent folder), or just the ones you want, then delete `airport-extras.json` itself and, when no install is running, `airport-extras.lock`. The roster `WATCHDOG.yml` is one of the listed files. The next install lays a deleted file again but leaves a file of your own in its place.
