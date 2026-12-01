# Traffic Simulation 2.0

A web remaster of the [original WPF traffic simulator](https://github.com/VictorNagibator/TrafficSimulation):
draw a city out of roads and junctions, fill it with traffic and watch it flow — now in the
browser, with a new driving model, coordinated traffic lights, a living city around the roads,
day and night, rain, and an interface in Russian and English.

**Live demo: https://victornagibator.github.io/TrafficSimulationWeb/**

Everything runs client-side: a TypeScript simulation engine, a Canvas 2D renderer and a small
Preact interface. No server, no account; the city is saved in the browser and can be exported to
a file.

---

## Features

| Area | What it does |
| --- | --- |
| Road network | Two-way and one-way roads, 1–5 lanes per direction, names, speed limits, road condition |
| Editing | Draw roads by clicking; **crossing an existing road creates a junction automatically**; chain roads; snap to junctions, roads, a 5 m grid or 15° angles; drag junctions to reshape the network while traffic keeps running; bulldozer; undo/redo |
| Driving | Intelligent Driver Model: smooth acceleration and braking, a personal safe gap and headway for every driver, slower in curves, in the rain and on worn roads |
| Lanes | Lane discipline (right turns from the right lane, left turns from the left lane), route-driven lane changes, overtaking slower traffic, pulling out around broken-down vehicles |
| Junctions | Smooth turning paths; conflict detection between paths; give way to the right; left turns give way to oncoming traffic; "don't block the box"; deadlock resolution; drivers re-route around jammed exits |
| Traffic lights | Junction-level signal plans: opposite approaches share a phase, green → yellow → all-red → next phase, per-phase green time, switch phase manually, left-turners clear at the end of the phase |
| Incidents | Accidents (sometimes involving two cars) and breakdowns block a lane for a while, with hazard lights, warning triangles and debris |
| Environment | Rain periods (slower, longer headways, more accidents, wet look), day/night cycle with headlights, street lamps, lit windows and sun-angle shadows |
| Road wear | Every pass wears the road down; worn roads get cracks and potholes, slow traffic down, raise the accident rate, and are repaired by road works |
| City | Buildings, courtyards, parks and trees are generated in every block enclosed by roads |
| Overlays | Traffic density and road condition heat maps, street names, speed-limit signs, lane arrows, one-way arrows, scale bar |
| Inspectors | Click a road, junction or vehicle to inspect and edit it; follow a vehicle with the camera and see its planned path and why it is waiting |
| Statistics | Vehicles, average speed with a history chart, junction crossings per minute, incidents |
| Persistence | Autosave in the browser, export/import to a `.json` file, four starting templates |
| Interface | Russian and English, keyboard shortcuts, touch support (pan and pinch zoom), responsive layout |

---

## Getting started

Requirements: **Node.js 20+**.

```bash
git clone https://github.com/VictorNagibator/TrafficSimulationWeb.git
cd TrafficSimulationWeb
npm install

npm run dev        # development server with hot reload
npm test           # unit and integration tests (Vitest)
npm run build      # type check and production build into dist/
npm run preview    # serve the production build
```

The production build is a static site (`dist/`), so it can be hosted anywhere that serves files.
Every push to `main` is deployed to GitHub Pages by `.github/workflows/pages.yml`.

---

## Using the simulator

| Control | Action |
| --- | --- |
| **City menu** (top left) | Start from a template (grid town, ring city, village, empty map), save to / open from a file, clear the map |
| **Play / speed** | Pause or run at 0.5× – 8× |
| **Select tool** (`V`) | Click a road, junction or vehicle to open it; drag a junction to move it; drag the map to pan |
| **Road tool** (`R`) | Click to start, click to place the end, keep clicking to chain roads; `Shift` snaps the angle; right click or `Esc` stops. Lane count, direction, speed limit and grid snapping are set in the tool panel |
| **Bulldozer** (`X`) | Click a road, junction or vehicle to remove it |
| **Vehicles** | Add 10 vehicles, remove all, send tow trucks to clear incidents |
| **Overlays** | Traffic density (`T`), road condition (`Q`), street names (`N`) |
| **Settings** | Time of day and day length, weather, incident rates and durations, road wear and repairs, overtaking eagerness, default green time |
| **Other keys** | `Space` play/pause, `Ctrl+Z` / `Ctrl+Y` undo/redo, `Del` delete selection, `F` fit the city, `+`/`−` zoom, `?` help |

---

## Architecture

```
src/
├── engine/            # the simulation: no DOM, runs in Node for tests
│   ├── math.ts        # vectors, angles, segments, polylines (Y axis points down)
│   ├── random.ts      # seeded RNG: a seed reproduces a run exactly
│   ├── constants.ts   # physical constants
│   ├── settings.ts    # city settings and their validation
│   ├── network.ts     # what the user edits: junctions, roads, editing operations
│   ├── geometry.ts    # derived: lanes, turning paths, conflicts, approaches, signal phases
│   ├── signals.ts     # junction-level signal controller
│   ├── vehicle.ts     # vehicle types and state
│   ├── simulation.ts  # the step: weather, clock, signals, junction control, driving
│   ├── presets.ts     # template cities
│   └── persistence.ts # save files
├── render/            # Canvas 2D drawing
│   ├── camera.ts      # metres <-> pixels, zoom and pan
│   ├── scene.ts       # cached road surfaces and markings (Path2D)
│   ├── decor.ts       # city blocks, buildings and trees from the faces of the road graph
│   ├── sprites.ts     # top-down vehicle artwork, cached per size
│   ├── effects.ts     # light, tree and ground textures
│   └── renderer.ts    # the frame: ground, roads, vehicles, lights, weather, overlays
└── ui/                # Preact interface
    ├── controller.ts  # main loop, tools, undo history, autosave
    ├── i18n.ts        # Russian and English strings
    └── *.tsx          # panels and controls
```

The engine keeps the split the original refactoring introduced: it knows nothing about pixels,
the renderer only reads it, and the interface talks to it through the controller.

### Network and geometry

`Network` stores only what a person edits: junction positions and the roads between them with
their properties. Everything else is **derived** by `buildGeometry` whenever the network's
geometry revision changes:

- each road is trimmed back from its junctions far enough for the widest neighbour and a zebra
  crossing, and split into lanes (lane 0 is the rightmost lane, as in the original);
- every lane gets **connectors**: Bézier turning paths to the lanes it may continue on, following
  the lane discipline; a lane that would otherwise lead nowhere takes the turn on its side;
- every pair of connectors from different lanes that cross, come too close or merge into the same
  lane is marked as **conflicting**;
- approaches are grouped into **signal phases** by axis.

Editing while vehicles drive is safe: after a rebuild every vehicle is mapped back onto the new
lanes by position, so splitting a road, adding lanes or moving a junction does not teleport
anyone. The original paused the simulation while a road was being edited.

Because new roads automatically get a junction wherever they cross an existing one, the road graph
is always planar. The renderer uses that to find the city blocks — the faces of the graph — and
fills them with buildings, courtyards, parks and trees.

### One step

The simulation advances in fixed steps of 1/20 s:

1. **The world changes**: clock, weather, road repairs and signal timers.
2. **Junctions hand out permissions**: the vehicle at the front of each approach lane asks to
   enter. It may go when its light allows it, no conflicting path is occupied or already granted,
   there is room behind the junction, and it does not have to give way (to the right at an
   uncontrolled junction, to oncoming traffic when turning left). A vehicle that was already
   allowed keeps its permission; if everybody waits for everybody, the one that has waited
   longest goes.
3. **Every vehicle decides** how to accelerate from the same snapshot of the world, using the
   Intelligent Driver Model against whatever is ahead — another vehicle, a stop line, or the
   speed of the coming turn — and considers lane changes.
4. **Every vehicle moves**. The distance covered is capped by the gap ahead, so vehicles never
   overlap, whatever the model says.

### Units

Lengths are metres, durations seconds, speed limits km/h (converted to m/s by the dynamics).
Incident and rain rates are percentages **per minute**, so they do not depend on the step length.

---

## What changed compared to the original

### Bugs fixed

| Original behaviour | Now |
| --- | --- |
| Accident and breakdown chances were per 0.1 s tick (0.3 % + 0.3 %), so every car was disabled every ~17 seconds; rain (1 % per tick) almost never stopped | Rates are per minute, with sensible defaults |
| Splitting a road reset the pieces' speed limit and quality to the city defaults (`City.AddRoad` overwrote them) | Pieces keep every property of the original road |
| Deleting a road left its traffic lights running in the controller | Signals belong to junctions and follow the network |
| Lights of one junction were independent and could show conflicting greens | One plan per junction, one green phase at a time, with yellow and all-red clearance |
| Four cars arriving at once at an uncontrolled junction waited for each other forever | Deadlock detection lets the longest-waiting driver go; permissions are sticky |
| Vehicles stopped instantly (speed set to 0), teleported across junctions and between lanes | Physical acceleration and braking, smooth turning paths, animated lane changes |
| New cars could appear on top of existing ones | Spawning checks the gap on the lane |
| Roads only ever wore down | Worn roads are repaired by road works (optional) |
| Junctions left without roads stayed in the index | They are removed; a junction that only joins two halves of a straight road is merged back |
| A new road could not cross an existing one | The crossing becomes a junction |
| No save/load, Windows-only | Autosave, file export/import, runs in any modern browser |

### Known limitations

- Roads are straight segments; there are no curves or roundabouts.
- Vehicles have no destination: at each junction they pick a movement, preferring straight on and
  avoiding congested exits.
- Signal plans are fixed-time; there is no detector-actuated control or green wave optimisation.

---

## Tests

```bash
npm test
```

The engine tests run in Node and cover geometry helpers, network editing (automatic junctions,
splitting, merging, validation, persistence), lane and turn generation, path conflicts, signal
phases, and driving behaviour: acceleration limits, car following without contact, overtaking
broken-down vehicles, stopping at red lights, giving way to the right, resolving the four-way
standoff, not blocking junctions, U-turns at dead ends, incident rates, road wear and repairs,
editing under traffic, determinism, and three-minute runs of every template city with invariant
checks (no overlaps, no NaN, traffic keeps flowing).
