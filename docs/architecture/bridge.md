# Bridge

> **Read this when** you change the bridge program: install and setup codes, updates,
> uninstall, printer brands, network search, cameras, uploads or watching prints.
> **Protocol and install detail:** [apps/device-bridge/README.md](../../apps/device-bridge/README.md).
> **Related:** [relay](relay.md), [security](security.md), [device tab](device-tab.md).

## What it does

A small Go program (about 10 MB, nothing else to install) next to the printers: on an
always-on Windows, Mac, Linux or Raspberry Pi computer, or on the printer's own Klipper
computer. It connects **out** to the relay, so no router ports open, and talks to each
printer in its own protocol.

## Pieces

| Part | Where (`apps/device-bridge/`) |
|---|---|
| Start, config, commands | `main.go`, `config.go` |
| Relay connection, sessions | `relay.go`, `session.go` |
| Moonraker calls and network search | `moonraker.go` (`probeHosts`) |
| Stand-in Moonraker per brand | `translate.go`, `prusalink.go`, `octoprint.go`, `elegoo.go`, `bambu.go` |
| What a browser may ask for | `allowed.go` (Moonraker methods, per-brand `requests`) |
| Setup code, autostart, uninstall | `setup.go`, `autostart.go`, `install.sh`, `install.ps1`, `install.cmd` |
| Self-update | `update.go`, `tools/release` |
| Cameras, uploads, page cards, timelapse files | `camera.go`, `upload.go`, `page.go`, `timelapse.go`, `octoprint_timelapse.go` |
| Alerts and print watching | `watch.go`, `alerts.go`, `printjob.go` |
| Status window, native dialogs | `gui.go`, `status.go`, `opened.go` |

## How it flows

**Install.** Signed in, Add a bridge makes a one-use setup code (one hour) inside one
install line per system → the bridge spends it through the relay, which asks the site
(`/api/relay/claim`) → the site saves the bridge in that account → the dialog turns green.
A bridge without a valid code never connects. After that it starts with the computer and
asks nothing; printers and their keys are added from the Device tab. `install.sh` refuses
any option but `--printer` and `--uninstall` before it downloads anything, and prints
only to stderr, so the line pasted twice onto one line can't feed text to a second `sh`.

**Update.** Two minutes after start and every 6 hours it fetches `/bridge-release.json`,
checks the ed25519 signature (key only in the `BRIDGE_SIGNING_KEY` secret), size and
SHA-256, and installs when no browser is connected. The old program stays as `.old`
until the new one reaches the relay; otherwise it rolls back and skips that build.
"Update now" in Printers & bridges does it at once. Version "7.N": 7 = what it can do
(`version` in `main.go`, raised by hand when the site needs to tell old bridges apart,
for example a new message or event; the site compares it as a number), N = commits that
changed the folder. Old bridges stay in the field for up to 6 hours, or until someone
taps "Update now": a change the site depends on must keep working with them.

**Brands.** Each non-Klipper printer gets a stand-in Moonraker on 127.0.0.1 that answers
the calls the Device tab and alerts use, worked out with the printer's own API. New
printer data (Bambu's AMS) is also passed raw for the site to read.

**Search.** Every brand's probe runs in parallel per host (128 at a time, 15 s cap):
Moonraker 7125, PrusaLink 80, OctoPrint 80/5000, Elegoo by UDP broadcast, Bambu by
listening for its SSDP announcements. Other ports: add by address (the type is detected).

**Uninstall.** Removing a running bridge in the Device tab sends `bridge.uninstall`.
Removing it on its computer tells the relay (`/v1/bridges/<id>/release`), which tells
the site, which drops it from the account.

## What it keeps

`~/.cloud-slicer-bridge.json` (on a printer, in `printer_data`): id, secret key,
printers with their API keys.

## Rules

- **Pipe for data, not for control.** Raw printer data passes through; commands go
  through a per-brand allow list (`allowed.go`) that blocks host takeover (Moonraker
  `machine.*`/`access.*`, OctoPrint plugins, Bambu firmware).
- Status is merged and sent at most once a second, and only while a browser watches.
- Timelapse files ride the page link (channel `page` on the shared direct link / `bridge.page_fetch`): only GET of a
  video or picture in Moonraker's `timelapse` or `camera` folder (`timelapse.go`), with
  the printer's key and the browser's Range. Deleting is allowed there too, nothing else
  of Moonraker's file API.
- Before adding a brand, check [decisions.md](../decisions.md#device-tab): some were
  turned down.
- A new brand touches:
  - bridge: one brand file (`<brand>.go` with its test), its kind in `translate.go`
    (`newBrand`, the kind lists in `findPrinter`, `probeKind`), a probe in `probeHosts`
    (`moonraker.go`) that runs beside the others, never after them, the `--kind` list in
    `main.go`'s `add` usage, and `allowed.go` only if it needs a new call;
  - site: `KINDS` and a row in `WORKS_WITH` (`apps/web/src/device/brands.ts`), and an
    add-on in `apps/web/src/device/addons/` (registered in `index.ts`, see
    [device tab](device-tab.md)) for what it can't do, `DIRECT_PRINT` in
    `lib/printer-catalog.ts` if the site can start its prints, and the brand named in the
    words of `SetupWizard.tsx` and `device/ui/PrinterEditor.tsx` (key or password hint);
  - tests: a pretend printer (a Node mock in `apps/web/test/device/` or a Go fake in
    `internal/`), a browser test `test/device-<brand>.mjs` and its step in `device.yml`;
  - docs: the bridge README, [device tab](device-tab.md), [testing](testing.md),
    [features-in-detail.md](../features-in-detail.md), and [decisions.md](../decisions.md).
- API keys are typed only in the Device tab, never at install.
- On a printer it runs as a root service with its files in `printer_data` and never
  restarts Moonraker.
- A Snapmaker U1 empties `/etc` on every start and only runs the start-up scripts its
  firmware came with, so there the installer turns on `/oem/.debug` (keep `/etc`) and
  starts the bridge's `S99` script from the firmware's own `S99input-event-daemon`,
  kept as `.S99input-event-daemon.before-<service>` (hidden from the start-up glob) and run first
  (`printer_boot.go`, like HelixScreen). Remove bridge puts that script back and
  leaves `/oem/.debug` on, since other add-ons rely on it. When a bridge on a printer
  is offline, the Device tab shows that install line (no setup code) with a Copy
  button (`BridgeOffline` in `BridgeSetup.tsx`).

## Why

- Go: one small program for every chip, including MIPS printers (the Node/Bun app was
  81 MB). Unsigned, to stay at $0: Windows warns, macOS installs by a Terminal line.
- Setup codes, not pairing links: a bridge belongs to an account from its first moment.
- Updates are signed so the relay or its storage can't push code to bridges.
  See [decisions.md](../decisions.md#bridge-and-relay).

## Tests

`go test ./...` (alert cases, brands, update, upload), `device-smoke.mjs`,
`device-*.mjs` per brand, Windows and Mac app checks in `device.yml`.

## Open

- On the U1 a firmware update wipes the bridge's start-up hook and `/oem/.debug`
  (accepted): the install line, run again with no setup code, puts them back, since
  the bridge's settings stay in `printer_data`.
- Not tried on a real Prusa or Bambu printer.
