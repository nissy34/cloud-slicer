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
  private checkedAt = 0;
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
    if (Date.now() - this.checkedAt < CHECK_MS) return Promise.resolve(this.newest);
    this.checkedAt = Date.now();
    this.pending = (async () => {
      try {
        const r = await fetch(`${RELEASE}/version.json`, { signal: AbortSignal.timeout(5000) });
        const v = r.ok ? ((await r.json()) as { version?: unknown }).version : null;
        if (typeof v === 'string' && /^\d+(\.\d+)*$/.test(v)) this.newest = v;
      } catch {
        // offline, or GitHub down: say nothing
      }
      this.pending = null;
      return this.newest;
    })();
    return this.pending;
  }

  /** A newer add-on, or null when this one is the newest (or that can't be told). */
  async available(): Promise<AddonUpdate | null> {
    const newest = await this.check();
    if (!newest || compareVersions(newest, this.version) <= 0) return null;
    const download = `${RELEASE}/${this.fromMcpb ? 'cloud-slicer.mcpb' : 'cloud-slicer-mcp.tgz'}`;
    return {
      version: this.version,
      newest,
      download,
      how: this.fromMcpb
        ? `Download ${download} and open it: Claude Desktop installs it over this one. Then quit and reopen Claude Desktop.`
        : `Install it again from ${download} (claude mcp add cloud-slicer -- npx -y ${download}), then restart the app.`,
    };
  }

  /** The update, once per run of the add-on (the first tool call after it is found), for Claude to pass on. */
  async tellOnce(): Promise<AddonUpdate | null> {
    if (this.told) return null;
    const u = await this.available();
    if (u) this.told = true;
    return u;
  }
}
