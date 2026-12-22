# Prepare tools

> **Read this when** you add or change a Prepare tool (move, cut, measure, simplify,
> boolean, text, SVG, paint, assemble, brim ears, variable layer height, object menu),
> keyboard shortcuts, multi-select, or how big models open. **The user-facing list:**
> [README](../../README.md). **Related:** [engine](engine.md), [plates](plates.md).

## What it does

Desktop Orca's Prepare tools, one by one, each backed by Orca's own code.

## Pieces

| Tool | Page | Engine |
|---|---|---|
| Move, rotate, scale, exact fields, keys | `components/Toolbar.tsx`, `ToolPanel.tsx`, `lib/transform.ts` | `model_api.cpp`, `volume_api.cpp` |
| Lay on face, cut, arrange, orient, split, mirror | `ToolPanel.tsx`, `CutPanel.tsx`, cut plane in `Viewport.tsx` + `lib/cut.ts` | `tools_api.cpp` |
| Measure, Assemble | `MeasureOverlay.tsx`, `AssemblePanel.tsx`, `lib/measure.ts` | `measure_api.cpp` |
| Variable layer height | `LayersPanel.tsx`, `lib/layers.ts` | `layers_api.cpp` |
| Brim ears | `BrimEars.tsx`, `lib/brim.ts` | `brim_api.cpp` |
| Simplify | `SimplifyPanel.tsx`, `SimplifyFirstDialog.tsx`, `lib/simplify.ts` | `simplify_api.cpp` |
| Parts, modifiers, mesh boolean | `ObjectList.tsx`, `BooleanPanel.tsx`, `lib/volumes.ts`, `boolean.ts` | `volume_api.cpp`, `boolean_api.cpp` |
| Text, SVG | `TextPanel.tsx`, `SvgPanel.tsx`, `lib/fonts.ts`, `state/fonts.ts` | `text_api.cpp`, `svg_api.cpp`, `surface_api.cpp` |
| Paint (colour, supports, seams, fuzzy skin) | `PaintPanel.tsx` | `paint_api.cpp` |
| Object menu, plate menu, multi-select | `ObjectMenu.tsx`, `GroupMenu.tsx`, `ChooseBar.tsx`, `lib/objectMenu.ts`, `lib/group.ts` | `object_api.cpp` |
| Undo, redo | store | `history_api.cpp` |

## Rules

- On desktop an open tool's card sits at the left of the 3D view under the toolbar, as
  desktop's tool panels sit at the side, so the model in the middle stays in sight. On a
  phone it docks between the toolbar and the view ([layout](layout.md)).
- The paint card's tools are desktop's icons (`assets/orca-paint/`), each named in its
  tooltip.
- One engine file per tool, JSON in and out ([engine rules](engine.md#rules)); a browser
  check in `test/toolbar.mjs`.
- Parallel tool PRs collide in the same places: `engine/CMakeLists.txt`
  `add_executable`, the `Tool` union and `setTool` resets in `store.ts`, `client.ts`
  edits, worker methods, `ToolPanel` hints. Keep both sides; grep for conflict markers
  after merging.
- Volume gizmos send a world-space change; the engine applies it in the instance's frame.
- Rotate rings, like desktop Orca's GLGizmoRotate (`components/RotateMarks.tsx`,
  `lib/rotate-marks.ts`). TransformControls turns by how far the pointer slides, which
  drifts away from the pointer, so while a ring is dragged RotateMarks replaces its angle
  with the pointer's own turn round the ring (where the pointer ray meets the ring's
  plane), from where it was pressed. With 0° under the press it draws desktop's scale:
  marks every 5° (long every 10°) just outside the ring and 8 spokes in the middle third.
  Over the marks (0.85 to 1.25 of the radius, wider than desktop's so the ring itself and
  a finger land in it) the turn steps in 5°, over the spokes in 45°, anywhere else it is
  free, but a pin from the middle always reaches out to the pointer, however far it goes,
  and holds on a mark it lies on (within 1°). Shift or the Snap switch steps in 15°
  anywhere. The angle turned shows past the pin's end (on touch, above the finger, which
  would hide it). The yellow outer ring (turns about
  the line of sight) works the same. It works for one object, a part and a chosen group
  alike (`test/rotate-ring.mjs`, desktop and touch).
- The 3D views have `touch-action: none` in CSS: TransformControls clears the inline value
  the camera controls set when a drag ends, after which a downward ring drag on a phone
  scrolled the page and cut the drag short.
- Measure, like desktop's GLGizmoMeasure: Orca's `Measure::Measuring` finds the point,
  edge, circle or plane under the pointer within Orca's own 0.5 mm (a circle shows its
  diameter and radius, an edge its length). Undo is desktop's: a Reset button beside each
  pick (letting go of the first makes the second the first), Esc lets go of the last pick
  (and closes the tool once none is left), Delete starts over (it never deletes the
  object there), and a picked feature picked again is let go. Assemble shares the picks,
  so the same holds there. A tap has no hover to aim with and a finger can't hit 0.5 mm,
  so on touch the page sends `reach` (20 px on screen, in mm at the tap) and the engine
  picks the face's nearest edge, circle or corner within it, measured with Orca's own
  `get_measurement` (`test/measure.mjs`, desktop and touch).
- Move's arrows sit on top of the part (desktop draws them from its box), so the up arrow
  isn't hidden inside it; dragging it below the bed sinks the object, like the Z field.
- Filament choices are the shared Picker with colour, number and preset name, never a
  `<select>` of bare numbers. Parts and modifiers take a filament (modifiers like desktop:
  "Object" means the object's own).
- Changing a text or SVG shape's type moves it out of or into the surface only from its
  own tool (Join / Engraved, desktop's Emboss gizmo). The object list's Change type
  leaves it where it is (desktop's `change_part_type`).
- The Text tool's vertical alignment names where the text goes from its point: Top puts
  it above. Orca's stored value is the other way round (its `top` is the text's top on
  the point), so Top saves `bottom`; files stay the same as desktop's.
- The right-click menus (object, group, plate, layer slider) are dense like desktop's:
  24 px rows in small text, 210 px wide, so the object menu fits a laptop screen without
  scrolling (`.object-menu` in `styles/objects-layers.css`). On a touch screen the rows
  are 32 px with normal text, so a finger can still hit them; the menu scrolls there.
- The object menu uses desktop's words for copies: an "Instances" submenu with Add
  instance, Remove instance and Set number of instances… (new copies go beside the last
  one, one undo step). Copy, Cut and Paste are in the object and group menus, and Paste in
  the plate menu, because phones have no Ctrl+C / Ctrl+X / Ctrl+V. "Move to plate" (object
  and group menus) puts the copies on the same spot of another plate, or a new one, and
  shows that plate.
- "Subdivide mesh (loses paint)" is desktop's "Subdivision mesh (Lost color)"
  (`ObjectList::smooth_mesh`) in the object and part menus: Orca's
  `TriangleMeshDeal::smooth_triangle_mesh` (igl::loop), four triangles for one, on the
  object's model parts (negative parts, modifiers and blockers keep their shape) or the
  chosen part, one undo step. Paint is dropped (`reset_extra_facets`), like desktop.
  Greyed out when a part has holes (the project's `holes` per volume, desktop's
  `can_smooth_mesh`); past 1 million triangles it asks first. OrcaSlicer's version hands
  any mesh to igl::loop, which crashes on repeated faces or an edge shared by three
  faces, so the upstream engine first runs Snapmaker 2.4.3's clean-up and refuses those.
  libigl runs its loops one at a time here (`IGL_PARALLEL_FOR_FORCE_SERIAL`): its own
  threads found no free browser worker after Simplify, and Subdivide never finished.
- Mesh boolean: the toolbar's card is desktop's (two parts). The object menu's "Mesh
  boolean" joins all the object's parts into one in a single step (greyed out with one
  part); negative parts and modifiers stay. The engine takes `b = -1` for "all the other
  parts" and applies them one after another. When mcut can't do it (an empty result, a
  difference that cut nothing, a union left side by side where the parts overlap), the
  engine refuses with desktop's "Unable to perform boolean operation on selected parts"
  and the reason it finds (a mesh with holes, one crossing itself), shown in the card and
  as a notice; desktop silently keeps the uncut part.
- Paint: the toolbar button picks what is painted and the card's title says it (no tabs in
  the card). Colour painting shows desktop's filament squares with the number inside, and
  desktop's Height range tool (every part of that object copy, from the tapped height up).
  Every kind has the Section view slider: nothing above it is drawn (a clipping plane on
  the part materials), hit (the engine's ray goes on through) or painted (TriangleSelector's
  clipping plane). Support painting has Highlight overhangs (faces whose normal points down
  past the angle, TriangleSelector's own test, drawn over the parts) and On overhangs only
  (the engine's `highlight_by_angle`).
- Remap filaments (colour painting, desktop's `GLGizmoMmuSegmentation::render_filament_remap_ui`):
  a row of squares, one per filament and mix, each in the colour and number of the
  filament its paint becomes; tapping one opens a small pop-up of every filament to pick
  from. Remap moves all of them at once (so 1 and 2 can swap) as one undo step and says
  "Filament remapping finished."; Cancel leaves the paint. The engine's `remapPaint`
  (`paint_api.cpp`) runs TriangleSelector's `remap_triangle_state` on every part, as desktop
  does. Mixes are just the numbers after the filaments, so they remap the same way. It
  changes the selected object, or every object on the plate when none is selected (desktop's
  tool always has one object). One difference: desktop also moves the unpainted faces when
  filament 1 moves (they show as 1 there); here they move with the part's own filament,
  the one they show and print with, which is 1 unless the part is set to another.
- Long-press menus ignore clicks until a press starts on the menu, or lifting the finger
  picks an item.
- Edits that take a while show the loading screen (`busyWhile` in `store.ts`) until the
  3D view has actually redrawn.
- On a phone an open tool stacks toolbar, its card (at most half the screen) and the
  model; settings hide until Done. The toolbar stays visible even with no model.

## Cut

Like desktop's Cut (C), on Orca's own `Cut` class (`CutUtils.cpp`).

- The plane is a position and a turn (`lib/cut.ts`, the store's `cutZ` and
  `cutRotation`): it starts flat half way up and turns by X, then Y, then Z degrees
  about the bed's axes, like an instance's rotation. Its arrow (normal) is the turned
  +Z; the position is how far along the arrow from the bed under the object's middle,
  so a flat plane's position is its height. The engine's `cutObject(o, i, json)` builds
  the same plane from the same numbers and the instance's own box.
- In the 3D view, desktop's handles (`CutGrabbers` in `Viewport.tsx`): a grey ball on a
  yellow stem along the arrow moves the plane, red arrows tilt it about its own X and
  green about its Y (Shift or the snap button: 1 mm, 15°). A click on the plane flips it;
  a white line (`cutOutline`) shows where it meets the object. The panel has the
  position, Tilt X / Tilt Y, Flip plane (same plane, arrow the other way: X + 180°,
  position negated) and Reset.
- Each half: Keep (as it stands), Flip onto cut (Orca's PlaceOnCut: the cut face on
  the bed), Upside down (Orca's Flip) or Throw away; on a phone both fold into one
  Picker row. "Keep both halves as parts of one object" is Orca's KeepAsParts.
- A right-click on the object (a long press on a touch screen) sends the separate piece
  under it to the other side, like desktop's part selection: the engine's `cutPieces`
  cuts the object, splits it into its pieces and says which side each is on; the page
  draws them in their side's colour, and the cut sends `pieces` (per piece: upper?) for
  Orca's `perform_by_contour`. Moving or flipping the plane drops the choice.
- Connectors tab: the view turns to the cut face (the upper half hidden), and back when you leave it, and a click
  adds a connector there; drag one to move it, click to choose it (Ctrl + click for
  more), Del removes the chosen ones. Plug, Dowel or Snap; circle, square, hexagon or
  triangle; straight or tapered; size, depth and the gaps round them, like desktop
  (desktop's 2.5 mm starting size is 5 mm here). The engine adds each as a negative
  volume with Orca's `cut_info`, so `Cut` makes the plug on one half and the hole in
  the other; dowels print as their own objects. With connectors both halves are kept.
- Cut: Flat or Dovetail (desktop's Dovetail mode, Orca's `perform_with_groove`): a
  tongue on the lower half along the plane's Y, in a groove of the upper. Depth and
  width (desktop's start: depth (x+y+z)/60, at least 1 mm; width four depths), flap
  and groove angles, the gaps (Orca's tolerances), and Turn (the plane's Z angle)
  for the tongue's direction. The 3D view draws the surface it cuts along
  (`grooveSurface` in `lib/cut.ts`) at the gizmo, and the request sends `groove` and
  `spot` (where the gizmo is on the plane). No connectors, moved pieces or parts of
  one object with a dovetail; Cut is off while its sloping sides cross (`grooveFits`).
  "Several" is desktop's Multiple (both engines since Snapmaker Orca 2.4.2 / OrcaSlicer
  2.5.4): Count (1 to 100) tongues side by side along the plane's X, centred, each slot
  `gap + grooveWidth` from the next (`grooveWidth` is Orca's `calculate_groove_width`,
  with the object's bounding sphere as its radius, like desktop's `m_radius`). Gap is
  greyed out with one tongue and capped at the plate's longer side / (count - 1).
- Tilting turns the plane about the gizmo, like desktop: `turnPlane` keeps the gizmo's
  point and changes the position; the store's `cutSpot` is where the gizmo sits on the
  plane. While cutting, a press on the model does not move it.
- Painting is carried onto the halves (`paint_remap.hpp`); the cut faces stay unpainted.
- Both halves kept as objects: they are named "… (upper)" and "… (lower)" and set apart
  on the plate (`placeApart`, like Arrange selection). Desktop leaves them where they
  stood, often inside each other, under one name.

## Big models

Over 1M triangles on a plate slows slicing and can crash a phone's tab.

- Any device: the action bar offers Simplify (to about 500k per plate).
- Phones and tablets: before the model is drawn, a question offers Simplify / Open as is /
  Cancel ("Don't ask again" kept in `cloud-slicer:ask-simplify:v1`). Painted models keep
  their painting.
- Convert is asked before the first draw on every device, so the model isn't drawn twice.
- Only the shown plate is drawn.

## Why

- Each tool follows its desktop counterpart's code; arrange is the one hand-written
  exception (libnest2d breaks in wasm).
- Text uses Noto fonts from npm (`@expo-google-fonts`) and Hebrew fonts, laid out right to
  left (desktop prints Hebrew backwards).
  See [decisions.md](../decisions.md#plates-and-tools).

## Tests

`toolbar.mjs` (split in CI: `TOOLBAR_PART=assemble`), `transform-fields.mjs`,
`multi-select.mjs`, `view-touch.mjs`, `heavy.mjs`, `busy.mjs`, `layout-fixes.mjs`.

## Open

- Cut has neither desktop's line cut nor connector auto-place. Simplify remaps painting onto the simplified mesh. No assembly view,
  Reload from disk or text styles (left out).
