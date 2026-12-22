import type { FilamentPart, ProjectInfo, SliceResult } from '../engine/protocol';
import { printedObjects } from './outside';

type Use = { mm: number; g: number };
export type FilamentParts = Record<string, Partial<Record<FilamentPart, Use>>>;

/**
 * Desktop's "Statistics of All Plates" (GCodeViewer::render_all_plates_stats):
 * the plates with something to print, which of them are sliced, and once all
 * are, each filament's use (model, support, flushed, tower) added up over the
 * plates, with the total time and cost (its "Total Estimation").
 */
export interface AllPlates {
  /** Plates with objects to print (desktop's non-empty plates). */
  plates: number[];
  /** Those of them sliced now (a slice missing newer pauses or colour changes doesn't count). */
  sliced: number[];
  /** Each filament's use over every sliced plate (1-based keys, like a slice's filamentParts). */
  parts: FilamentParts;
  seconds: number;
  /** Undefined when a slice gave none. */
  cost?: number;
}

/** Shown when the project has more than one plate to print, like desktop's plate-list item. */
export const showAllPlates = (project: Pick<ProjectInfo, 'plates' | 'objects'> | null | undefined): boolean =>
  !!project && project.plates.filter((p) => printedObjects(project, p.index).length > 0).length > 1;

export function allPlates(project: Pick<ProjectInfo, 'plates' | 'objects'> | null | undefined, slices: Record<number, { result: SliceResult; outdated?: boolean } | undefined>): AllPlates {
  const plates = (project?.plates ?? []).map((p) => p.index).filter((p) => printedObjects(project, p).length > 0);
  const sliced = plates.filter((p) => slices[p] && !slices[p]!.outdated);
  const parts: FilamentParts = {};
  let seconds = 0;
  let cost: number | undefined = 0;
  for (const p of sliced) {
    const { result } = slices[p]!;
    seconds += result.estimatedTimeSeconds || 0;
    cost = cost === undefined || result.totalCost === undefined ? undefined : cost + result.totalCost;
    for (const [filament, use] of Object.entries(result.filamentParts ?? {}))
      for (const [part, u] of Object.entries(use) as [FilamentPart, Use][]) {
        const into = (parts[filament] ??= {});
        const was = into[part] ?? { mm: 0, g: 0 };
        into[part] = { mm: was.mm + u.mm, g: was.g + u.g };
      }
  }
  return { plates, sliced, parts, seconds, cost };
}

/** The plates Slice all still has to slice, in order (desktop slices only those without a result). */
export const platesToSlice = (all: AllPlates): number[] => all.plates.filter((p) => !all.sliced.includes(p));
