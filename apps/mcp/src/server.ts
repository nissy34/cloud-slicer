#!/usr/bin/env node
// Cloud Slicer's MCP server: lets Claude (Claude Code, Claude Desktop) open
// models, choose presets, change settings and slice on this computer, with the
// same engine and presets as the site. Slicing stays on this computer; only
// signing in (account.ts) and what needs the account talk to the site.
//
//   node dist/server.mjs          (Claude starts it; it talks over stdin/stdout)
//
// Design and rules: docs/architecture/mcp.md.
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { formatDuration } from '../../web/src/lib/format';
import type { LayerCode } from '../../web/src/engine/protocol';
import { FEATURES } from '../../web/src/lib/gcode';
import { canChangeFilament, codeLabel, layerOf, newCode } from '../../web/src/lib/layerCodes';
import { VIEW_TYPES, type ColourBy } from '../../web/src/lib/preview-colours';
import { i18n } from '../../web/src/i18n';
import { newPrintId, withPrintTag } from '../../web/src/lib/prints';
import { isLoaded, matchByColour, printerFilaments, syncPlan, syncPreset, type PrinterFilament, type SyncMode } from '../../web/src/lib/filament-sync';
import type { StoredPreset } from '../../web/src/lib/preset-engines';
import { Account } from './account';
import { pngOf } from './png';
import { drawToolpaths } from './toolpaths';
import { Printers } from './printers';
import { OnlineProjects, type PlateOrigin } from './projects';
import { ENGINES, Slicer, type ModelInfo, type SliceResult } from './slicer';
import { AddonUpdates, type AddonUpdate } from './updates';

const here = dirname(fileURLToPath(import.meta.url));
const slicer = new Slicer(here, here);
const account = new Account();
/** When the account's presets were last fetched; 0 asks again on the next tool call. */
let presetsAt = 0;
const printers = new Printers(account);
/** The newest slice's files: what send_to_printer sends when not told a file. */
let lastSliced: { gcodeFile: string; gcode3mfFile?: string; origin?: PlateOrigin; plate?: number } | null = null;
const projects = new OnlineProjects(account, slicer);
account.onChange = () => (presetsAt = 0);
const updates = new AddonUpdates(__ADDON_VERSION__, here);
void updates.check();

/**
 * Brings the person's own presets (from their account) into the engine: at most once a
 * minute while tools are used, and at once after signing in or out. Offline, or with
 * the site down, it carries on with what it has.
 */
async function syncAccount() {
  if (!account.signedIn) return slicer.setUserPresets([]);
  if (Date.now() - presetsAt < 60_000) return;
  presetsAt = Date.now();
  const r = await account.api<{ presets: StoredPreset[] }>('/presets', { signal: AbortSignal.timeout(8000) }).catch(() => null);
  await slicer.setUserPresets(r?.presets ?? (account.signedIn ? slicer.mineNow() : []));
}
const server = new McpServer(
  { name: 'cloud-slicer', version: __ADDON_VERSION__ },
  {
    instructions:
      'Slices 3D models for 3D printers on this computer with Cloud Slicer (OrcaSlicer). ' +
      'Typical order: open_model, then choose_presets (printer, process, filaments) and change_settings if asked, then slice. ' +
      'Settings use OrcaSlicer option keys (find_settings looks them up). Object numbers come from model_info. ' +
      'To change a saved project: open it (open_online_project, or open_model with its .3mf), change it (open_model with add, remove_object, choose_presets, change_settings, ...), ' +
      'then save it back (save_online_project, or save_project with no path). save_online_project with project puts what is open into another existing online project. ' +
      'Slicing needs no account. sign_in connects the person\'s Cloud Slicer account: give them the link and code it returns, then check with account.',
  },
);

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });
const failure = (e: unknown) => ({ ...text(e instanceof Error ? e.message : String(e)), isError: true });
async function run<T>(fn: () => Promise<T>) {
  try {
    await syncAccount();
    return withUpdateNote(text(await fn()));
  } catch (e) {
    if (e instanceof NeedsYes) return text(e.answer);
    return failure(e);
  }
}

const updateNote = (u: AddonUpdate) =>
  `Tell the person: a newer Cloud Slicer add-on is out (${u.newest}; this one is ${u.version}), with fixes. It doesn't update by itself. ${u.how}`;

/** Once per run of the add-on, the first answer after a newer add-on is found says so, for Claude to pass on. */
async function withUpdateNote<R extends { content: { type: 'text'; text: string }[] }>(r: R): Promise<R> {
  const u = await updates.tellOnce();
  return u ? { ...r, content: [...r.content, { type: 'text' as const, text: updateNote(u) }] } : r;
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** What Claude needs to know about the open model: objects by number, sizes, where each copy is. */
function summary(info: ModelInfo | null) {
  if (!info) return { open: false };
  return {
    file: info.fileName,
    plates: info.plates.length,
    ...(layerChanges().length && { layerChanges: layerChanges() }),
    objects: info.objects.map((o, i) => ({
      object: i,
      name: o.name,
      sizeMm: o.size.map((v) => round(v)),
      filamentSlot: o.extruder || 1,
      ...(Object.keys(o.settings ?? {}).length && { ownSettings: o.settings }),
      ...(o.volumes.length > 1 || o.volumes.some((v) => v.painted)
        ? {
            parts: o.volumes.map((v, k) => ({
              part: k,
              name: v.name,
              ...(v.kind !== 'part' && { kind: v.kind }),
              filamentSlot: v.extruder || o.extruder || 1,
              ...(v.painted && { painted: 'colours painted on, each from its own slot' }),
              ...(Object.keys(v.settings ?? {}).length && { ownSettings: v.settings }),
            })),
          }
        : {}),
      copies: o.instances.map((c, j) => ({
        copy: j,
        plate: c.plate,
        positionMm: c.offset.map((v) => round(v)),
        rotationDeg: c.rotation.map((v) => round(v)),
        scale: c.scale.map((v) => round(v, 3)),
        ...(c.printable ? {} : { printable: false }),
        // Off every plate (like desktop): shown on the nearest plate but not printed with it.
        ...(c.loose ? { offEveryPlate: true } : {}),
      })),
    })),
  };
}

function presets() {
  const l = slicer.lists!;
  return {
    engine: `${slicer.info?.name} ${slicer.info?.version}`,
    printer: l.selection.printer,
    process: l.selection.process,
    filaments: l.selection.filaments.map((name, i) => ({ slot: i + 1, name, colour: l.selection.colours[i] })),
    changedSettings: slicer.overrides,
  };
}

function stats(r: SliceResult) {
  const perFilament = Object.entries(r.filamentParts ?? {}).map(([slot, parts]) => {
    const g = Object.values(parts).reduce((s, p) => s + p.g, 0);
    const mm = Object.values(parts).reduce((s, p) => s + p.mm, 0);
    return { slot: Number(slot), grams: round(g), metres: round(mm / 1000, 2), ...(Object.keys(parts).length > 1 && { parts: Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, round(p.g)])) }) };
  });
  return {
    printTime: formatDuration(r.estimatedTimeSeconds),
    printSeconds: Math.round(r.estimatedTimeSeconds),
    layers: r.totalLayers,
    grams: round(r.totalFilamentGrams),
    metres: round(r.totalFilamentMm / 1000, 2),
    ...(r.totalCost ? { cost: round(r.totalCost, 2) } : {}),
    perFilament,
    ...(r.warnings?.length ? { warnings: r.warnings } : {}),
    ...(r.objectsOutside?.length ? { objectsOutsideThePlate: r.objectsOutside } : {}),
  };
}

const engineChoice = z.enum(['snapmaker', 'orca']).describe(`Which engine: "snapmaker" (${ENGINES.snapmaker}, the default) or "orca" (${ENGINES.orca}). Switching starts over with no model open.`);

server.registerTool(
  'open_model',
  {
    title: 'Open a model',
    description:
      'Opens a 3D model (STL, 3MF, OBJ or AMF; not STEP): a file on this computer (path), or one made in the chat (content and name; ' +
      'text for an ASCII STL or OBJ, base64 for a binary STL or a 3MF). A 3MF project brings its own presets and settings. ' +
      'With add, the model goes beside what is already open instead of replacing it.',
    inputSchema: {
      path: z.string().optional().describe('Full path of a file on this computer'),
      content: z.string().optional().describe('Instead of path: the file itself, made in the chat'),
      name: z.string().optional().describe('With content: its file name, e.g. stand.stl'),
      base64: z.boolean().optional().describe('With content: it is base64 (a binary STL or a 3MF)'),
      add: z.boolean().optional().describe('Add to the open model instead of replacing it'),
      engine: engineChoice.optional(),
    },
  },
  ({ path, content, name, base64, add, engine }) =>
    run(async () => {
      const file = content === undefined ? path : fromChat(content, name, base64);
      if (!file) throw new Error('Give the path of a file on this computer, or the content and name of one made in the chat.');
      const left = add ? null : projects.current;
      const { notes } = await slicer.open(file, { add, engine });
      if (!add) {
        // A file from this computer: what is open is no longer the online project (added to one, it still is).
        projects.current = null;
        // A 3MF project from this computer: save_project with no path saves the changes back into it.
        localProject = extname(file).toLowerCase() === '.3mf' ? file : null;
        if (left) notes.push(`The online project "${left.name}" is no longer open here. To put this into it, save_online_project with project "${left.name}"; to add to it instead, open it again and use open_model with add.`);
      }
      return { ...summary(slicer.model), ...(content !== undefined && { savedAs: file }), presets: presets(), ...(notes.length && { notes }) };
    }),
);

/** The 3MF project from this computer that is open (not added to another model), or null: where save_project saves by default. */
let localProject: string | null = null;

/** Where models made in the chat are written, so the engine (which reads files) can open them; the G-code goes beside them. */
const chatDir = join(homedir(), 'Cloud Slicer', 'From the chat');

/** A model made in the chat, written to a file under chatDir (never over another one). */
function fromChat(content: string, name: string | undefined, base64: boolean | undefined) {
  const base = basename((name ?? '').trim()).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  const ext = extname(base).toLowerCase();
  if (!['.stl', '.obj', '.3mf', '.amf'].includes(ext)) throw new Error('Give the file a name ending .stl, .obj, .3mf or .amf.');
  const bytes = base64 ? Buffer.from(content.replace(/^data:[^,]*,/, ''), 'base64') : Buffer.from(content, 'utf8');
  if (!bytes.length) throw new Error('The content is empty.');
  mkdirSync(chatDir, { recursive: true });
  const stem = base.slice(0, -ext.length) || 'model';
  let file = join(chatDir, `${stem}${ext}`);
  for (let n = 2; existsSync(file); n++) file = join(chatDir, `${stem} (${n})${ext}`);
  writeFileSync(file, bytes);
  return file;
}

server.registerTool(
  'model_info',
  { title: 'What is open', description: 'The open model: objects by number, their sizes in mm, and where each copy sits on the plate. Also the chosen presets.', inputSchema: {} },
  () => run(async () => (await slicer.engine(), { ...summary(slicer.model), presets: presets() })),
);

server.registerTool(
  'find_printers',
  {
    title: 'Find printers',
    description:
      'Printer presets by brand and model, e.g. search "bambu a1" or "prusa mk4", and (signed in) the person\'s own printer presets under yours. ' +
      'Use a printer name from here in choose_presets.',
    inputSchema: { search: z.string().optional().describe('Words to look for; empty lists every brand') },
  },
  ({ search }) =>
    run(async () => {
      await slicer.engine();
      const found = slicer.printers(search ?? '');
      const words = (search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const yours = slicer.myPresets('printer').filter((n) => words.every((w) => n.toLowerCase().includes(w)));
      const mine = yours.length ? { yours } : {};
      if (!search) return { ...mine, brands: found.map((v) => ({ brand: v.brand, models: v.models.length })) };
      return found.length || yours.length ? { ...mine, brands: found } : `No printer matches "${search}".`;
    }),
);

server.registerTool(
  'choose_presets',
  {
    title: 'Choose presets',
    description:
      'Chooses the printer, process (quality) and filament presets. Leave process out for the printer\'s default. ' +
      'filaments and colours are per filament slot (slot 1 first); colours are "#RRGGBB". ' +
      'To slice for the filaments loaded in one of the person\'s printers, use fromPrinter: the add-on matches every slot\'s preset and colour itself. Returns the choice and what fits the printer.',
    inputSchema: {
      printer: z.string().optional().describe('Printer preset name, e.g. "Snapmaker U1 (0.4 nozzle)"'),
      process: z.string().optional().describe('Process preset name'),
      filaments: z.array(z.string()).optional().describe('Filament preset name per slot'),
      colours: z.array(z.string()).optional().describe('Colour per slot, "#RRGGBB"'),
      fromPrinter: z
        .string()
        .optional()
        .describe(
          'Sync filaments from one of the person\'s printers (name from printers; "" when they have one), like OrcaSlicer\'s Sync filaments: sets every slot\'s preset and colour from what it has loaded, ' +
            'matched by the add-on. Leaves filaments and colours out; takes the printer\'s own preset too unless printer is given. Needs sign_in.',
        ),
      syncMode: z
        .enum(['match', 'replace'])
        .optional()
        .describe(
          'With fromPrinter. match: each slot keeps its place (and its objects) and takes the loaded filament of the same material with the closest colour. ' +
            'replace: the slots become the printer\'s loaded filaments, head by head. Default: match when a model is open, replace when not.',
        ),
    },
  },
  ({ fromPrinter, syncMode, ...args }) =>
    run(async () => {
      if (fromPrinter !== undefined) return syncFromPrinter(fromPrinter, syncMode, args);
      const { missing } = await slicer.select(args);
      return { ...presets(), ...notFound(missing) };
    }),
);

const notFound = (missing: string[]) => (missing.length ? { notFound: missing.map((m) => `${m} isn't a preset for this printer, so it was not chosen`) } : {});

/**
 * choose_presets fromPrinter: the site's Sync filaments (lib/filament-sync.ts, as
 * components/FilamentSync.tsx and store syncFilaments use it) on the printer's
 * loaded filaments. In replace, objects on slots past the loaded ones move like the
 * site moves them; painted objects can't be moved here, so replace is refused then.
 */
async function syncFromPrinter(which: string, mode: SyncMode | undefined, args: { printer?: string; process?: string; filaments?: string[]; colours?: string[] }) {
  if (args.filaments || args.colours) throw new Error('Give either fromPrinter or filaments and colours, not both.');
  await slicer.engine();
  const { printer: p, slots } = await printers.filaments(which || undefined);
  const heads = printerFilaments(slots ?? []);
  const loaded = heads.filter(isLoaded);
  if (!loaded.length) throw new Error(`${p.name} has no filament loaded (or doesn't know its type).`);
  const before = slicer.lists!.selection.printer;
  const { missing } = await slicer.select({ printer: args.printer ?? p.preset ?? before, process: args.process });
  const l = slicer.lists!;
  const fits = l.filaments.filter((f) => f.compatible !== false);
  const project = l.selection.filaments.map((name, i) => ({ colour: l.selection.colours[i] ?? '#FFFFFF', type: fits.find((f) => f.name === name)?.filamentType ?? '' }));
  const objects = slicer.model?.objects ?? [];
  const how: SyncMode = mode ?? (objects.length && l.selection.printer === before ? 'match' : 'replace');
  const plan = syncPlan(how, project.length, heads, matchByColour(project, heads), false);
  if (!plan.filaments.length) throw new Error(`Nothing on ${p.name} matches the project's filaments.`);
  if (plan.remap) {
    const moves = (e: number) => (e || 1) > plan.filaments.length;
    if (objects.some((o) => o.volumes.some((v) => v.painted)) && project.length > plan.filaments.length)
      throw new Error(`The model is painted with ${project.length} filaments and ${p.name} has ${plan.filaments.length} loaded; use syncMode match, which keeps every slot.`);
    for (const [i, o] of objects.entries()) {
      if (moves(o.extruder)) await slicer.setFilament(i, undefined, plan.remap[o.extruder - 1]);
      for (const [j, v] of o.volumes.entries()) if (v.extruder && moves(v.extruder)) await slicer.setFilament(i, j, plan.remap[v.extruder - 1]);
    }
  }
  const names = plan.filaments.map((f, i) => syncPreset(fits, [], f, l.selection.filaments[i] ?? l.selection.filaments.at(-1) ?? ''));
  const chosen = await slicer.select({ filaments: names, colours: plan.filaments.map((f) => f.colour.toUpperCase()) });
  return {
    ...presets(),
    synced: { from: p.name, mode: how, slots: plan.filaments.map((f, i) => ({ slot: i + 1, head: f.label, filament: f.name, preset: names[i], colour: f.colour.toUpperCase() })) },
    ...notFound([...missing, ...chosen.missing]),
  };
}

server.registerTool(
  'list_presets',
  {
    title: 'List presets',
    description:
      'Process and filament presets that fit the chosen printer; the person\'s own (from their account, when signed in) are marked yours. search narrows the list (e.g. "PETG", "0.16").',
    inputSchema: { search: z.string().optional() },
  },
  ({ search }) =>
    run(async () => {
      await slicer.engine();
      const words = (search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const hit = (name: string) => words.every((w) => name.toLowerCase().includes(w));
      const l = slicer.lists!;
      return {
        printer: l.selection.printer,
        processes: l.processes.filter((p) => p.compatible !== false && hit(p.name)).map((p) => (p.user ? { name: p.name, yours: true } : p.name)),
        filaments: l.filaments
          .filter((f) => f.compatible !== false && hit(`${f.name} ${f.filamentType ?? ''}`))
          .map((f) => ({ name: f.name, type: f.filamentType, ...(f.user && { yours: true }) })),
      };
    }),
);

server.registerTool(
  'find_settings',
  {
    title: 'Find settings',
    description: 'Looks up OrcaSlicer settings by words, e.g. "wall loops", "infill density", "support". Returns their keys for read_settings and change_settings.',
    inputSchema: { search: z.string() },
  },
  ({ search }) => run(async () => (await slicer.engine(), slicer.find(search))),
);

server.registerTool(
  'read_settings',
  {
    title: 'Read settings',
    description: 'Current values of settings by OrcaSlicer key (e.g. layer_height, wall_loops, sparse_infill_density), with what each one is, its unit and allowed values.',
    inputSchema: { keys: z.array(z.string()).min(1) },
  },
  ({ keys }) => run(async () => (await slicer.engine(), slicer.read(keys))),
);

server.registerTool(
  'change_settings',
  {
    title: 'Change settings',
    description:
      'Changes settings on top of the presets, by OrcaSlicer key: {"wall_loops": 4, "sparse_infill_density": "25%", "enable_support": true}. ' +
      'Values are as OrcaSlicer writes them. null takes a change back. Unknown keys and values that are not numbers or not one of the choices are refused; out of range is set to the nearest allowed value (notes say so).',
    inputSchema: { settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) },
  },
  ({ settings }) =>
    run(async () => {
      await slicer.engine();
      const { applied, refused, notes } = await slicer.change(settings);
      return { applied, ...(refused.length && { refused }), ...(notes.length && { notes }), changedSettings: slicer.overrides };
    }),
);

server.registerTool(
  'slice',
  {
    title: 'Slice',
    description:
      'Slices a plate (or every plate) with the chosen presets and settings and writes the G-code file, with the plate picture for the printer screen. ' +
      'Returns print time, filament use in grams and metres per slot, layers and warnings. ' +
      'out is a .gcode file or a folder; default is beside the model. settings (optional) apply to this slice only.',
    inputSchema: {
      plate: z.number().int().min(0).optional().describe('Plate number, from 0'),
      allPlates: z.boolean().optional().describe('Slice every plate, one G-code file each'),
      out: z.string().optional(),
      settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    },
  },
  ({ plate, allPlates, out, settings }, extra) =>
    run(async () => {
      await slicer.engine();
      const token = extra._meta?.progressToken;
      const plates = allPlates ? [...Array(slicer.model?.plates.length ?? 1).keys()] : [plate ?? 0];
      if (allPlates && out && /\.gcode$/i.test(out)) throw new Error('For every plate, out must be a folder.');
      const once = settings && Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v)]));
      const results = [];
      for (const [n, p] of plates.entries()) {
        let last = -1;
        const progress = token === undefined ? undefined : (pct: number, stage: string) => {
          const overall = Math.floor((n * 100 + pct) / plates.length);
          if (overall === last) return;
          last = overall;
          const message = plates.length > 1 ? `Plate ${p + 1}: ${stage}` : stage;
          extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: overall, total: 100, message } }).catch(() => {});
        };
        const { file, file3mf, result, pictures } = await slicer.slice({ plate: p, out, settings: once }, progress);
        // A plate of an online project: a send goes into its print history, as from the site.
        const origin = projects.current ? await slicer.plateFingerprint(p).then((f) => ({ projectId: projects.current!.id, plate: p, ...f }), () => undefined) : undefined;
        lastSliced = { gcodeFile: file, plate: p, ...(file3mf && { gcode3mfFile: file3mf }), ...(origin && { origin }) };
        results.push({ ...(plates.length > 1 && { plate: p }), gcodeFile: file, ...(file3mf && { gcode3mfFile: file3mf }), ...stats(result), platePictures: pictures });
      }
      return plates.length > 1 ? { plates: results, presets: presets() } : { ...results[0], presets: presets() };
    }),
);

server.registerTool(
  'sliced_picture',
  {
    title: 'Picture of the slice',
    description:
      'A picture of the sliced toolpaths, like the Preview tab: coloured by line type (walls, infill, support...), filament, speed, layer height, line width, flow, layer time, fan speed or temperature, ' +
      'with what each colour means. Show part of the print with fromLayer/toLayer (e.g. toLayer 40 to see inside), leave line types out with hide (e.g. ["Prime tower"]). ' +
      'By default the newest slice. Use it to check a slice, or to show the person.',
    inputSchema: {
      colourBy: z
        .enum(VIEW_TYPES.map((t) => t.id) as [ColourBy, ...ColourBy[]])
        .optional()
        .describe(`What the colours show (default feature = line type): ${VIEW_TYPES.map((t) => `${t.id} (${i18n.t(t.label)})`).join(', ')}`),
      fromLayer: z.number().int().min(1).optional().describe('First layer shown, from 1'),
      toLayer: z.number().int().min(1).optional().describe('Last layer shown (default the top)'),
      hide: z.array(z.string()).optional().describe(`Line types to leave out: ${FEATURES.join(', ')}. Custom (the start G-code's purge line) is always left out, unless hide is [] (everything)`),
      view: z.enum(['iso', 'top', 'front']).optional().describe('Camera: iso (default, like the plate pictures), top or front'),
      size: z.number().int().min(200).max(1600).optional().describe('Pixels across (default 800)'),
      file: z.string().optional().describe('A .gcode file on this computer; default the newest slice'),
    },
  },
  async ({ colourBy, fromLayer, toLayer, hide, view, size, file }) => {
    try {
      const path = file ?? lastSliced?.gcodeFile;
      if (!path) throw new Error('Nothing sliced yet: slice first, or give a G-code file.');
      if (!/\.gcode$/i.test(path)) throw new Error('Give a .gcode file (not a .gcode.3mf).');
      const { picture, about } = drawToolpaths(readFileSync(path, 'utf8'), {
        colourBy: colourBy ?? 'feature',
        fromLayer,
        toLayer,
        hide,
        view: view ?? 'iso',
        size: size ?? 800,
        colours: slicer.lists?.selection.colours ?? [],
      });
      return {
        content: [
          { type: 'image' as const, data: pngOf(picture).toString('base64'), mimeType: 'image/png' },
          { type: 'text' as const, text: JSON.stringify({ file: path, ...about }, null, 1) },
        ],
      };
    } catch (e) {
      return failure(e);
    }
  },
);

/** The plate's layer heights: from its newest slice, else worked out from the settings (null: unknown). */
function layerHeights(plate: number): { z: number[]; fromSlice: boolean } | null {
  if (lastSliced?.plate === plate && existsSync(lastSliced.gcodeFile)) {
    const z = [...readFileSync(lastSliced.gcodeFile, 'utf8').matchAll(/^;Z:([\d.]+)/gm)].map((m) => Number(m[1]));
    if (z.length) return { z, fromSlice: true };
  }
  return null;
}

/** Every plate's layer items, for model_info. */
function layerChanges() {
  return (slicer.model?.plates ?? []).flatMap((_, plate) => {
    const heights = layerHeights(plate);
    return slicer.layerCodes(plate).map((c) => ({ plate, ...(heights && { layer: layerOf(c.z, heights.z) + 1 }), heightMm: round(c.z, 2), does: codeLabel(c) }));
  });
}

server.registerTool(
  'layer_change',
  {
    title: 'Pause or change filament at a layer',
    description:
      'Adds what the layer slider adds on the site, at the start of a layer: a pause (the printer stops until resumed, e.g. to drop in magnets), a filament change (that slot prints from this layer up, ' +
      'when the plate prints with one filament), a colour change (M600, for printers with one nozzle) or custom G-code; or removes it (type remove). One per layer. ' +
      'Give the layer number (from 1; best after a slice, which knows the real layers) or the height in mm. Slice again afterwards.',
    inputSchema: {
      type: z.enum(['pause', 'filament', 'colour', 'custom', 'remove']),
      layer: z.number().int().min(1).optional().describe('Layer number, from 1'),
      heightMm: z.number().positive().optional().describe('Instead of layer: the height in mm (the layer whose top is nearest)'),
      plate: z.number().int().min(0).optional().describe('Plate number, from 0 (default 0)'),
      filament: z.number().int().min(1).optional().describe('For a filament change: the slot to change to'),
      gcode: z.string().optional().describe('For custom: the G-code to run'),
    },
  },
  ({ type, layer, heightMm, plate = 0, filament, gcode }) =>
    run(async () => {
      if (!slicer.model) throw new Error('Open a model first.');
      if ((layer === undefined) === (heightMm === undefined)) throw new Error('Give the layer number or the height in mm (one of them).');
      const heights = layerHeights(plate);
      let z: number;
      const notes: string[] = [];
      if (heightMm !== undefined) z = heights ? heights.z[layerOf(heightMm, heights.z)] : heightMm;
      else if (heights) {
        if (layer! > heights.z.length) throw new Error(`Plate ${plate} has ${heights.z.length} layers.`);
        z = heights.z[layer! - 1];
      } else {
        // Not sliced yet: worked out from the first layer and layer height (objects with their own layer heights differ).
        const { config } = await slicer.fullConfig();
        const first = Number(config.initial_layer_print_height) || 0.2, step = Number(config.layer_height) || 0.2;
        z = round(first + (layer! - 1) * step, 3);
        notes.push(`Not sliced yet, so layer ${layer} was taken as ${z} mm from the layer height; slice first for the real layers.`);
      }
      const slots = slicer.lists?.selection.filaments.length ?? 1;
      if (type === 'filament') {
        if (!filament) throw new Error('Say which filament slot to change to.');
        if (filament > slots) throw new Error(`There ${slots === 1 ? 'is 1 filament slot' : `are ${slots} filament slots`}.`);
        const used = new Set(slicer.model.objects.flatMap((o) => (o.instances.some((i) => i.plate === plate) ? [o.extruder || 1, ...o.volumes.map((v) => v.extruder || o.extruder || 1)] : [])));
        if (!canChangeFilament(slots, [...used])) throw new Error('A filament change works when everything on the plate prints with one filament and there are more slots, as on desktop. This plate already uses several.');
      }
      if (type === 'custom' && !gcode?.trim()) throw new Error('Give the G-code to run.');
      const codes = slicer.layerCodes(plate);
      const at = (c: LayerCode) => heights ? layerOf(c.z, heights.z) === layerOf(z, heights.z) : Math.abs(c.z - z) < 1e-3;
      const rest = codes.filter((c) => !at(c));
      if (type === 'remove' && rest.length === codes.length) throw new Error('There is nothing at that layer.');
      const next = type === 'remove' ? rest : [...rest, newCode(type === 'colour' ? 'colour' : type, z, { filament, colour: type === 'filament' ? slicer.lists?.selection.colours[filament! - 1] : undefined, gcode })].sort((a, b) => a.z - b.z);
      await slicer.setLayerCodes(plate, next);
      return { layerChanges: layerChanges().filter((c) => c.plate === plate), note: 'Slice again so the G-code has it.', ...(notes.length && { notes }) };
    }),
);

server.registerTool(
  'save_project',
  {
    title: 'Save project',
    description:
      'Saves the model with its presets and changed settings as a 3MF project that Cloud Slicer and desktop OrcaSlicer open. ' +
      'Without path it saves the changes back into the 3MF project opened from this computer.',
    inputSchema: { path: z.string().optional().describe('Full path of the .3mf to write; default the 3MF project that was opened') },
  },
  ({ path }) =>
    run(async () => {
      const file = path ?? localProject;
      if (!file) throw new Error('Give the full path of the .3mf to write (no 3MF project from this computer is open).');
      const saved = await slicer.save(file);
      if (!path) return { saved, updated: true };
      return { saved };
    }),
);

const copyArgs = {
  object: z.number().int().min(0).describe('Object number from model_info'),
  copy: z.number().int().min(0).optional().describe('Copy number (default 0)'),
};

server.registerTool(
  'move_object',
  {
    title: 'Move, turn or scale',
    description:
      'Moves, turns or scales one copy of an object. positionMm is [x, y] from the plate\'s front left corner (the object\'s centre); ' +
      'rotationDeg is [x, y, z]; scale is [x, y, z] (1 = full size). Leave out what stays the same.',
    inputSchema: {
      ...copyArgs,
      positionMm: z.array(z.number()).min(2).max(3).optional(),
      rotationDeg: z.array(z.number()).length(3).optional(),
      scale: z.array(z.number().positive()).length(3).optional(),
      plate: z.number().int().min(0).optional().describe('Move it to this plate (from 0); the number after the last plate makes a new one'),
    },
  },
  ({ object, copy, positionMm, rotationDeg, scale, plate }) =>
    run(async () => {
      await slicer.engine();
      const model = await slicer.transform(object, copy ?? 0, {
        ...(positionMm && { offset: positionMm }),
        ...(rotationDeg && { rotation: rotationDeg }),
        ...(scale && { scale }),
        ...(plate !== undefined && { plate }),
      });
      return summary(model);
    }),
);

server.registerTool(
  'set_copies',
  { title: 'Number of copies', description: 'Sets how many copies of an object there are. Run arrange_plate after adding copies.', inputSchema: { object: copyArgs.object, count: z.number().int().min(1).max(200) } },
  ({ object, count }) => run(async () => (await slicer.engine(), summary(await slicer.copies(object, count)))),
);

server.registerTool(
  'set_filament',
  {
    title: 'Choose an object\'s filament',
    description: 'Prints an object, or one part of it, with a filament slot (1 = the first). Slots and their colours come from choose_presets.',
    inputSchema: { object: copyArgs.object, part: z.number().int().min(0).optional().describe('Part number from model_info; leave out for the whole object'), slot: z.number().int().min(1) },
  },
  ({ object, part, slot }) => run(async () => (await slicer.engine(), summary(await slicer.setFilament(object, part, slot)))),
);

server.registerTool(
  'object_settings',
  {
    title: 'Settings for one object',
    description:
      'Settings for one object (or part) only, on top of the plate\'s: e.g. {"wall_loops": 5, "sparse_infill_density": "40%"}, ' +
      'the settings OrcaSlicer\'s object list offers. null takes one back.',
    inputSchema: {
      object: copyArgs.object,
      part: z.number().int().min(0).optional(),
      settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    },
  },
  ({ object, part, settings }) =>
    run(async () => {
      await slicer.engine();
      const { model, refused, notes } = await slicer.objectSettings(object, part, settings);
      return { ...(refused.length && { refused }), ...(notes.length && { notes }), ...summary(model) };
    }),
);

server.registerTool(
  'show_plate',
  {
    title: 'Look at the plate',
    description: 'A picture of a plate with its objects in their filament colours, seen from the front left like OrcaSlicer\'s plate picture.',
    inputSchema: { plate: z.number().int().min(0).optional() },
  },
  async ({ plate }) => {
    try {
      await slicer.engine();
      const picture = await slicer.picture(plate ?? 0);
      if (!picture) return text('The plate is empty.');
      return { content: [{ type: 'image' as const, data: pngOf(picture).toString('base64'), mimeType: 'image/png' }] };
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  'remove_object',
  { title: 'Remove an object', description: 'Removes an object and all its copies.', inputSchema: { object: copyArgs.object } },
  ({ object }) => run(async () => (await slicer.engine(), summary(await slicer.remove(object)))),
);

server.registerTool(
  'arrange_plate',
  {
    title: 'Arrange',
    description: 'Spreads the objects on a plate so none overlap; any that don\'t fit go to new plates. Options are desktop OrcaSlicer\'s Arrange options.',
    inputSchema: {
      plate: z.number().int().min(0).optional(),
      spacingMm: z.number().min(0).optional().describe('Gap between objects; 0 or left out = auto'),
      autoRotate: z.boolean().optional().describe('Turn objects to fit more (desktop "Auto rotate for arrangement")'),
      alignToYAxis: z.boolean().optional().describe('Desktop "Align to Y axis"; left out = on for printers whose bed moves along Y; ignored with autoRotate'),
      multipleMaterialsOnPlate: z.boolean().optional().describe('Desktop "Allow multiple materials on same plate" (default true); false puts objects with different filaments on plates of their own'),
    },
  },
  ({ plate, spacingMm, autoRotate, alignToYAxis, multipleMaterialsOnPlate }) =>
    run(async () => (
      await slicer.engine(),
      summary(await slicer.arrange(plate ?? 0, { spacing: spacingMm, rotate: autoRotate, alignY: alignToYAxis, multiMaterial: multipleMaterialsOnPlate }))
    )),
);

server.registerTool(
  'auto_orient',
  { title: 'Auto orient', description: 'Turns an object so it prints with the least overhang, like OrcaSlicer\'s Orient.', inputSchema: { object: copyArgs.object } },
  ({ object }) => run(async () => (await slicer.engine(), summary(await slicer.orient(object)))),
);

server.registerTool(
  'sign_in',
  {
    title: 'Sign in to Cloud Slicer',
    description:
      'Connects the person\'s Cloud Slicer account (their saved presets and printers). Returns a link and a code: ask the person to open the link ' +
      '(signed in on the site), check the code matches and tap Connect. Then call account to see that it worked. No password goes through here.',
    inputSchema: {},
  },
  () =>
    run(async () => {
      if (account.signedIn) return { alreadySignedIn: true, ...(await account.status()) };
      const p = await account.start();
      return {
        link: p.link,
        code: p.code,
        expiresInMinutes: Math.round((p.expiresAt - Date.now()) / 60000),
        tell: `Open ${p.link} , check it shows ${p.code}, and tap Connect.`,
      };
    }),
);

server.registerTool(
  'account',
  {
    title: 'Account',
    description:
      'Who is signed in to Cloud Slicer, or whether a sign-in is still waiting for the person to tap Connect. ' +
      'Also addOn: this add-on\'s version, and when a newer one is out, how the person installs it (it doesn\'t update by itself).',
    inputSchema: {},
  },
  () =>
    run(async () => {
      const u = await updates.available();
      return { ...(await account.status()), addOn: u ? { ...u, updateAvailable: true } : { version: updates.version, updateAvailable: false } };
    }),
);

server.registerTool(
  'sign_out',
  { title: 'Sign out', description: 'Signs out of Cloud Slicer here and ends the session on the site.', inputSchema: {} },
  () => run(async () => (await account.signOut(), { signedIn: false })),
);

/** Not an error: the action waits for the person's yes in the chat (see `asker`). */
class NeedsYes extends Error {
  readonly answer: Record<string, unknown>;
  constructor(answer: Record<string, unknown>) {
    super('waiting for a yes');
    this.answer = answer;
  }
}

/** Codes for a yes given in the chat (apps that can't show a popup), each for one exact action. */
const chatYes = new Map<string, { action: string; until: number }>();
const CHAT_YES_MS = 5 * 60_000;

/**
 * Asks the person and answers whether they said yes. Where the app can show it, on
 * screen (MCP elicitation: an Accept popup). Where it can't (Claude on a phone, through
 * Claude Desktop), the first call does nothing and hands back a one-time code: Claude asks
 * in the chat, and only a second call with the same action and that code goes ahead.
 */
function asker(tool: string, args: Record<string, unknown>, code: string | undefined) {
  const action = JSON.stringify([tool, Object.entries(args).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))]);
  return async (message: string): Promise<boolean> => {
    if (server.server.getClientCapabilities()?.elicitation) {
      const answer = await server.server.elicitInput({ message: `${message}\nAccept to go ahead, Decline to stop.`, requestedSchema: { type: 'object', properties: {} } });
      return answer.action === 'accept';
    }
    const now = Date.now();
    for (const [k, v] of chatYes) if (v.until < now) chatYes.delete(k);
    const given = code && chatYes.get(code);
    if (given && given.action === action) {
      chatYes.delete(code!);
      return true;
    }
    const fresh = String(randomInt(100000, 1000000));
    chatYes.set(fresh, { action, until: now + CHAT_YES_MS });
    throw new NeedsYes({
      done: false,
      askThePerson: message,
      confirm: fresh,
      note: `Nothing was done yet. Ask the person this question in your reply, in plain words, without the code. Only if they say yes, call ${tool} again with exactly the same arguments plus this confirm (once, within 5 minutes). If they say no, leave it.`,
    });
  };
}

const confirmArg = z
  .string()
  .optional()
  .describe('Only the code an earlier answer gave, and only after the person said yes to it in the chat');

server.registerTool(
  'online_projects',
  {
    title: 'Your online projects',
    description:
      'The person\'s online projects (the site\'s Online projects window; the files are in their Google Drive), newest first: name, when changed, plates, which plates were printed. Needs sign_in.',
    inputSchema: {},
  },
  () => run(() => projects.list()),
);

server.registerTool(
  'open_online_project',
  {
    title: 'Open an online project',
    description:
      'Opens one of the person\'s online projects (name from online_projects) from their Google Drive, with its presets and settings. ' +
      'Like opening it on another computer: a site tab with it open only views it from then on. ' +
      'To update it: change it here (open_model with add puts more models in, remove_object takes them out, choose_presets, change_settings, set_filament...), then save_online_project. Needs sign_in.',
    inputSchema: { project: z.string().describe('Project name from online_projects') },
  },
  ({ project }) =>
    run(async () => {
      const { notes } = await projects.open(project);
      localProject = null;
      return { project: projects.current?.name, ...summary(slicer.model), presets: presets(), ...(notes.length && { notes }) };
    }),
);

server.registerTool(
  'save_online_project',
  {
    title: 'Save to online projects',
    description:
      'Saves what is open to the person\'s online projects, in their Google Drive: over the online project it was opened from; ' +
      'with project, over another existing online project (what was in it is replaced by what is open, e.g. a model from this computer or the chat); or (asNew, or a file from this computer) as a new one with name. ' +
      'name with an existing project renames it too. Asks the person first, every time. Refused when the project was changed elsewhere since it was opened. Needs sign_in.',
    inputSchema: {
      name: z.string().optional().describe('Name for a new project, or a new name for the one saved over (default: its own name)'),
      project: z.string().optional().describe('An existing online project (name from online_projects) to save over, when it is not the one open'),
      asNew: z.boolean().optional().describe('Save as a new project even when an online project is open'),
      confirm: confirmArg,
    },
  },
  ({ name, project, asNew, confirm }) => run(() => projects.save({ name, project, asNew }, asker('save_online_project', { name, project, asNew }, confirm))),
);

server.registerTool(
  'project_history',
  {
    title: 'Print history',
    description:
      'An online project\'s print history (default the open one), newest first: which plate, sent or uploaded to which printer, and how it ended (printed, failed, stopped). ' +
      'Plates sent from here with send_to_printer go into it too, as from the site. Needs sign_in.',
    inputSchema: { project: z.string().optional().describe('Project name from online_projects; default the open one') },
  },
  ({ project }) => run(() => projects.history(project)),
);

server.registerTool(
  'printers',
  {
    title: 'Your printers',
    description: 'The printers in the person\'s Cloud Slicer account (the site\'s Device tab). Needs sign_in.',
    inputSchema: {},
  },
  () => run(async () => (await printers.list()).map((p) => ({ name: p.name, ...(p.preset && { preset: p.preset }), through: p.kind === 'bridge' ? 'bridge' : 'direct' }))),
);

server.registerTool(
  'printer_status',
  {
    title: 'Printer status',
    description:
      'How one of the person\'s printers is doing: printing or not, progress, temperatures, homed axes, the filaments it has loaded, and "sent": the commands this add-on sent it lately and whether each finished, failed (and why) or is still running. ' +
      'Problems, as the site\'s Device tab shows them: attention (one line saying where to look; absent when all is well), errors (the printer\'s own, in its maker\'s words with the error code), ' +
      'problem (the firmware is not ready), message (why the print stopped or paused), consoleErrors (Klipper\'s error lines, with minutesAgo, including ones from before you looked), activity (what it is busy with). ' +
      'Call it when a print pauses, stops or anything looks wrong, and tell the person what the printer says. ' +
      'Each filament slot has material (PLA), subType (Matte, Basic, Silk...), brand, colour, loaded, tagged (read from the spool\'s tag), nozzle, ' +
      'name (brand + material + subType, e.g. "Snapmaker PLA Matte") and preset: the filament preset the slicer would use for it, matched like desktop OrcaSlicer\'s Sync filaments ' +
      '(the preset of that name, else Generic <material>, else the closest of that material) for the printer chosen in the slicer (presetsFor). ' +
      'To slice for what is loaded, call choose_presets with fromPrinter (it does this matching for every slot in one step). Needs sign_in.',
    inputSchema: { printer: z.string().optional().describe('Printer name from printers; can be left out with only one printer') },
  },
  ({ printer }) =>
    run(async () => {
      const p = await printers.find(printer);
      // The slicer's lists match presets; when the engine can't start, the status still comes back without them.
      const l = await slicer.engine().then(() => slicer.lists, () => null);
      const fits = l?.filaments.filter((f) => f.compatible !== false) ?? [];
      const presetFor = l ? (f: PrinterFilament) => syncPreset(fits, [], f, '') : undefined;
      const status = await printers.status(p.id, presetFor);
      if (!l || !status.filaments) return status;
      const other = p.preset && p.preset !== l.selection.printer;
      return {
        ...status,
        presetsFor: l.selection.printer,
        ...(other && { presetsNote: `The presets fit ${l.selection.printer}, the printer chosen in the slicer. This printer's preset is ${p.preset}: choose_presets with it, then printer_status again for its own filament presets.` }),
      };
    }),
);

server.registerTool(
  'send_to_printer',
  {
    title: 'Send to printer',
    description:
      'Uploads G-code (by default the newest slice) to one of the person\'s printers. With print: true it then starts printing, but only after the person says yes ' +
      '(on screen, or in the chat with a one-time code), every time; never set print without them asking for a print. Without print it only uploads (the printer does not move). Needs sign_in.',
    inputSchema: {
      printer: z.string().optional().describe('Printer name from printers; can be left out with only one printer'),
      file: z.string().optional().describe('G-code or .gcode.3mf on this computer; default the newest slice'),
      print: z.boolean().optional().describe('Start printing after the upload (asks the person first). Default false: upload only'),
      confirm: confirmArg,
    },
  },
  ({ printer, file, print, confirm }, extra) =>
    run(async () => {
      const path = file ?? lastSliced?.gcode3mfFile ?? lastSliced?.gcodeFile;
      if (!path) throw new Error('Nothing to send yet: slice first, or give a file.');
      const token = extra._meta?.progressToken;
      let last = -1;
      const progress = (f: number) => {
        const pct = Math.floor(f * 100);
        if (token === undefined || pct === last) return;
        last = pct;
        extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: pct, total: 100, message: 'Uploading' } }).catch(() => {});
      };
      // The newest slice of an online project's plate: tagged and recorded like a send from the site (lib/prints.ts).
      const origin = lastSliced?.origin && (path === lastSliced.gcodeFile || path === lastSliced.gcode3mfFile) ? lastSliced.origin : undefined;
      const printId = origin && newPrintId();
      return printers.send(printer, path, {
        start: Boolean(print),
        progress,
        // As the site: a plain G-code carries the tag line; a .gcode.3mf goes as it is and is still recorded.
        ...(printId && /\.gcode$/i.test(path) && { tag: (f: Blob) => withPrintTag(f, { ...origin!, printId }) }),
        ...(printId && { sent: (to: Parameters<OnlineProjects['recordSend']>[2]) => void projects.recordSend(origin!, printId, to) }),
        confirm: ({ printer: name, file: shown, slots }) =>
          asker('send_to_printer', { printer, file: path, print }, confirm)(`Start printing ${shown} on ${name}? The printer heats up and moves.` + (slots.length ? `\n${slots.map((s) => `• ${s}`).join('\n')}` : '')),
      });
    }),
);

server.registerTool(
  'printer_camera',
  {
    title: 'Camera picture',
    description:
      'Still pictures from one of the person\'s printers\' cameras, one from each camera it has (or one named camera): look before asking to print (is the plate clear?) or to see how a print is going. Needs sign_in.',
    inputSchema: {
      printer: z.string().optional().describe('Printer name from printers; can be left out with only one printer'),
      camera: z.string().optional().describe('One camera by name; default every camera the printer has'),
    },
  },
  async ({ printer, camera }) => {
    try {
      await syncAccount();
      const r = await printers.camera(printer, camera);
      return {
        content: [
          ...r.shots.flatMap((x) => [
            { type: 'text' as const, text: `${r.printer}, ${x.camera}, just now:` },
            { type: 'image' as const, data: x.data.toString('base64'), mimeType: x.mimeType },
          ]),
          ...(r.failed.length ? [{ type: 'text' as const, text: `No picture from ${r.failed.join('; ')}.` }] : []),
        ],
      };
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  'printer_files',
  {
    title: 'Files on a printer',
    description: 'The G-code files on one of the person\'s printers, newest first (for printer_control print_file). Needs sign_in.',
    inputSchema: { printer: z.string().optional().describe('Printer name from printers; can be left out with only one printer') },
  },
  ({ printer }) => run(() => printers.files(printer)),
);

server.registerTool(
  'bridges',
  {
    title: 'Your bridges',
    description:
      'The bridges in the person\'s account (the small app on a computer, or on the printer itself, that connects printers to Cloud Slicer; the site\'s Printers & bridges): ' +
      'running or not, version, and updateAvailable when a newer version is out (update_bridge installs it). Needs sign_in.',
    inputSchema: {},
  },
  () => run(() => printers.bridges()),
);

server.registerTool(
  'update_bridge',
  {
    title: 'Update a bridge',
    description:
      'The site\'s Update now for one of the person\'s bridges: it downloads its newest version, checks it is signed by Cloud Slicer, and restarts into it (a few seconds; a running print goes on). ' +
      'Asks the person first, every time (on screen, or in the chat with a one-time code). Only when the person asks, or says yes after you offer it. Needs sign_in.',
    inputSchema: {
      bridge: z.string().optional().describe('Bridge name from bridges; can be left out with only one bridge'),
      confirm: confirmArg,
    },
  },
  ({ bridge, confirm }) => run(() => printers.updateBridge(bridge, asker('update_bridge', { bridge }, confirm))),
);

const axis = z.enum(['x', 'y', 'z']);
server.registerTool(
  'printer_control',
  {
    title: 'Control a printer',
    description:
      'The site\'s Device tab controls for one of the person\'s printers. Anything that heats, moves, starts, resumes or stops a print asks the person first, every time (on screen, or in the chat with a one-time code where the app can\'t show a popup); ' +
      'only do what the person asked for. Actions: print_file {file} (a file already on the printer), pause, resume, stop, skip_object {object}, ' +
      'home {axes?}, move {axis, mm}, extrude {mm, negative pulls back}, motors_off, heat {heater: "bed", "nozzle" or a name from printer_status, target °C, 0 = off}, ' +
      'fan {fan?, percent}, light {on}, speed {percent}, flow {percent}; Snapmaker U1 tool heads 1-4: load_filament {head}, unload_filament {head}, ' +
      'set_head_filament {head, material, colour?, brand?, subType? (e.g. Matte, Basic, Silk; printer_status shows each head\'s)}, pick_head {head}, park_head {head}. Needs sign_in.',
    inputSchema: {
      printer: z.string().optional().describe('Printer name from printers; can be left out with only one printer'),
      action: z.enum([
        'print_file', 'pause', 'resume', 'stop', 'skip_object', 'home', 'move', 'extrude', 'motors_off', 'heat', 'fan', 'light', 'speed', 'flow',
        'load_filament', 'unload_filament', 'set_head_filament', 'pick_head', 'park_head',
      ]),
      file: z.string().optional(),
      object: z.string().optional().describe('Object name, as the printer\'s Skip objects list shows it'),
      axes: z.array(axis).optional(),
      axis: axis.optional(),
      mm: z.number().optional(),
      heater: z.string().optional(),
      target: z.number().optional(),
      fan: z.string().optional(),
      light: z.string().optional(),
      on: z.boolean().optional(),
      percent: z.number().optional(),
      head: z.number().int().min(1).max(4).optional(),
      material: z.string().optional(),
      colour: z.string().optional().describe('#RRGGBB'),
      brand: z.string().optional(),
      subType: z.string().optional(),
      confirm: confirmArg,
    },
  },
  ({ printer, confirm, ...c }) => run(() => printers.control(printer, c, asker('printer_control', { printer, ...c }, confirm))),
);

await server.connect(new StdioServerTransport());
const stop = async () => {
  printers.close();
  projects.close();
  await slicer.close();
  process.exit(0);
};
process.stdin.on('close', stop);
process.on('SIGTERM', stop);
