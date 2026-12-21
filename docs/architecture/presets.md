# Presets

> **Read this when** you change system or user presets, the setup wizard, preset files,
> printer beds or the printer catalog. **Related:** [settings](settings.md),
> [accounts](accounts.md), [engine](engine.md).

## What it does

Printer, filament and process presets exactly as desktop Orca has them: the brands' own
system presets, the user's own presets saved as a difference from one, a first-run
wizard to pick the printers and filaments you own (then a tabbed Manage window to change
them), and preset files in and out.

## Pieces

| Part | Where |
|---|---|
| Bundling every brand, per engine | `engine/scripts/bundle-profiles.mjs` → `profiles.json`, `profiles/<brand>.json`, `profiles/catalog.json`, `profiles/beds/` |
| Snapmaker's latest preset pack | `engine/presets/snapmaker/`, `engine/scripts/preset-packs.mjs`, `engine/scripts/snapmaker-presets.mjs`, `.github/workflows/presets.yml` |
| Loading brands only when needed | `loadVendors` in `src/state/store.ts`, worker method `vendors` |
| Catalog, Direct print marks | `src/lib/printer-catalog.ts` |
| Setup wizard, the Manage window, and their saved choice | `components/SetupWizard.tsx` (`Wizard`, `Manage`), `lib/setup.ts` |
| User presets: save, rename, delete | `account/PresetMenu.tsx`, `account/preset-save.ts`, `account/preset-diff.ts` |
| One preset in both engines | `lib/preset-engines.ts`, `lib/shared-settings.json` (from `scripts/shared-settings.mjs`) |
| Preset files in and out | `lib/preset-files.ts`, engine `presetExport` / `presetImportParse` |
| Printer beds | `engine/scripts/bed-mesh.mjs`, `components/Bed.tsx`, `lib/bed.ts` |

## How it flows

1. Start-up loads Snapmaker's presets (and Orca's filament library they inherit from)
   plus the catalog (about 10 KB compressed).
2. Brands the user's printers need (wizard choice, selected printer, user printers' bases)
   are fetched, written into the engine's data folder, and `PresetBundle::load_presets`
   runs again, like desktop.
3. User presets are written to `<dataDir>/user/default/{machine,filament,process}/` before
   loading, so Orca treats them as its own.
4. Only the selected printer's bed files are fetched (a U1 about 5 KB).

## Snapmaker preset packs

Desktop Snapmaker Orca updates its Snapmaker presets apart from the app: it asks
Snapmaker's feed (`https://meta-cfg.snapmaker.com/upgrade/profile/en/version.json`) and
offers a "Configuration update" when the pack there is newer and supports the app's
version. The packs are not in Snapmaker's GitHub repository, so the engine's source
(`engine/orcaslicer`) only has the pack its release shipped with. Since 2.4.3 that pack
sits in a submodule of its own, `submodules/Profiles` ([Snapmaker/snapmaker-profiles](https://github.com/Snapmaker/snapmaker-profiles):
`Snapmaker.json` and `Snapmaker/{filament,machine,process}`; pictures and beds stay in
`resources/profiles/Snapmaker`). Desktop's build copies it back into `resources/profiles`;
we leave the engine's checkout alone and read it from there: `ownPresetsDir` in
`engine/scripts/preset-packs.mjs` fetches its pinned commit (shallow) the first time
`bundle-profiles.mjs` or `snapmaker-presets.mjs` needs it, and both use it in place of
the engine's own Snapmaker files.

We keep the latest pack in `engine/presets/snapmaker/`: `pack.json` (version, zip URL, the
zip's SHA-256, the app versions it supports, Snapmaker's change notes) and the pack's
preset files that differ from the engine's, byte for byte. `bundle-profiles.mjs` lays
them over Snapmaker Orca's presets (upstream OrcaSlicer keeps its own). Presets aren't
part of the engine build, so a new pack needs no engine build, only the usual CI. The
weekly `presets.yml` opens the pull request ([CI](../CI.md#snapmaker-presets-githubworkflowspresetsyml));
by hand: `node engine/scripts/snapmaker-presets.mjs check`, then `update`.

User presets keep only their changes, so they pick up a pack's new values unless they
changed the same setting. A saved project keeps the settings it was saved with, as in
desktop, until its preset is picked again.

## What it keeps

- **User presets**: D1 `presets` (signed in) or browser storage (signed out), merged at
  sign-in. Each is Orca's user preset JSON: `name`, `inherits` (one level), `from: "User"`,
  `version: "1.0.0"`, only the changed options; `engines` holds per-engine parts.
- **Setup choice**: account setting `setup` (`printers`, `filaments`, `printersIn`,
  `filamentsIn`, default engine), lists unioned at sign-in.

## Rules

- A user preset without a parseable `version` is skipped by Orca: always write one.
- `bundle-profiles` refuses a Snapmaker preset pack the engine already ships (same or
  newer version), so a pack never puts older presets back: after an engine update, delete
  `engine/presets/snapmaker/` if the error says so.
- `bundle-profiles` strips `default_materials` from printer models: once any loaded model
  names some, Orca shows only those filaments for every printer.
- A preset file must sit on a system preset we ship: printers we don't have are refused;
  filaments and processes from other printers are moved onto one of ours.
- Settings both engines have with the same type (listed in `shared-settings.json`, CI
  checks it is current) stay equal in both; G-code, high-flow values and one-engine
  settings are kept per engine on that engine's base preset. G-code means text settings
  (a switch like "Emit limits to G-code" is a setting like any other). For switching a
  project, the file also lists settings one engine keeps as one value and the other as a
  list (`listIn`: 2.5's flush multiplier, one per nozzle), which carry over, and the
  G-code both engines have (`gcode`), which the pop-up names as staying the printer's own.
- Every plate type is offered on every printer; a printer starts on its own default
  (U1: Textured PEI).
- The step-by-step wizard is only for setup: it opens by itself until finished once.
  After that, Manage and the pickers' last rows ("Add or remove printers…", "Add or
  remove filaments…", under a line in the site's own Picker list, which also groups
  printers by brand and marks the ones with direct print) open **Printers and filaments**: tabs Printers (your printers as
  chips with ✕ above the full list), Filaments and Default engine, one Save for all
  tabs, and Cancel or ✕ asks before throwing changes away. No Connect tab: the Device
  tab adds printer connections. Saving keeps the open project's printer, even one you
  removed. Before setup is done, those entries open the wizard from its first page.
- The sidebar's filament list is grouped like Snapmaker Orca 2.4.1's filament menu
  (`lib/filament-order.ts`, a port of `FilamentSort.cpp`): "My presets" first, then a
  heading per brand (`filament_vendor`, else the name's first word), Snapmaker first and
  Generic second, the rest by name. Snapmaker's filaments follow the order in its
  `filament/filament_allow_list.json` (`sections.filament_order`), which the engine
  worker passes along; brands and engines without one sort by name (`test/filament-list.mjs`).
- Signed out (on a site with sign-in), the wizard opens on a welcome page before its
  numbered steps: a laptop and a phone, each showing the real slicer screen with the sliced vase, and a print head (no printer frame) that prints it, animated (`public/welcome/devices-print.svg`, SMIL on one clock so each loop starts from an empty plate) beside **Sign in with Google** (Google's button look,
  `--google-*` tokens), "or", **Continue without signing in**; ✕ closes it (Back on Default
  engine returns to it). Signing in there closes the wizard;
  the account's printers, settings and Continue card take over, and an account with no
  printers yet gets the wizard again from Default engine. It waits for the account's data
  (`useAccountSettled`), so a signed-in visit never flashes it. Choices made signed out
  move to the account at sign-in (lists unioned, `mergeSetting`). Test:
  `test/accounts.mjs` "first visit signed out".
- The wizard ticks nothing on a first visit; "Direct print" marks Klipper printers
  (through `inherits`), Prusa, Elegoo Centauri Carbon and Bambu Lab.

## Why

- Loading every brand at start would add 0.7 to 1.3 MB of downloads and memory; per-brand
  files keep start-up as fast as Snapmaker alone.
- One preset, two engines (option B of the shared-presets study, 2026-10-20) rather than
  copying presets between engines.
- Beds come from Snapmaker Orca's resources first (its U1 sheet is thin; upstream's is a
  13 mm block). See [decisions.md](../decisions.md#presets-and-settings).

## Tests

`presets.mjs`, `shared-presets.mjs`, `preset-files.mjs`, `brands.mjs`, `bed.mjs`,
`first-run.mjs`, `filament-count.mjs`; unit tests beside each `lib/` file.

## Open

- A preset switch carries unsaved changes over silently (unscheduled).
