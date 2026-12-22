import { OrbitControls } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import * as THREE from 'three';
import { bedSize, rgb } from '../lib/colour';
import { formatClock, formatMegabytes } from '../lib/format';
import { FEATURE_COLOURS, FEATURES, SIZE_UNIT, type GcodeStats, type PreviewGcode } from '../lib/gcode';
import {
  RANGE_COLOURS,
  VIEW_TYPES,
  featureLabel,
  formatValue,
  isRangeView,
  segmentColours,
  valueAt,
  valueRange,
  type ColourBy,
  type ValueRange,
} from '../lib/preview-colours';
import { codeAt } from '../lib/layerCodes';
import { allPlates, showAllPlates } from '../lib/all-plates';
import { PHONE } from '../lib/breakpoints';
import { plateBounds, toolpathWarnings } from '../lib/outside';
import { useSceneColours } from '../lib/theme';
import type { GcodeWorkerMessage } from '../engine/gcode-worker';
import type { FilamentPart, PreviewMesh, SliceResult } from '../engine/protocol';
import { useLoading } from '../state/loading';
import { NO_COLOURS, useObjectsOutside, useOption, useSlicer } from '../state/store';
import { LayerMarks, LayerMenu, useLayerCodes } from './LayerCodes';
import { PrintLoader } from './PrintLoader';
import { CameraViews, ViewButtons, type ViewHandle } from './ViewControls';
import { Bed } from './Bed';
import { PlateTabs } from './Viewport';
import { ChevronDown, ChevronUp, Pencil, Plus } from 'lucide-react';
import { Slider } from './Slider';
import { Picker } from './Picker';

/** The G-code read in a worker: progress (0..1) while reading, then the segments, or why it couldn't. */
function useParsed(gcode: Blob | null) {
  const [parsed, setParsed] = useState<PreviewGcode | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setParsed(null);
    setProgress(0);
    setError(null);
    if (!gcode) return;
    const worker = new Worker(new URL('../engine/gcode-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<GcodeWorkerMessage>) => {
      if ('progress' in data) setProgress(data.progress);
      else if ('error' in data) setError(data.error);
      else setParsed(data.parsed);
    };
    // The worker itself failing (it couldn't load, or ran out of memory outside the reader).
    worker.onerror = (e) => {
      e.preventDefault();
      setError(e.message || 'The G-code reader stopped');
    };
    worker.postMessage({ gcode });
    return () => worker.terminate();
  }, [gcode]);
  return { parsed, progress, error };
}

/** The Preview couldn't read or draw the G-code: says so, with the error and a Copy button for a bug report. */
function PreviewFailed({ error, size }: { error: string; size: number }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const report = [`The preview could not show the G-code (${formatMegabytes(size)}): ${error}`, `Browser: ${navigator.userAgent}`].join('\n');
  const copy = () =>
    navigator.clipboard.writeText(report).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <div className="coming-soon preview-failed" role="alert">
      <PlateTabs withAll />
      <h1>{t('previewTab.failedTitle')}</h1>
      <p>{t('previewTab.failedHint')}</p>
      <pre className="error-details" data-testid="preview-error">
        {error}
      </pre>
      <button className="secondary" onClick={() => void copy()}>
        {copied ? t('common.copied') : t('common.copyError')}
      </button>
    </div>
  );
}

/**
 * `parsed`, handed on only after the browser has painted once more, so the
 * "Drawing the preview" card shows before the main thread is busy building and
 * uploading the toolpaths (which freezes the page for a moment on a big print).
 */
function useAfterPaint<T>(value: T) {
  const [shown, setShown] = useState<T | null>(null);
  useEffect(() => {
    setShown(null);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setShown(value));
    });
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return shown;
}

/**
 * Calls `onLost` when the browser takes the 3D view away. Listens only while
 * mounted: the Canvas drops its own context on purpose when it goes away.
 */
function ContextLostSignal({ onLost }: { onLost: () => void }) {
  const canvas = useThree((s) => s.gl.domElement);
  useEffect(() => {
    canvas.addEventListener('webglcontextlost', onLost);
    return () => canvas.removeEventListener('webglcontextlost', onLost);
  }, [canvas, onLost]);
  return null;
}

/** Calls `onDrawn` once, just after the first frame with the toolpaths in it has been drawn. */
function DrawnSignal({ onDrawn }: { onDrawn: () => void }) {
  const done = useRef(false);
  useFrame(() => {
    if (done.current) return;
    done.current = true;
    // useFrame runs before the frame renders; the timeout fires after it.
    setTimeout(onDrawn, 0);
  });
  return null;
}

// One extrusion is drawn as a solid bead with a diamond cross-section (like
// Orca's preview), built on the GPU from the segment's two endpoints, width and
// height. Local coords: x along the segment (0..1), y across (-0.5..0.5),
// z down from the nozzle (-1..0). Eight corners with smooth normals give a
// rounded bead; the vertex shader runs once per corner, so a big print is
// mostly vertex work and this keeps it to eight per segment.
const BEAD = (() => {
  const ring = [
    [0, 0],
    [0.5, -0.5],
    [0, -1],
    [-0.5, -0.5],
  ];
  const pos: number[] = [];
  const nrm: number[] = [];
  for (const x of [0, 1])
    for (const [y, z] of ring) {
      pos.push(x, y, z);
      // Straight out from the bead's centre line: up, sideways or down.
      nrm.push(0, y * 2, (z + 0.5) * 2);
    }
  const corner = (i: number) => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
  const idx: number[] = [];
  // Wound counter-clockwise seen from outside, so back faces can be culled.
  const tri = (a: number, b: number, c: number, out: THREE.Vector3) => {
    const n = corner(b).sub(corner(a)).cross(corner(c).sub(corner(a)));
    idx.push(...(n.dot(out) > 0 ? [a, b, c] : [a, c, b]));
  };
  for (let k = 0; k < 4; k++) {
    const k1 = (k + 1) % 4;
    const out = new THREE.Vector3(0, ring[k][0] + ring[k1][0], ring[k][1] + ring[k1][1] + 1);
    tri(k, k1, 4 + k1, out);
    tri(k, 4 + k1, 4 + k, out);
  }
  tri(0, 1, 2, new THREE.Vector3(-1, 0, 0));
  tri(0, 2, 3, new THREE.Vector3(-1, 0, 0));
  tri(4, 5, 6, new THREE.Vector3(1, 0, 0));
  tri(4, 6, 7, new THREE.Vector3(1, 0, 0));
  return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), idx };
})();

// Each segment reaches the GPU small (lib/gcode.ts PreviewGcode): its two
// corners as steps from uOrigin, width and height in 0.1 µm steps, line type
// and colour (RGB bytes).
const beadVertex = /* glsl */ `
  attribute vec3 iStart;
  attribute vec3 iEnd;
  attribute vec3 iColor;
  attribute vec2 iSize;
  attribute float iFeature;
  uniform vec3 uOrigin;
  uniform vec3 uStep;
  // 1 for each line type the legend has hidden.
  uniform float uHidden[${FEATURES.length}];
  // Height of the drawing in pixels.
  uniform float uViewHeight;
  varying vec3 vColor;
  varying vec3 vNormal;
  void main() {
    // Height 0: a gap from one path to the next, not drawn.
    if (iSize.y < 0.5 || uHidden[int(iFeature + 0.5)] > 0.5) {
      // Outside the view on every corner: nothing is drawn.
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    vec3 start = uOrigin + iStart * uStep;
    vec3 d = (iEnd - iStart) * uStep;
    float len = length(d);
    vec3 dir = len > 1e-6 ? d / len : vec3(1.0, 0.0, 0.0);
    vec3 side = cross(vec3(0.0, 0.0, 1.0), dir);
    side = length(side) > 1e-6 ? normalize(side) : vec3(0.0, 1.0, 0.0);
    vec3 up = cross(dir, side);
    // At least a pixel and a bit wide on screen: thinner lines (a first
    // layer seen from afar) leave pixel gaps that show the bed and its logo
    // through the print.
    float dist = max(-(modelViewMatrix * vec4(start, 1.0)).z, 0.0);
    float pixel = 2.0 * dist / (projectionMatrix[1][1] * uViewHeight);
    float w = max(iSize.x * ${SIZE_UNIT}, 1.5 * pixel);
    float h = iSize.y * ${SIZE_UNIT};
    // Run past both ends by half a width so corners close up.
    float along = -0.5 * w + position.x * (len + w);
    vec3 p = start + dir * along + side * (position.y * w) + up * (position.z * h);
    vec3 n = dir * normal.x + side * (normal.y / w) + up * (normal.z / h);
    vNormal = normalize(normalMatrix * normalize(n));
    vColor = iColor;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const beadFragment = /* glsl */ `
  varying vec3 vColor;
  varying vec3 vNormal;
  void main() {
    vec3 n = normalize(vNormal);
    float key = max(dot(n, normalize(vec3(0.35, 0.55, 1.0))), 0.0);
    float fill = max(dot(n, normalize(vec3(-0.6, -0.2, 0.4))), 0.0);
    vec3 c = vColor * (0.32 + 0.6 * key + 0.18 * fill);
    gl_FragColor = vec4(c, 1.0);
  }
`;

/** Segments [from, to) of the G-code as instanced beads, in the colours given per segment (RGB bytes). */
function useBeads(parsed: PreviewGcode, from: number, to: number, colour: Uint8Array) {
  const geometry = useMemo(() => {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(BEAD.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(BEAD.nrm, 3));
    g.setIndex(BEAD.idx);
    // Segment s runs from corner s to corner s + 1: both read the same corners, one apart.
    const corners = new THREE.InstancedInterleavedBuffer(parsed.points.subarray(from * 3, (to + 1) * 3), 3);
    g.setAttribute('iStart', new THREE.InterleavedBufferAttribute(corners, 3, 0));
    g.setAttribute('iEnd', new THREE.InterleavedBufferAttribute(corners, 3, 3));
    g.setAttribute('iSize', new THREE.InstancedBufferAttribute(parsed.sizes.subarray(from * 2, to * 2), 2));
    g.setAttribute('iFeature', new THREE.InstancedBufferAttribute(parsed.features.subarray(from, to), 1));
    return g;
  }, [parsed, from, to]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  useMemo(() => {
    geometry.setAttribute('iColor', new THREE.InstancedBufferAttribute(colour.subarray(from * 3, to * 3), 3, true));
  }, [geometry, colour, from, to]);
  return geometry;
}

/**
 * Prints with more lines than this leave out their inner segments while the
 * view moves, so a phone can still turn them smoothly. Below it everything is
 * drawn all the time, as on desktop: the inside shows through open tops and
 * sparse top layers, and it must not blink out while turning.
 */
const HEAVY_SEGMENTS = 1_000_000;

/**
 * The toolpaths up to layer `upTo`: the shell (what shows from outside) always,
 * the inner segments (infill, inner walls) too, except on heavy prints while
 * the view moves: then only the top layer keeps its inner segments.
 */
function Toolpaths({
  parsed,
  upTo,
  colourBy,
  colours,
  range,
  hidden,
  moving,
}: {
  parsed: PreviewGcode;
  upTo: number;
  colourBy: ColourBy;
  colours: string[];
  range: ValueRange | null;
  hidden: ReadonlySet<number>;
  moving: boolean;
}) {
  // RGB bytes per segment: a palette read in the vertex shader instead drew a third slower.
  const colour = useMemo(() => {
    const { index, palette } = segmentColours(parsed, colourBy, colours, range);
    const rgb = new Uint8Array(index.length * 3);
    for (let s = 0; s < index.length; s++) {
      const i = index[s] * 3;
      rgb[s * 3] = palette[i];
      rgb[s * 3 + 1] = palette[i + 1];
      rgb[s * 3 + 2] = palette[i + 2];
    }
    return rgb;
  }, [parsed, colourBy, colours, range]);
  const { shellStarts, innerStarts } = parsed;
  const last = shellStarts.length - 1;
  const shellEnd = shellStarts[last];
  const top = Math.max(0, Math.min(upTo, last - 1));
  const shell = useBeads(parsed, 0, shellEnd, colour);
  const inner = useBeads(parsed, shellEnd, innerStarts[last], colour);
  const topInner = useBeads(parsed, innerStarts[top], innerStarts[top + 1], colour);
  const lighter = moving && innerStarts[last] > HEAVY_SEGMENTS;
  shell.instanceCount = shellStarts[top + 1];
  inner.instanceCount = innerStarts[top + 1] - shellEnd;
  topInner.instanceCount = innerStarts[top + 1] - innerStarts[top];
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: beadVertex,
        fragmentShader: beadFragment,
        uniforms: {
          uHidden: { value: new Array<number>(FEATURES.length).fill(0) },
          uViewHeight: { value: 1 },
          uOrigin: { value: new THREE.Vector3() },
          uStep: { value: new THREE.Vector3(1, 1, 1) },
        },
      }),
    [],
  );
  useEffect(() => () => material.dispose(), [material]);
  material.uniforms.uOrigin.value.fromArray(parsed.origin);
  material.uniforms.uStep.value.fromArray(parsed.step);
  const viewHeight = useThree((s) => s.size.height * s.viewport.dpr);
  material.uniforms.uViewHeight.value = Math.max(1, viewHeight);
  useMemo(() => {
    material.uniforms.uHidden.value = FEATURES.map((_, i) => (hidden.has(i) ? 1 : 0));
  }, [material, hidden]);
  // The view draws on demand: the layer and colour changes above are not props.
  const invalidate = useThree((s) => s.invalidate);
  useLayoutEffect(() => invalidate());
  return (
    <>
      <mesh geometry={shell} material={material} frustumCulled={false} />
      <mesh geometry={inner} material={material} frustumCulled={false} visible={!lighter} />
      <mesh geometry={topInner} material={material} frustumCulled={false} visible={lighter} />
    </>
  );
}

/**
 * Whether the camera is being moved: from the moment a drag, pinch or wheel
 * turn starts until it ends. Not the glide after release and no timer, so a
 * slow drag never flips back and forth and the full print returns as soon as
 * the finger lifts.
 */
function useMoving() {
  const [moving, setMoving] = useState(false);
  const onStart = useCallback(() => setMoving(true), []);
  const onEnd = useCallback(() => setMoving(false), []);
  return [moving, onStart, onEnd] as const;
}

/** The printed part's bounding box. */
function toolpathBox(parsed: PreviewGcode): THREE.Box3 {
  const b = parsed.featureBoxes;
  const box = new THREE.Box3();
  for (let f = 0; f < b.length; f += 6)
    if (b[f] <= b[f + 3]) box.union(new THREE.Box3(new THREE.Vector3(b[f], b[f + 1], b[f + 2]), new THREE.Vector3(b[f + 3], b[f + 4], b[f + 5])));
  return box;
}

/** Points the camera at the printed part once the G-code has been read. */
function FitCamera({ parsed }: { parsed: PreviewGcode }) {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3; update(): void } | null;
  useEffect(() => {
    if (!parsed.features.length || !controls) return;
    const box = toolpathBox(parsed);
    const centre = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 20);
    const fov = ((camera as THREE.PerspectiveCamera).fov * Math.PI) / 180;
    const dist = (radius / Math.sin(fov / 2)) * 1.1;
    const dir = new THREE.Vector3(0, -0.75, 0.6).normalize();
    camera.position.copy(centre).addScaledVector(dir, dist);
    controls.target.copy(centre);
    controls.update();
  }, [parsed, camera, controls]);
  return null;
}

/** Line types in the print, each a button that hides or shows it (desktop's Display column). */
function LineTypes({ features, hidden, setHidden }: { features: number[]; hidden: ReadonlySet<number>; setHidden: (h: ReadonlySet<number>) => void }) {
  const { t, i18n } = useTranslation();
  const toggle = (f: number) => {
    const next = new Set(hidden);
    if (!next.delete(f)) next.add(f);
    setHidden(next);
  };
  return (
    <>
      <div className="line-types">
        {features.map((f) => (
          <button
            key={f}
            className={hidden.has(f) ? 'legend-row legend-item off' : 'legend-row legend-item'}
            aria-pressed={!hidden.has(f)}
            title={t(hidden.has(f) ? 'previewTab.showType' : 'previewTab.hideType', { name: featureLabel(f).toLocaleLowerCase(i18n.language) })}
            onClick={() => toggle(f)}
          >
            <span className="dot" style={{ background: FEATURE_COLOURS[f] }} />
            {featureLabel(f)}
          </button>
        ))}
      </div>
      <p className="legend-note">{hidden.size ? t('previewTab.tapToShow') : t('previewTab.tapToHide')}</p>
    </>
  );
}

const grams = (g: number) => `${g < 10 ? g.toFixed(2) : g.toFixed(1)} g`;
const metres = (mm: number) => `${(mm / 1000).toFixed(2)} m`;
const money = (c: number) => c.toFixed(2);

const PARTS: { part: FilamentPart; title: string }[] = [
  { part: 'model', title: 'previewTab.partModel' },
  { part: 'support', title: 'previewTab.partSupport' },
  { part: 'flushed', title: 'previewTab.partFlushed' },
  { part: 'tower', title: 'previewTab.partTower' },
];

/** A weight with its length under it (the phone shows the weight only). */
function Use({ g, mm }: { g: number; mm: number }) {
  return (
    <>
      {grams(g)}
      <small>{metres(mm)}</small>
    </>
  );
}

/**
 * Each filament's use like desktop's Filament view: a table of what went into
 * the model, support, flushing and the prime tower (columns no filament used
 * are left out) and their total, then the cost and filament changes. Without
 * the engine's split, one line per filament with the G-code's own totals.
 */
function FilamentStats({ stats, used, colours, parts, cost }: { stats: GcodeStats; used: number[]; colours: string[]; parts?: SliceResult['filamentParts']; cost?: number }) {
  const { t } = useTranslation();
  const tools = [...new Set([...used, ...stats.filaments.flatMap((f, i) => (f.grams > 0 || f.mm > 0 ? [i] : []))])].sort((a, b) => a - b);
  // The engine's total has the printer's time cost too; a G-code file opened on its own has only the filaments'.
  const totalCost = cost ?? stats.totalCost;
  const costed = totalCost > 0;
  const totalMm = stats.filaments.reduce((a, f) => a + f.mm, 0);
  const split = !!parts && partColumns(tools, parts).length > 0;
  return (
    <div className="filament-stats" data-testid="filament-stats">
      {split ? (
        <PartsTable tools={tools} parts={parts!} colours={colours} />
      ) : (
        tools.map((k) => {
          const f = stats.filaments[k];
          return (
            <div key={k} className="legend-row filament-row" data-filament={k + 1}>
              <span className="dot" style={{ background: colours[k] ?? '#ccc' }} />
              <span className="filament-name">{t('previewTab.filamentN', { n: k + 1 })}</span>
              {f && (
                <span className="filament-use">
                  {grams(f.grams)} · {metres(f.mm)}
                  {costed && ` · ${money(f.cost)}`}
                </span>
              )}
            </div>
          );
        })
      )}
      <div className={split ? 'stats-total split' : 'stats-total'}>
        <span>{t('previewTab.total')}</span>
        <span>
          {grams(stats.totalGrams)} · {metres(totalMm)}
        </span>
        <span>{t('previewTab.cost')}</span>
        <span>{costed ? money(totalCost) : '–'}</span>
        <span>{t('previewTab.filamentChanges')}</span>
        <span data-testid="tool-changes">{stats.toolChanges}</span>
      </div>
      {!costed && <p className="legend-note">{t('previewTab.costHint')}</p>}
    </div>
  );
}

/** The columns of desktop's filament table some filament used. */
const partColumns = (tools: number[], parts: NonNullable<SliceResult['filamentParts']>) => PARTS.filter(({ part }) => tools.some((k) => (parts[k + 1]?.[part]?.mm ?? 0) > 0));

/**
 * Desktop's filament table: what each filament (0-based `tools`) went into, the
 * model, support, flushing and the prime tower (columns none used are left out),
 * its total when there is more than Model, and a Total row.
 */
function PartsTable({ tools, parts, colours }: { tools: number[]; parts: NonNullable<SliceResult['filamentParts']>; colours: string[] }) {
  const { t } = useTranslation();
  const columns = partColumns(tools, parts);
  const partOf = (k: number, part: FilamentPart) => parts[k + 1]?.[part];
  const add = (cells: ({ g: number; mm: number } | undefined)[]) =>
    cells.reduce<{ g: number; mm: number }>((a, c) => ({ g: a.g + (c?.g ?? 0), mm: a.mm + (c?.mm ?? 0) }), { g: 0, mm: 0 });
  // As desktop: a filament's total is its columns added up, shown when there is more than Model.
  const rowTotal = (k: number) => add(columns.map(({ part }) => partOf(k, part)));
  const columnTotal = (part: FilamentPart) => add(tools.map((k) => partOf(k, part)));
  const totalColumn = columns.some(({ part }) => part !== 'model');
  const grandTotal = add(tools.map(rowTotal));
  return (
    <table className="filament-table">
      <thead>
        <tr>
          <th>{t('previewTab.filament')}</th>
          {columns.map((c) => (
            <th key={c.part}>{t(c.title)}</th>
          ))}
          {totalColumn && <th>{t('previewTab.total')}</th>}
        </tr>
      </thead>
      <tbody>
        {tools.map((k) => {
          const total = rowTotal(k);
          return (
            <tr key={k} data-filament={k + 1}>
              <td>
                <span className="dot" style={{ background: colours[k] ?? '#ccc' }} />
                {k + 1}
              </td>
              {columns.map(({ part }) => {
                const p = partOf(k, part);
                return <td key={part}>{p ? <Use g={p.g} mm={p.mm} /> : <span className="none">–</span>}</td>;
              })}
              {totalColumn && (
                <td className="filament-total">
                  <Use g={total.g} mm={total.mm} />
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
      <tfoot>
        <tr>
          <td>{t('previewTab.total')}</td>
          {columns.map(({ part }) => {
            const c = columnTotal(part);
            return (
              <td key={part}>
                <Use g={c.g} mm={c.mm} />
              </td>
            );
          })}
          {totalColumn && (
            <td className="filament-total">
              <Use g={grandTotal.g} mm={grandTotal.mm} />
            </td>
          )}
        </tr>
      </tfoot>
    </table>
  );
}

/**
 * Desktop's "Statistics of All Plates", picked from the plate list: once every
 * plate with something to print is sliced, each filament's use added up over
 * them, the total time and cost. Until then how many are sliced, and Slice all.
 */
function AllPlatesStats() {
  const { t } = useTranslation();
  const project = useSlicer((s) => s.project);
  const slices = useSlicer((s) => s.slices);
  const colours = useSlicer((s) => (s.palette.length ? s.palette : (s.selection?.colours ?? NO_COLOURS)));
  const job = useSlicer((s) => s.job);
  const engine = useSlicer((s) => s.engine);
  const all = allPlates(project, slices);
  const done = all.sliced.length === all.plates.length;
  const tools = Object.keys(all.parts).map((k) => Number(k) - 1).sort((a, b) => a - b);
  return (
    <div className="coming-soon all-plates" data-testid="all-plates">
      <PlateTabs withAll />
      <div className="card all-plates-card">
        <h2>{t('previewTab.allPlatesTitle')}</h2>
        {done ? (
          <>
            {tools.length > 0 && <PartsTable tools={tools} parts={all.parts} colours={colours} />}
            <div className="all-plates-totals">
              <span>{t('previewTab.totalTime')}</span>
              <span data-testid="all-plates-time">{formatClock(all.seconds)}</span>
              <span>{t('previewTab.cost')}</span>
              <span>{all.cost ? money(all.cost) : '–'}</span>
            </div>
          </>
        ) : (
          <>
            <p>{t('previewTab.platesSliced', { sliced: all.sliced.length, count: all.plates.length })}</p>
            {job.kind === 'slicing' ? (
              <p className="muted">{t('previewTab.slicingPlateN', { plate: job.plate + 1 })}</p>
            ) : (
              <button className="primary" disabled={engine !== 'ready'} onClick={() => void useSlicer.getState().sliceAll()}>
                {t('previewTab.sliceAll')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Desktop's time estimate under the key, in every view: the start G-code's share, the model's, and the total. */
function TimeStats({ total, prepare }: { total: number; prepare: number }) {
  const { t } = useTranslation();
  if (!(total > 0)) return null;
  // The phone shows the rows on one line with the short names.
  const rows: [string, string, number, string?][] = [
    ...(prepare > 0 ? [[t('previewTab.prepareTime'), t('previewTab.prepareShort'), prepare] as [string, string, number]] : []),
    [t('previewTab.modelTime'), t('previewTab.modelShort'), total - prepare],
    [t('previewTab.totalTime'), t('previewTab.total'), total, 'total-time'],
  ];
  return (
    <div className="time-stats" data-testid="time-stats">
      <span className="time-title">{t('previewTab.time')}</span>
      {rows.map(([name, short, seconds, testId]) => (
        <span key={name} className="time-row">
          <span className="long">{name}</span>
          <span className="short">{short}</span>
          <span className="time-value" data-testid={testId}>
            {formatClock(seconds)}
          </span>
        </span>
      ))}
    </div>
  );
}

/** The scale of a value view: Orca's colours from highest at the top to lowest, with six values along it. */
function RangeKey({ by, range }: { by: ColourBy; range: ValueRange | null }) {
  const { t } = useTranslation();
  const title = VIEW_TYPES.find((v) => v.id === by)?.title;
  if (!range) return <p className="legend-note">{t('previewTab.nothingToColour')}</p>;
  const single = range.max <= range.min;
  const ticks = single ? [range.max] : [1, 0.8, 0.6, 0.4, 0.2, 0].map((at) => valueAt(range, at));
  return (
    <div className="range-key" data-testid="range-key">
      <span className="range-title">{title && t(title)}</span>
      <div className="range-body">
        <span
          className="range-bar"
          style={
            {
              '--stops': single ? `${RANGE_COLOURS[0]}, ${RANGE_COLOURS[0]}` : RANGE_COLOURS.join(', '),
              background: single ? RANGE_COLOURS[0] : `linear-gradient(to top, ${RANGE_COLOURS.join(', ')})`,
            } as CSSProperties
          }
        />
        <span className="range-ticks">
          {ticks.map((v, i) => (
            <span key={i}>{formatValue(by, v)}</span>
          ))}
        </span>
      </div>
    </div>
  );
}

/**
 * The plate's models before it is sliced, see-through in their filaments'
 * colours, as desktop's Preview shows them until there are toolpaths.
 */
function SeeThrough({ preview, colours }: { preview: PreviewMesh; colours: string[] }) {
  const geometry = useMemo(() => {
    const palette = colours.map(rgb);
    const count = preview.positions.length / 9;
    const col = new Float32Array(count * 9);
    for (let t = 0; t < count; t++) {
      const c = palette[(preview.filaments[t] || 1) - 1] ?? [0.8, 0.8, 0.8];
      for (let v = 0; v < 3; v++) col.set(c, t * 9 + v * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(preview.positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeVertexNormals();
    return g;
  }, [preview, colours]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} raycast={() => null}>
      <meshStandardMaterial vertexColors roughness={0.6} transparent opacity={0.35} depthWrite={false} side={THREE.DoubleSide} />
    </mesh>
  );
}

/** The plate's models see-through, with a line saying it isn't sliced and a Slice button (or that it is slicing). */
function Unsliced({ preview }: { preview: PreviewMesh }) {
  const { t } = useTranslation();
  const { w, d } = bedSize(useOption('printable_area'));
  // Filament numbers past the physical ones are colour mixes, as in Prepare.
  const colours = useSlicer((s) => (s.palette.length ? s.palette : (s.selection?.colours ?? NO_COLOURS)));
  const plate = useSlicer((s) => s.plate);
  const plates = useSlicer((s) => s.project?.plates.length ?? 0);
  const slicingPlate = useSlicer((s) => (s.job.kind === 'slicing' ? s.job.plate : null));
  const engine = useSlicer((s) => s.engine);
  const outside = useObjectsOutside();
  const scene = useSceneColours();
  const views: ViewHandle = useRef(null);
  const box = () => {
    const b = new THREE.Box3().setFromBufferAttribute(new THREE.BufferAttribute(preview.positions, 3));
    return b.isEmpty() ? new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(w, d, 0)) : b;
  };
  return (
    <div className="preview">
      <Canvas className="viewport" frameloop="demand" camera={{ position: [w / 2, -d * 0.6, d * 0.7], fov: 40, near: 1, far: 5000 }} data-testid="unsliced-preview">
        <color attach="background" args={[scene.background]} />
        <hemisphereLight args={['#ffffff', scene.ground, 0.9]} />
        <directionalLight position={[w, -d, d * 2]} intensity={1.6} />
        <Bed />
        <SeeThrough preview={preview} colours={colours} />
        <OrbitControls target={[w / 2, d / 2, 0]} makeDefault />
        <CameraViews handle={views} box={box} />
      </Canvas>
      <ViewButtons handle={views} />
      <PlateTabs withAll />
      <div className="unsliced" role="status" data-testid="not-sliced">
        {slicingPlate === plate ? (
          <span>{plates > 1 ? t('previewTab.slicingPlateN', { plate: plate + 1 }) : t('previewTab.slicingThePlate')}</span>
        ) : slicingPlate !== null ? (
          <span>{t('previewTab.notSlicedOtherSlicing', { plate: slicingPlate + 1 })}</span>
        ) : (
          <>
            <span>{plates > 1 ? t('previewTab.plateNotSliced', { plate: plate + 1 }) : t('previewTab.thisPlateNotSliced')}</span>
            {/* Hidden on a phone, where the Slice bar sits right under the 3D view. */}
            <button className="primary" disabled={engine !== 'ready' || outside.length > 0} onClick={() => void useSlicer.getState().slice()}>
              {plates > 1 ? t('previewTab.slicePlateN', { plate: plate + 1 }) : t('previewTab.slicePlate')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function Preview() {
  const { t } = useTranslation();
  const job = useSlicer((s) => s.job);
  const colours = useSlicer((s) => s.selection?.colours ?? NO_COLOURS);
  const setTab = useSlicer((s) => s.setTab);
  const { w, d } = bedSize(useOption('printable_area'));
  const gcode = job.kind === 'sliced' ? job.gcode : null;
  const { parsed: read, progress, error: readError } = useParsed(gcode);
  // The browser can take the 3D view away (WebGL context lost), most often when a
  // huge print needs more graphics memory than it gives a page: say so, don't go blank.
  const [lost, setLost] = useState<string | null>(null);
  useEffect(() => setLost(null), [gcode]);
  const segmentsRef = useRef(0);
  segmentsRef.current = read?.features.length ?? 0;
  const onContextLost = useCallback(
    () => setLost(`The browser stopped the 3D view (WebGL context lost) while drawing ${segmentsRef.current.toLocaleString('en')} lines.`),
    [],
  );
  const parsed = useAfterPaint(read);
  // Desktop checks the toolpaths against the plate when it reads the G-code.
  const area = useOption('printable_area');
  const height = useOption('printable_height');
  useEffect(() => {
    if (read && gcode) useSlicer.getState().setGcodeWarnings(gcode, toolpathWarnings(read, plateBounds(area, height)));
  }, [read, gcode, area, height]);
  // The loading card stays from the slice finishing until the first frame of
  // toolpaths is on screen: reading the G-code, then building the 3D view.
  const [drawn, setDrawn] = useState<PreviewGcode | null>(null);
  const ready = parsed !== null && drawn === parsed;
  const otherLoading = useLoading() !== null;
  const layers = parsed ? parsed.layerZ.length : 0;
  const [layer, setLayer] = useState(Number.MAX_SAFE_INTEGER);
  const [colourBy, setColourBy] = useState<ColourBy>('feature');
  // Line types (FEATURES indexes) hidden from the legend, as desktop's Display column.
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set());
  const range = useMemo(() => (parsed ? valueRange(parsed, colourBy, hidden) : null), [parsed, colourBy, hidden]);
  // On a phone the key is a strip above the 3D view (styles/phone.css); it starts
  // folded there, so the print gets the room, and opens when a colour view is picked.
  const [keyOpen, setKeyOpen] = useState(() => {
    try {
      return !window.matchMedia(PHONE).matches;
    } catch {
      return true;
    }
  });
  const upTo = Math.min(layer, layers - 1);
  const scene = useSceneColours();
  const [moving, onMoveStart, onMoveEnd] = useMoving();
  const views: ViewHandle = useRef(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const codes = useLayerCodes();
  // Each plate keeps its own slice; job is the shown plate's (or the slice running).
  const slicingPlate = useSlicer((s) => (s.job.kind === 'slicing' ? s.job.plate : null));
  const plate = useSlicer((s) => s.plate);
  const plates = useSlicer((s) => s.project?.plates.length ?? 0);
  const onPlate = useSlicer((s) => s.project?.plates[s.plate]?.objects.length ?? 0);
  const preview = useSlicer((s) => s.preview);
  const project = useSlicer((s) => s.project);
  const allShown = useSlicer((s) => s.allPlatesShown);

  // Desktop's all-plates item in the plate list shows the totals instead of a plate.
  if (allShown && showAllPlates(project)) return <AllPlatesStats />;
  // Before slicing, desktop shows the plate's models see-through.
  if (!gcode && onPlate && preview?.positions.length) return <Unsliced preview={preview} />;
  if (!gcode && slicingPlate === plate) {
    return (
      <div className="coming-soon">
        <PlateTabs withAll />
        <h1>{plates > 1 ? t('previewTab.slicingPlateTitle', { plate: plate + 1 }) : t('previewTab.slicingPlateTitleOne')}</h1>
        <p>{t('previewTab.toolpathsWhenDone')}</p>
      </div>
    );
  }
  if (!gcode && plates > 1) {
    return (
      <div className="coming-soon">
        <PlateTabs withAll />
        <h1>{t('previewTab.plateNotSlicedTitle', { plate: plate + 1 })}</h1>
        <p>
          {!onPlate
            ? t('previewTab.plateEmpty')
            : slicingPlate !== null
              ? t('previewTab.otherSlicing', { plate: slicingPlate + 1 })
              : t('previewTab.sliceToSee')}
        </p>
        {!onPlate && (
          <button className="primary" onClick={() => setTab('prepare')}>
            {t('previewTab.goToPrepare')}
          </button>
        )}
      </div>
    );
  }
  if (!gcode) {
    return (
      <div className="coming-soon">
        <h1>{t('previewTab.nothingSliced')}</h1>
        <p>{t('previewTab.nothingSlicedHint')}</p>
        <button className="primary" onClick={() => setTab('prepare')}>
          {t('previewTab.goToPrepare')}
        </button>
      </div>
    );
  }

  const failed = readError ?? lost;
  if (failed) return <PreviewFailed error={failed} size={gcode.size} />;

  const usedFeatures = parsed ? [...new Set(parsed.features)].sort((a, b) => a - b) : [];
  return (
    <div className={menuOpen ? 'preview layer-menu-open' : 'preview'}>
      <Canvas
        className="viewport"
        frameloop="demand"
        camera={{ position: [w / 2, -d * 0.6, d * 0.7], fov: 40, near: 1, far: 5000 }}
        data-testid="gcode-preview"
      >
        <color attach="background" args={[scene.background]} />
        {/* The same light as Prepare: without it the bed shape and plate draw black. */}
        <hemisphereLight args={['#ffffff', scene.ground, 0.9]} />
        <directionalLight position={[w, -d, d * 2]} intensity={1.6} />
        <Bed />
        <ContextLostSignal onLost={onContextLost} />
        {parsed && (
          <Toolpaths parsed={parsed} upTo={upTo} colourBy={colourBy} colours={colours} range={range} hidden={hidden} moving={moving} />
        )}
        {parsed && !ready && <DrawnSignal onDrawn={() => setDrawn(parsed)} />}
        {parsed && <FitCamera parsed={parsed} />}
        <OrbitControls target={[w / 2, d / 2, 0]} makeDefault onStart={onMoveStart} onEnd={onMoveEnd} />
        <CameraViews
          handle={views}
          box={() => (parsed?.features.length ? toolpathBox(parsed) : new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(w, d, 0)))}
        />
      </Canvas>
      <ViewButtons handle={views} className="over-slider" />
      <PlateTabs withAll />
      <div className="legend" data-testid="legend">
        <div className="legend-head">
          <Picker
            field
            label={t('previewTab.colourBy')}
            value={colourBy}
            options={VIEW_TYPES.map((v) => ({ value: v.id, label: t(v.label) }))}
            onChange={(v) => {
              setColourBy(v as ColourBy);
              setKeyOpen(true);
            }}
          />
          <button
            className="legend-toggle"
            aria-label={keyOpen ? t('previewTab.hideKey') : t('previewTab.showKey')}
            aria-expanded={keyOpen}
            onClick={() => setKeyOpen((o) => !o)}
          >
            {keyOpen ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
          </button>
        </div>
        {parsed && keyOpen && (
          <>
            {colourBy === 'feature' && <LineTypes features={usedFeatures} hidden={hidden} setHidden={setHidden} />}
            {colourBy === 'filament' && <FilamentStats stats={parsed.stats} used={parsed.toolsUsed} colours={colours} parts={job.kind === 'sliced' ? job.result.filamentParts : undefined} cost={job.kind === 'sliced' ? job.result.totalCost : undefined} />}
            {isRangeView(colourBy) && <RangeKey by={colourBy} range={range} />}
            {colourBy !== 'feature' && hidden.size > 0 && (
              <p className="legend-note">
                {t('previewTab.typesHidden', { count: hidden.size })}{' '}
                <button className="quiet" onClick={() => setHidden(new Set())}>
                  {t('previewTab.showAll')}
                </button>
              </p>
            )}
            <TimeStats
              total={(job.kind === 'sliced' && job.result.estimatedTimeSeconds) || parsed.stats.seconds}
              prepare={job.kind === 'sliced' ? (job.result.prepareSeconds ?? 0) : 0}
            />
          </>
        )}
      </div>
      {!ready && !otherLoading && (
        <div className="loading-overlay no-blur" role="status" aria-live="polite">
          <PrintLoader
            loading={
              read
                ? { label: t('previewTab.drawing'), progress: 1 }
                : { label: t('previewTab.reading'), progress, detail: t('previewTab.gcodeSize', { size: formatMegabytes(gcode.size) }) }
            }
          />
        </div>
      )}
      {parsed && layers > 0 && menuOpen && (
        <LayerMenu key={upTo} layerZ={parsed.layerZ} layer={upTo} onLayer={setLayer} onClose={() => setMenuOpen(false)} />
      )}
      {parsed && layers > 0 && (
        <div className="layer-slider">
          <div className="layer-track">
            <Slider
              aria-label={t('previewTab.layer')}
              min={0}
              max={layers - 1}
              value={upTo}
              onChange={(e) => setLayer(Number(e.target.value))}
              // Desktop opens the slider's menu with a right click; a long press here.
              onContextMenu={(e) => {
                e.preventDefault();
                setMenuOpen(true);
              }}
            />
            <LayerMarks layerZ={parsed.layerZ} onLayer={setLayer} />
          </div>
          <span className="layer-label" data-testid="layer-label">
            {upTo + 1} / {layers} · {parsed.layerZ[upTo].toFixed(2)} mm
          </span>
          <button
            className={`layer-add${codeAt(codes, parsed.layerZ, upTo) ? ' has-code' : ''}`}
            aria-label={codeAt(codes, parsed.layerZ, upTo) ? t('previewTab.changeLayer') : t('previewTab.addLayer')}
            title={codeAt(codes, parsed.layerZ, upTo) ? t('previewTab.changeLayer') : t('previewTab.addLayer')}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((o) => !o)}
          >
            {codeAt(codes, parsed.layerZ, upTo) ? <Pencil size={14} aria-hidden /> : <Plus size={14} aria-hidden />}
          </button>
        </div>
      )}
    </div>
  );
}
