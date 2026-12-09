// Whether a newer add-on is out. Claude Desktop updates only extensions from its own
// directory by itself; one installed from a .mcpb file (this one) stays as it is until
// the person opens a newer .mcpb. So the add-on looks at the `mcp` release's version.json
// (pack.mjs writes it, CI uploads it with the install files) and tells Claude, who tells
// the person, with the download link. Nothing is downloaded or changed here.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** The `mcp` release (CLOUD_SLICER_ADDON_RELEASE points tests at a stand-in). */
const RELEASE = (process.env.CLOUD_SLICER_ADDON_RELEASE ?? 'https://github.com/nissy34/cloud-slicer/releases/download/mcp').replace(/\/+$/, '');
/** How often the release is looked at again while the add-on runs. */
const CHECK_MS = 6 * 60 * 60_000;
/** After a failed look (offline at start, GitHub down): try again this soon. */
const RETRY_MS = 10 * 60_000;

/** -1, 0 or 1: version a against b, number by number ("0.1.9" < "0.1.10"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

export interface AddonUpdate {
  version: string;
  newest: string;
  download: string;
  how: string;
}

export class AddonUpdates {
  private nextCheck = 0;
  private newest: string | null = null;
  private pending: Promise<string | null> | null = null;
  private told = false;
  /** Installed from the .mcpb (Claude Desktop): its manifest sits beside dist/. */
  private readonly fromMcpb: boolean;

  constructor(
    readonly version: string,
    distDir: string,
  ) {
    this.fromMcpb = existsSync(resolve(distDir, '..', 'manifest.json'));
  }

  /**
   * The newest version on the release, looked at most every few hours (the first look
   * starts with the add-on, so a tool call rarely waits for it); null when it can't be read.
   */
  check(): Promise<string | null> {
    if (this.pending) return this.pending;
    if (Date.now() < this.nextCheck) return Promise.resolve(this.newest);
    this.pending = (async () => {
      let ok = false;
      try {
        const r = await fetch(`${RELEASE}/version.json`, { signal: AbortSignal.timeout(5000) });
        const v = r.ok ? ((await r.json()) as { version?: unknown }).version : null;
        if (typeof v === 'string' && /^\d+(\.\d+)*$/.test(v)) (this.newest = v), (ok = true);
      } catch {
        // offline, or GitHub down: say nothing, try again soon
      }
      this.nextCheck = Date.now() + (ok ? CHECK_MS : RETRY_MS);
      this.pending = null;
      return this.newest;
    })();
    return this.pending;
  }

  /** A newer add-on, or null when this one is the newest (or that can't be told). */
  async available(): Promise<AddonUpdate | null> {
    return this.describe(await this.check());
  }

  private describe(newest: string | null): AddonUpdate | null {
    if (!newest || compareVersions(newest, this.version) <= 0) return null;
    const download = `${RELEASE}/${this.fromMcpb ? 'cloud-slicer.mcpb' : 'cloud-slicer-mcp.tgz'}`;
    return {
      version: this.version,
      newest,
      download,
      how: this.fromMcpb
        ? `Download ${download} and open it: Claude Desktop installs it over this one. Then quit and reopen Claude Desktop.`
        : `Add it again: claude mcp remove cloud-slicer, then claude mcp add cloud-slicer -- npx -y --prefer-online ${download} (other apps: the same npx line with --prefer-online), then restart the app.`,
    };
  }

  /**
   * The update, once per run of the add-on (the first tool call after it is found), for
   * Claude to pass on. Never waits for GitHub: it uses what the last look found and starts
   * the next look in the background when one is due.
   */
  tellOnce(): AddonUpdate | null {
    void this.check();
    if (this.told) return null;
    const u = this.describe(this.newest);
    if (u) this.told = true;
    return u;
  }
}
