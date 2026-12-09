// The signed-in person's printers (the Device tab's, from their account): how one
// is doing, and sending a file to it, with the site's own printer code
// (device/session.ts, link/bridge.ts, the printer add-ons, device/print-plan.ts).
// A printer behind a bridge is reached through the relay with the site's ticket,
// like the Device tab; Node has no WebRTC, so uploads go through the relay.
//
// Nothing here starts a print on its own: server.ts asks the person first, every time.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Device } from '../../web/src/account/api';
import { uploadName } from '../../web/src/device/commands';
import { metaFromMoonraker, readGcode3mf, readGcodeMeta } from '../../web/src/device/gcode-meta';
import { excludeObjectGcode, extrudeGcode, fanGcode, homeGcode, jogGcode, lightGcode, motorsOffGcode, setHeaterGcode, speedFactorGcode, flowFactorGcode } from '../../web/src/device/commands';
import { dialect, takesCommands } from '../../web/src/device/addons';
import { feedGcode, filamentConfigGcode, parkHeadGcode, pickHeadGcode, U1_LIGHT, u1Heads, u1LightGcode } from '../../web/src/device/addons/u1';
import { printObjects } from '../../web/src/device/objects';
import { BridgeLink } from '../../web/src/device/link/bridge';
import { DirectLink } from '../../web/src/device/link/direct';
import type { UploadStage } from '../../web/src/device/link/types';
import { printPlan } from '../../web/src/device/print-plan';
import { bridgeFromDevice, printerFromDevice, runCalls, type SavedBridge, type SavedPrinter } from '../../web/src/device/saved';
import type { BridgeStatus } from '../../web/src/device/link/types';
import { PrinterSession, RpcError, type ConnState, type ConsoleLine } from '../../web/src/device/session';
import { fans, heaters, job, klippyMessage, klippyState, lights, motion, type KlipperObjects } from '../../web/src/device/status';
import type { PrinterError } from '../../web/src/device/addons';
import { isLoaded, printerFilaments, type PrinterFilament } from '../../web/src/lib/filament-sync';
import { ApiError, type Account } from './account';

/** How long to wait for a printer to come online before saying it can't be reached. */
const CONNECT_MS = 30_000;
/** A printer's connection stays open this long after the last use (status, then send, costs one connection). */
const KEEP_MS = 60_000;

class Declined extends Error {}

/** Pictures at most per camera call without a name, so a printer with many cameras can't flood the chat. */
const MAX_CAMERAS = 4;

/** How long a look right after connecting waits for the errors the printer holds. */
const ERRORS_MS = 5_000;

/** Klipper's error lines kept for printer_status: how many, and for how long. */
const CONSOLE_KEPT = 10;
const CONSOLE_MS = 2 * 60 * 60_000;
/** Lines of the printer's console history read on connecting (server.gcode_store), for errors from before the add-on looked. */
const CONSOLE_HISTORY = 200;

/** How long a control waits for the printer before answering that it is still running. */
const WAIT_MS = Number(process.env.CLOUD_SLICER_WAIT_MS) || 20_000;

/** One Device tab control (server.ts printer_control). */
export interface Control {
  action:
    | 'print_file' | 'pause' | 'resume' | 'stop' | 'skip_object'
    | 'home' | 'move' | 'extrude' | 'motors_off' | 'heat' | 'fan' | 'light' | 'speed' | 'flow'
    | 'load_filament' | 'unload_filament' | 'set_head_filament' | 'pick_head' | 'park_head';
  file?: string;
  object?: string;
  axes?: ('x' | 'y' | 'z')[];
  axis?: 'x' | 'y' | 'z';
  mm?: number;
  heater?: string;
  target?: number;
  fan?: string;
  light?: string;
  on?: boolean;
  percent?: number;
  head?: number;
  material?: string;
  subType?: string;
  brand?: string;
  colour?: string;
}

interface Live {
  printer: SavedPrinter;
  session: PrinterSession;
  state: ConnState;
  message: string;
  objects: KlipperObjects;
  errors: PrinterError[];
  /** Klipper's error lines ("!!"), newest last, from the console history and while connected. */
  consoleErrors: ConsoleLine[];
  ready: Promise<void>;
  timer?: NodeJS.Timeout;
  /** Commands still waiting for the printer's answer: the connection stays open meanwhile. */
  busy: number;
  /** What the printer's bridge says about itself (version, build), for a printer behind one. */
  bridge?: BridgeStatus;
}

/** A command the add-on sent, so printer_status can say whether it finished. */
interface Sent {
  what: string;
  at: number;
  state: 'running' | 'done' | 'failed' | 'unknown';
  why?: string;
}
const SENT_KEPT = 5;
const SENT_MS = 30 * 60_000;

export class Printers {
  private live = new Map<string, Live>();
  private tickets = new Map<string, { ticket: string; expiresAt: number }>();

  constructor(private account: Account) {}

  /** The account's printers (bridges themselves are left out). */
  async list(): Promise<SavedPrinter[]> {
    const { devices } = await this.account.api<{ devices: Device[] }>('/devices');
    return devices.map(printerFromDevice).filter((p): p is SavedPrinter => p !== null);
  }

  /** The printer named `which` (its name, or id); with one printer, that one. */
  async find(which?: string): Promise<SavedPrinter> {
    const all = await this.list();
    if (!all.length) throw new Error('This account has no printers yet. Add one in the Device tab on the site.');
    if (!which) {
      if (all.length === 1) return all[0];
      throw new Error(`Say which printer: ${all.map((p) => p.name).join(', ')}.`);
    }
    const w = which.trim().toLowerCase();
    const found = all.find((p) => p.id === which || p.name.toLowerCase() === w) ?? all.find((p) => p.name.toLowerCase().includes(w));
    if (!found) throw new Error(`No printer called "${which}". The account has: ${all.map((p) => p.name).join(', ')}.`);
    return found;
  }

  /** Connects (or reuses the open connection) and waits until the printer answers. */
  private async connect(p: SavedPrinter): Promise<Live> {
    const open = this.live.get(p.id);
    if (open && open.state !== 'offline') {
      this.keep(open);
      await open.ready;
      return open;
    }
    open?.session.stop();
    const { apiKey } = await this.account.api<{ apiKey: string | null }>(`/devices/${encodeURIComponent(p.id)}/secret`);
    const secret = apiKey ?? '';
    const link =
      p.kind === 'direct'
        ? new DirectLink(p.url, secret)
        : new BridgeLink({
            relay: p.relay,
            bridgeId: p.bridgeId,
            key: secret,
            printer: p.printer,
            ticket: () => this.ticket(p.relay, p.bridgeId),
          });
    let settle!: (e?: Error) => void;
    const live: Live = {
      printer: p,
      state: 'connecting',
      message: '',
      objects: {},
      errors: [],
      consoleErrors: [],
      busy: 0,
      ready: new Promise<void>((ok, fail) => (settle = (e) => (e ? fail(e) : ok()))),
      session: null as unknown as PrinterSession,
    };
    const timer = setTimeout(() => settle(new Error(`${p.name} didn't answer: ${live.message || 'no answer'}.`)), CONNECT_MS);
    live.session = new PrinterSession(link, {
      onState: (state, message) => {
        live.state = state;
        live.message = message;
        if (state === 'online') {
          clearTimeout(timer);
          settle();
        }
      },
      onObjects: (o) => (live.objects = o),
      onFacts: () => {},
      onConsole: (line) => line.kind === 'error' && keepConsoleError(live, line),
      onFilesChanged: () => {},
      onErrors: (e) => (live.errors = e),
      onBridge: (b) => (live.bridge = b),
    });
    this.live.set(p.id, live);
    live.session.start();
    try {
      await live.ready;
    } catch (e) {
      this.drop(p.id);
      throw e;
    }
    // The first status arrives just after the handshake; the errors the printer holds (a U1's
    // exceptions) and its console history take one more round trip: a look straight after
    // connecting must not say "no errors" before they are in.
    for (let i = 0; i < 20 && !Object.keys(live.objects).length; i++) await new Promise((r) => setTimeout(r, 100));
    await Promise.race([Promise.all([live.session.errorsRead(), this.consoleHistory(live)]), new Promise((r) => setTimeout(r, ERRORS_MS))]);
    this.keep(live);
    return live;
  }

  /**
   * Klipper's error lines from the printer's console history (Moonraker's server.gcode_store),
   * so an error from before the add-on connected (a print stopped by "Move out of range")
   * still shows. A bridge from before it passed the call on refuses it: then only lines
   * from while connected show.
   */
  private async consoleHistory(live: Live) {
    try {
      const r = await live.session.rpc<{ gcode_store?: { message?: string; time?: number; type?: string }[] }>('server.gcode_store', { count: CONSOLE_HISTORY });
      for (const g of r?.gcode_store ?? []) {
        if (g.type !== 'response' || typeof g.message !== 'string' || !/^!!/.test(g.message)) continue;
        keepConsoleError(live, { at: typeof g.time === 'number' ? g.time * 1000 : Date.now(), kind: 'error', text: g.message.replace(/^!!\s?/, '') });
      }
    } catch {
      /* not passed on by an older bridge, or not a Moonraker printer */
    }
  }

  /** The site's relay ticket for the bridge; null when the site uses none (as the Device tab: state/device.ts). */
  private async ticket(relay: string, bridgeId: string) {
    // A ticket lasts an hour: kept and used again (the site counts them per day).
    const kept = this.tickets.get(bridgeId);
    if (kept && kept.expiresAt - Date.now() > 5 * 60_000) return kept;
    try {
      const t = await this.account.api<{ ticket: string; expiresAt: number }>('/relay/ticket', { method: 'POST', body: JSON.stringify({ relay, bridgeId }) });
      this.tickets.set(bridgeId, t);
      return t;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 503 || e.status === 404)) return null;
      throw e;
    }
  }

  private sentByPrinter = new Map<string, Sent[]>();

  private sent(printerId: string, what: string): Sent {
    const now = Date.now();
    const list = (this.sentByPrinter.get(printerId) ?? []).filter((x) => x.state === 'running' || now - x.at < SENT_MS);
    const entry: Sent = { what, at: now, state: 'running' };
    list.push(entry);
    this.sentByPrinter.set(printerId, list.slice(-SENT_KEPT));
    return entry;
  }

  /** What the add-on sent to this printer lately, newest last, for printer_status. */
  recent(printerId: string) {
    const now = Date.now();
    return (this.sentByPrinter.get(printerId) ?? [])
      .filter((x) => x.state === 'running' || now - x.at < SENT_MS)
      .map((x) => ({
        command: x.what,
        secondsAgo: Math.round((now - x.at) / 1000),
        result: x.state === 'unknown' ? "unknown: the printer didn't answer before the connection dropped; check the printer" : x.state,
        ...(x.why && x.state === 'failed' && { why: x.why }),
      }));
  }

  private keep(l: Live) {
    if (l.timer) clearTimeout(l.timer);
    l.timer = setTimeout(() => this.drop(l.printer.id), KEEP_MS);
    l.timer.unref?.();
  }

  private drop(id: string) {
    const l = this.live.get(id);
    if (!l) return;
    if (l.busy) return this.keep(l);
    if (l.timer) clearTimeout(l.timer);
    l.session.stop();
    this.live.delete(id);
  }

  close() {
    for (const id of [...this.live.keys()]) this.drop(id);
  }

  private newest = new Map<string, { build: number; at: number }>();

  /** The newest bridge build the relay has (its downloads.json, as the Device tab reads it); 0 when it can't tell. */
  async newestBridge(relay: string): Promise<number> {
    const kept = this.newest.get(relay);
    if (kept && Date.now() - kept.at < 10 * 60_000) return kept.build;
    const build = await fetch(`${relay.replace(/\/+$/, '')}/downloads.json`, { signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? (r.json() as Promise<{ build?: unknown }>) : {}))
      .then((d: { build?: unknown }) => Number(d.build) || 0)
      .catch(() => 0);
    this.newest.set(relay, { build, at: Date.now() });
    return build;
  }

  /** The account's bridges (the Device tab's Printers & bridges). */
  async bridgeList(): Promise<SavedBridge[]> {
    const { devices } = await this.account.api<{ devices: Device[] }>('/devices');
    return devices.map(bridgeFromDevice).filter((b): b is SavedBridge => b !== null);
  }

  /** The bridge named `which` (its name, or id); with one bridge, that one. */
  private async findBridge(which?: string): Promise<SavedBridge> {
    const all = await this.bridgeList();
    if (!all.length) throw new Error('This account has no bridges. Printers reached directly have none to update.');
    if (!which) {
      if (all.length === 1) return all[0];
      throw new Error(`Say which bridge: ${all.map((b) => b.name).join(', ')}.`);
    }
    const w = which.trim().toLowerCase();
    const exact = w && all.find((b) => b.id === which || b.name.toLowerCase() === w);
    if (exact) return exact;
    const near = w ? all.filter((b) => b.name.toLowerCase().includes(w)) : [];
    if (near.length === 1) return near[0];
    if (near.length > 1) throw new Error(`More than one bridge fits "${which}": say which, ${near.map((b) => b.name).join(', ')}.`);
    throw new Error(`No bridge called "${which}". The account has: ${all.map((b) => b.name).join(', ')}.`);
  }

  /**
   * Opens a link to the bridge itself (no printer), like the Device tab's Printers & bridges,
   * and hands `fn` the link and what the bridge says about itself; closed afterwards.
   */
  private async withBridge<T>(b: SavedBridge, fn: (link: BridgeLink, status: BridgeStatus) => Promise<T>): Promise<T> {
    const { apiKey } = await this.account.api<{ apiKey: string | null }>(`/devices/${encodeURIComponent(b.id)}/secret`);
    let said!: (s: BridgeStatus) => void;
    const first = new Promise<BridgeStatus>((ok) => (said = ok));
    const link = new BridgeLink({ relay: b.relay, bridgeId: b.bridgeId, key: apiKey ?? '', printer: '', ticket: () => this.ticket(b.relay, b.bridgeId) });
    try {
      await link.open({ onMessage: () => {}, onClose: () => {}, onBridge: (s) => said(s) });
      // The relay says right away whether the bridge is connected to it.
      let timer: NodeJS.Timeout | undefined;
      const status = await Promise.race([first, new Promise<BridgeStatus>((ok) => (timer = setTimeout(() => ok({ agent: 'offline', printers: [] }), 15_000)))]);
      clearTimeout(timer);
      return await fn(link, status);
    } finally {
      link.close();
    }
  }

  private async describeBridge(b: SavedBridge, s: BridgeStatus) {
    const online = s.agent === 'online';
    const built = Number(s.build) || 0;
    const newest = online && built ? await this.newestBridge(b.relay) : 0;
    return {
      bridge: b.name,
      running: online,
      ...(s.place === 'printer' && { on: 'the printer itself' }),
      ...(online && s.version && { version: `${s.version}${s.change ? `.${s.change}` : ''}` }),
      ...(built && { builtAt: new Date(built * 1000).toISOString().slice(0, 10) }),
      ...(online && built && newest && { updateAvailable: newest > built }),
      ...(online && s.printers.length && { printers: s.printers.map((p) => p.name) }),
      ...(!online && { note: 'Not running or not connected: it can only be updated while it runs.' }),
    };
  }

  /** Each bridge: running or not, its version, and whether a newer one is out. */
  async bridges() {
    const all = await this.bridgeList();
    return Promise.all(all.map((b) => this.withBridge(b, (_, s) => this.describeBridge(b, s)).catch((e: Error) => ({ bridge: b.name, running: false, note: e.message }))));
  }

  /**
   * The Device tab's Update now: the bridge downloads its newest version, checks its
   * signature and restarts into it (apps/device-bridge/update.go). Asked first, every time.
   */
  async updateBridge(which: string | undefined, confirm: (what: string) => Promise<boolean>) {
    const b = await this.findBridge(which);
    const running = (now: Awaited<ReturnType<Printers['describeBridge']>>) => {
      if (!now.running) throw new Error(`${b.name} isn't running, so it can't update. Start it on its computer (or printer) first.`);
      return now.updateAvailable !== false;
    };
    // Looked at, then asked with no link held open (the yes can take minutes), then looked at again and updated.
    const before = await this.withBridge(b, (_, s) => this.describeBridge(b, s));
    if (!running(before)) return { ...before, updating: false, note: 'Already the newest version.' };
    const ok = await confirm(`Update the bridge "${b.name}" to the newest version? It restarts for a few seconds; a print that is running goes on.`);
    if (!ok) return { bridge: b.name, updating: false, note: 'Not updated: the person did not say yes.' };
    return this.withBridge(b, async (link, s) => {
      if (!running(await this.describeBridge(b, s))) return { bridge: b.name, updating: false, note: 'Already the newest version.' };
      // Open printer connections ride through the restart: the session reconnects when the bridge is back.
      const r = await link.manage<{ updating?: boolean; upToDate?: boolean; build?: number }>('bridge.update', {}, 6 * 60_000);
      if (r.upToDate) return { bridge: b.name, updating: false, note: 'Already the newest version.' };
      return { bridge: b.name, updating: true, note: 'Downloaded and checked; it is restarting into the new version. Call bridges in a minute to see it running again.' };
    });
  }

  /**
   * Still pictures from the printer's cameras: one named camera, or every camera it has.
   * Moonraker's cameras first; a printer without one uses its add-on's camera (the U1's
   * own, which only writes frames for a while after it is asked to).
   */
  async camera(which?: string, name?: string): Promise<{ printer: string; shots: { camera: string; data: Buffer; mimeType: string }[]; failed: string[] }> {
    const p = await this.find(which);
    const l = await this.connect(p);
    const s = l.session;
    const cams = (await s.webcams()).filter((c) => c.snapshotUrl);
    const hint = s.addons.find((a) => a.camera)?.camera;
    const list = cams.length ? cams.map((c) => ({ name: c.name, url: c.snapshotUrl })) : hint ? [{ name: hint.name, url: hint.snapshotUrl }] : [];
    if (!list.length) throw new Error(`${p.name} has no camera with still pictures.`);
    const picked = name ? list.filter((c) => c.name.toLowerCase() === name.toLowerCase()) : list.slice(0, MAX_CAMERAS);
    if (!picked.length) throw new Error(`No camera called ${name}. ${p.name} has: ${list.map((c) => c.name).join(', ')}.`);
    const wake = !cams.length && hint?.keepalive;
    if (wake) {
      await s.rpc(wake.method, wake.params, 15_000).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }
    const shots: { camera: string; data: Buffer; mimeType: string }[] = [];
    const failed: string[] = [];
    for (const cam of picked) {
      let last: unknown;
      for (let i = 0; i < (wake ? 4 : 1); i++) {
        try {
          const blob = await s.link.snapshot(cam.url);
          shots.push({ camera: cam.name, data: Buffer.from(await blob.arrayBuffer()), mimeType: blob.type || 'image/jpeg' });
          last = undefined;
          break;
        } catch (e) {
          last = e;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      if (last) failed.push(`${cam.name}: ${(last as Error).message}`);
    }
    this.keep(l);
    if (!shots.length) throw new Error(`${p.name}'s camera didn't send a picture (${failed.join('; ')}).`);
    return { printer: p.name, shots, failed };
  }

  /** How the printer is doing: what it prints, temperatures, its filaments, its errors. */
  /** The filaments the printer has, slot by slot (choose_presets fromPrinter). */
  async filaments(which?: string) {
    const p = await this.find(which);
    const l = await this.connect(p);
    const fil = l.session.addons.find((a) => a.filaments)?.filaments;
    if (!fil) throw new Error(`${p.name} doesn't say which filaments it has loaded.`);
    return { printer: p, slots: fil.read(l.objects) };
  }

  /**
   * How the printer is doing. `presetFor` names the filament preset the slicer
   * would use for each loaded filament (server.ts, from the engine's lists).
   */
  async status(which?: string, presetFor?: (f: PrinterFilament) => string) {
    const p = await this.find(which);
    const l = await this.connect(p);
    const sent = this.recent(p.id);
    // An older bridge may not pass on everything (errors from before the add-on looked, for one): say when a newer one is out.
    const built = Number(l.bridge?.build) || 0;
    const newer = p.kind === 'bridge' && built > 0 && (await this.newestBridge(p.relay)) > built;
    return {
      ...describe(l, presetFor),
      ...(sent.length && { sent }),
      ...(newer && { bridgeUpdate: 'A newer version of this printer\'s bridge is out. Offer the person to update it (update_bridge); it restarts for a few seconds and a running print goes on.' }),
    };
  }

  /**
   * Uploads `file` to the printer. With `start`, then starts it, after `confirm`
   * (the person's yes) answers true; refused when the printer is busy or a
   * filament has nothing it can print from.
   */
  async send(
    which: string | undefined,
    file: string,
    opts: {
      start: boolean;
      confirm?: (plan: { printer: string; file: string; slots: string[] }) => Promise<boolean>;
      progress?: (fraction: number, stage?: UploadStage) => void;
      /** Changes the file as it goes (the print history's tag line); what is on this computer stays as it is. */
      tag?: (file: Blob) => Promise<Blob>;
      /** After the upload (and the start, when asked): for the print history. */
      sent?: (to: { printer: string; printerName: string; file: string; started: boolean }) => void;
    },
  ) {
    const p = await this.find(which);
    const l = await this.connect(p);
    const name = uploadName(basename(file));
    const bytes = readFileSync(file);
    const blob = opts.tag ? await opts.tag(new Blob([bytes])) : new Blob([bytes]);
    let check: ReturnType<typeof printPlan> | null = null;
    if (opts.start) {
      const j = job(l.objects);
      if (j.state === 'printing' || j.state === 'paused') throw new Error(`${p.name} is already printing ${j.filename}. Nothing was sent.`);
      if (klippyState(l.objects) && klippyState(l.objects) !== 'ready') throw new Error(`${p.name} isn't ready: ${klippyMessage(l.objects) || klippyState(l.objects)}. Nothing was sent.`);
      const bundle = /\.3mf$/i.test(name) ? await readGcode3mf(blob) : null;
      const meta = await readGcodeMeta(bundle?.gcode ?? blob);
      check = printPlan({ addons: l.session.addons, objects: l.objects, path: name, meta, plate: bundle?.plate ?? null });
      const blocked = [...check.checks.values()].map((c) => c.blocked).filter(Boolean);
      if (blocked.length) throw new Error(`${blocked.join(' ')} Nothing was sent.`);
      const slots = meta.filaments.map((f) => {
        const slot = check!.toolMap ? check!.slots[check!.toolMap[f.index]] : undefined;
        return `filament ${f.index + 1}${f.material ? ` (${f.material})` : ''}${slot ? ` from ${slot.label}${slot.material ? ` (${slot.material})` : ''}` : ''}`;
      });
      if (!opts.confirm || !(await opts.confirm({ printer: p.name, file: name, slots }))) return { printer: p.name, sent: false, started: false, note: 'Not started: the person did not say yes. Nothing was sent.' };
      // The person may have taken a while: still free?
      const now = job(l.objects);
      if (now.state === 'printing' || now.state === 'paused') throw new Error(`${p.name} started printing ${now.filename} meanwhile. Nothing was sent.`);
    }
    const path = await l.session.upload(blob, name, (f) => opts.progress?.(f), undefined, (s) => opts.progress?.(0, s));
    this.keep(l);
    if (!opts.start || !check) {
      opts.sent?.({ printer: p.id, printerName: p.name, file: path, started: false });
      return { printer: p.name, sent: true, started: false, path };
    }
    await runCalls(l.session, check.calls(path));
    opts.sent?.({ printer: p.id, printerName: p.name, file: path, started: true });
    return { printer: p.name, sent: true, started: true, path };
  }

  /** The files on the printer, newest first. */
  async files(which?: string) {
    const p = await this.find(which);
    const l = await this.connect(p);
    const list = await l.session.listFiles();
    return { printer: p.name, files: list.sort((a, b) => b.modified - a.modified).slice(0, 50).map((f) => ({ file: f.path, sizeKb: Math.round(f.size / 1024), at: new Date(f.modified * 1000).toISOString() })) };
  }

  /**
   * One of the Device tab's controls. `confirm` asks the person; every control that
   * heats, moves, starts, resumes or stops a print is asked first, every time.
   */
  async control(which: string | undefined, c: Control, confirm: (what: string) => Promise<boolean>) {
    const p = await this.find(which);
    const l = await this.connect(p);
    const s = l.session;
    const o = l.objects;
    const addons = s.addons;
    const isU1 = addons.some((a) => a.id === 'u1');
    const j = job(o);
    const printing = j.state === 'printing' || j.state === 'paused';
    const ask = async (what: string) => {
      if (!(await confirm(`${what} on ${p.name}?`))) throw new Declined();
    };
    const gcodeOk = () => {
      if (!takesCommands(addons)) throw new Error(`${p.name} doesn't take commands from Cloud Slicer (only status, files and prints).`);
    };
    const notPrinting = () => {
      if (printing) throw new Error(`${p.name} is printing ${j.filename}. Pause or stop it first.`);
    };
    // Homing a U1 or loading filament can take minutes, longer than an AI app waits for a
    // tool: after WAIT_MS the answer says it's still running, and printer_status tells when done.
    let still = false;
    const run = async (script: string) => {
      const sent = this.sent(p.id, c.action);
      l.busy++;
      this.keep(l);
      const done = s.gcode(script, 600_000).then(
        () => void (sent.state = 'done'),
        (e: Error) => {
          // The printer said why (Klipper's error) = it failed; no answer (connection lost,
          // timed out) = we can't know whether it ran.
          sent.state = e instanceof RpcError && e.code !== undefined ? 'failed' : 'unknown';
          sent.why = e.message;
          throw e;
        },
      ).finally(() => {
        l.busy--;
        this.keep(l);
      });
      const waited = await Promise.race([done.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), WAIT_MS))]);
      if (waited) {
        still = true;
        done.catch(() => {});
      }
    };
    const answer = (r: Record<string, unknown>) =>
      still
        ? { ...r, done: `${String(r.done)}: sent, still running on the printer`, note: 'It takes a while. Call printer_status in a bit: its "sent" list says when this finished, or if it failed and why.' }
        : r;
    const head = (n: number | undefined) => {
      if (!isU1) throw new Error('Tool heads can only be handled on a Snapmaker U1.');
      const h = u1Heads(o)[(n ?? 1) - 1];
      if (!h) throw new Error('Head numbers are 1 to 4.');
      return h;
    };
    try {
      return answer(await (async (): Promise<Record<string, unknown>> => { switch (c.action) {
        case 'print_file': {
          if (!c.file) throw new Error('Say which file (from printer_files).');
          notPrinting();
          const meta = metaFromMoonraker(await s.metadata(c.file));
          const plan = printPlan({ addons, objects: o, path: c.file, meta, plate: null });
          const blocked = [...plan.checks.values()].map((x) => x.blocked).filter(Boolean);
          if (blocked.length) throw new Error(blocked.join(' '));
          await ask(`Start printing ${c.file}`);
          await runCalls(s, plan.calls(c.file));
          return { done: `Printing ${c.file}` };
        }
        case 'pause':
          if (j.state !== 'printing') throw new Error(`${p.name} isn't printing.`);
          await ask(`Pause the print of ${j.filename}`);
          await s.pause();
          return { done: 'Paused' };
        case 'resume':
          if (j.state !== 'paused') throw new Error(`${p.name} isn't paused.`);
          await ask(`Resume printing ${j.filename}`);
          await s.resume();
          return { done: 'Resumed' };
        case 'stop':
          if (!printing) throw new Error(`${p.name} isn't printing.`);
          await ask(`Stop the print of ${j.filename} (it can't be continued)`);
          await s.cancel();
          return { done: 'Stopped' };
        case 'skip_object': {
          const objs = printObjects(o);
          if (!objs.supported) throw new Error(`${p.name} can't skip objects.`);
          const want = (c.object ?? '').toLowerCase();
          const ob = objs.objects.find((x) => x.label.toLowerCase() === want || x.name.toLowerCase() === want);
          if (!ob) throw new Error(`No object "${c.object}". Objects: ${objs.objects.map((x) => x.label).join(', ') || 'none'}.`);
          await ask(`Skip ${ob.label} for the rest of this print (it can't be undone)`);
          await run(excludeObjectGcode(ob.name));
          return { done: `Skipping ${ob.label}` };
        }
        case 'home':
          gcodeOk();
          notPrinting();
          await ask(`Home ${c.axes?.length ? c.axes.join(', ').toUpperCase() : 'all axes'} (the head and bed move)`);
          await run(homeGcode(c.axes ?? []));
          return { done: 'Homed' };
        case 'move': {
          gcodeOk();
          notPrinting();
          if (!c.axis || !c.mm) throw new Error('Say the axis (x, y or z) and the millimetres.');
          await ask(`Move ${c.axis.toUpperCase()} by ${c.mm} mm`);
          await run(jogGcode(c.axis, c.mm, c.axis === 'z' ? 600 : 6000, dialect(addons)));
          return { done: `Moved ${c.axis.toUpperCase()} ${c.mm} mm` };
        }
        case 'extrude': {
          gcodeOk();
          notPrinting();
          if (!c.mm) throw new Error('Say the millimetres (negative to pull back).');
          await ask(`${c.mm > 0 ? 'Push out' : 'Pull back'} ${Math.abs(c.mm)} mm of filament (the nozzle must be hot)`);
          await run(extrudeGcode(c.mm, undefined, dialect(addons)));
          return { done: `${c.mm > 0 ? 'Extruded' : 'Retracted'} ${Math.abs(c.mm)} mm` };
        }
        case 'motors_off':
          gcodeOk();
          notPrinting();
          await run(motorsOffGcode());
          return { done: 'Motors off' };
        case 'heat': {
          gcodeOk();
          const all = heaters(o);
          const want = (c.heater ?? '').toLowerCase();
          const h = all.find((x) => x.name.toLowerCase() === want || x.label.toLowerCase() === want) ?? (want === 'bed' ? all.find((x) => x.kind === 'bed') : want === 'nozzle' ? all.find((x) => x.kind === 'nozzle') : undefined);
          if (!h) throw new Error(`No heater "${c.heater}". Heaters: ${all.map((x) => x.label).join(', ')}.`);
          const target = Math.max(0, Math.min(h.max, Math.round(c.target ?? 0)));
          if (target > 0) await ask(`Heat ${h.label} to ${target} °C`);
          await run(setHeaterGcode(h.name, target, h.max, dialect(addons)));
          return { done: target > 0 ? `${h.label} heating to ${target} °C` : `${h.label} off` };
        }
        case 'fan': {
          gcodeOk();
          const all = fans(o).filter((f) => f.settable);
          const want = (c.fan ?? '').toLowerCase();
          const f = all.find((x) => x.name.toLowerCase() === want || x.label.toLowerCase() === want) ?? (all.length === 1 || !want ? all[0] : undefined);
          if (!f) throw new Error(`No fan "${c.fan}". Fans that can be set: ${all.map((x) => x.label).join(', ') || 'none'}.`);
          const pct = Math.max(0, Math.min(100, c.percent ?? 0));
          await run(fanGcode(f.name, pct / 100));
          return { done: `${f.label} at ${pct}%` };
        }
        case 'light': {
          gcodeOk();
          const all = lights(o);
          if (!all.length) throw new Error(`${p.name} has no light it lets us switch.`);
          const want = (c.light ?? '').toLowerCase();
          const li = all.find((x) => x.name.toLowerCase() === want || x.label.toLowerCase() === want) ?? all.find((x) => x.name === U1_LIGHT) ?? all[0];
          await run(isU1 && li.name === U1_LIGHT ? u1LightGcode(Boolean(c.on)) : lightGcode(li.name, Boolean(c.on)));
          return { done: `Light ${c.on ? 'on' : 'off'}` };
        }
        case 'speed':
        case 'flow': {
          gcodeOk();
          if (!c.percent) throw new Error('Say the percent (100 is normal).');
          await run(c.action === 'speed' ? speedFactorGcode(c.percent) : flowFactorGcode(c.percent));
          return { done: `${c.action === 'speed' ? 'Speed' : 'Flow'} ${c.percent}%` };
        }
        case 'load_filament':
        case 'unload_filament': {
          const h = head(c.head);
          notPrinting();
          if (!h.feed) throw new Error(`${h.label} has no automatic feed.`);
          const load = c.action === 'load_filament';
          await ask(`${load ? 'Load' : 'Unload'} filament ${load ? 'into' : 'from'} ${h.label} (the head heats and moves)`);
          await run(feedGcode(h.feed, load ? 'load' : 'unload'));
          return { done: `${load ? 'Loading' : 'Unloading'} ${h.label}` };
        }
        case 'set_head_filament': {
          const h = head(c.head);
          if (!c.material) throw new Error('Say the material, e.g. PLA or PETG.');
          if (h.official) throw new Error(`${h.label} has a tagged spool; the printer reads its filament from the tag.`);
          await run(filamentConfigGcode(h.index, { material: c.material, subType: c.subType ?? '', vendor: c.brand ?? '', colour: c.colour ?? h.colour }));
          return { done: `${h.label}: ${c.material}${c.colour ? ` ${c.colour}` : ''}` };
        }
        case 'pick_head':
        case 'park_head': {
          const h = head(c.head);
          notPrinting();
          const pick = c.action === 'pick_head';
          await ask(`${pick ? 'Pick up' : 'Park'} ${h.label} (the carriage moves)`);
          await run(pick ? pickHeadGcode(h.index) : parkHeadGcode(h.index));
          return { done: `${pick ? 'Picked up' : 'Parked'} ${h.label}` };
        }
      }
      throw new Error(`Unknown action ${String(c.action)}.`);
      })());
    } catch (e) {
      if (e instanceof Declined) return { done: false, note: 'The person said no; nothing was done.' };
      throw e;
    }
  }
}

/** Keeps one of Klipper's error lines (once, in time order, the newest few). */
function keepConsoleError(l: Live, line: ConsoleLine) {
  const now = Date.now();
  if (l.consoleErrors.some((e) => e.text === line.text && Math.abs(e.at - line.at) < 5_000)) return;
  l.consoleErrors = [...l.consoleErrors, line]
    .filter((e) => now - e.at < CONSOLE_MS)
    .sort((a, b) => a.at - b.at)
    .slice(-CONSOLE_KEPT);
}

function describe(l: Live, presetFor?: (f: PrinterFilament) => string) {
  const j = job(l.objects);
  const fil = l.session.addons.find((a) => a.filaments)?.filaments;
  const slots = fil?.read(l.objects) ?? [];
  const round = (n: number) => Math.round(n);
  const now = Date.now();
  const problem = klippyState(l.objects) && klippyState(l.objects) !== 'ready' ? klippyMessage(l.objects) || klippyState(l.objects) : '';
  const activity = l.session.addons.map((a) => a.activity?.(l.objects)).find(Boolean) ?? '';
  const consoleErrors = l.consoleErrors.map((e) => ({ minutesAgo: Math.floor((now - e.at) / 60_000), text: e.text }));
  // One line saying where to look, so a problem isn't missed among the temperatures and filaments.
  const attention = problem
    ? 'The printer\'s firmware is not ready: see problem.'
    : l.errors.length
      ? 'The printer reports a problem: see errors.'
      : j.state === 'error'
        ? `The print stopped with an error${j.message ? ': see message' : consoleErrors.length ? ': see consoleErrors' : ''}.`
        : '';
  return {
    printer: l.printer.name,
    connection: l.state,
    state: j.state,
    ...(j.filename && { file: j.filename }),
    ...((j.state === 'printing' || j.state === 'paused') && {
      progressPercent: Math.round(j.progress * 100),
      ...(j.layer != null && { layer: `${j.layer}${j.totalLayers ? ` of ${j.totalLayers}` : ''}` }),
      printedMinutes: round(j.printSeconds / 60),
    }),
    ...(activity && { activity }),
    ...(attention && { attention }),
    ...(j.message && { message: j.message }),
    ...(problem && { problem }),
    ...(motion(l.objects).homed !== undefined && { homedAxes: motion(l.objects).homed || 'none' }),
    temperatures: heaters(l.objects).map((h) => ({ name: h.label, now: round(h.temp), target: round(h.target) })),
    ...(slots.length && {
      filaments: slots.map((s) => {
        // The name desktop's Sync filaments matches presets by ("Snapmaker PLA Matte"), and the preset that gives.
        const f = printerFilaments([s])[0];
        const preset = isLoaded(f) && presetFor ? presetFor(f) : '';
        return {
          slot: s.label,
          material: s.material || 'not set',
          ...(s.subType && { subType: s.subType }),
          ...(s.vendor && { brand: s.vendor }),
          colour: s.colour,
          loaded: s.ready,
          ...(isLoaded(f) && { name: f.name }),
          ...(preset && { preset }),
          ...(s.official && { tagged: true }),
          ...(s.nozzle && { nozzle: { diameterMm: s.nozzle.diameter, ...(s.nozzle.volumeType !== 'standard' && { type: s.nozzle.volumeType }) } }),
        };
      }),
    }),
    // The printer's own errors in its maker's words, as the Device tab's Print card shows them.
    ...(l.errors.length && { errors: l.errors.map((e) => `${e.title}: ${e.text} (error code ${e.code})${e.once ? ' [announced once]' : ''}`) }),
    // Klipper's own error lines, as the Device tab's console shows them in red.
    ...(consoleErrors.length && { consoleErrors }),
  };
}
