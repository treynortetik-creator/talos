// The 3D scene: every page a flat shape coloured by its place and sized by how linked it is, a ring on the chosen page, text labels drawn on canvas, a slow turn (none with
// reduced motion, which also lays the graph out before drawing it), hover and choice light up a page's links. This file and the libraries it uses are their own bundle
// (vite.graph.config.ts), loaded only when the graph screen draws a graph in a browser that can; nothing here runs on any other screen.
// One WebGL context for the screen's life. Titles are note content: drawn as canvas text, never as HTML.
import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import { labelled, radius, type GraphModel, type Shown } from '../graph-logic.ts';
import { pickAt, type PickNode } from './pick.ts';
import { guardPointers } from './pointers.ts';
import type { GraphScene, SceneOptions } from './scene-types.ts';
import { labelTexture, ringTexture, shapeTexture, type Shape } from './textures.ts';

type GNode = PickNodeLike & { degree: number; place: 0 | 1 | 2; __threeObj?: THREE.Object3D };
type PickNodeLike = { id: number; x?: number; y?: number; z?: number };
type GLink = { source: number | GNode; target: number | GNode };
// the library is typed against three's own types, which are a separate package: this is the part of it the scene uses
interface Engine {
  [k: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const SHAPES: Shape[] = ['mine', 'team', 'company'];
const TOP_LABELS = 30;
const endId = (e: number | GNode): number => (typeof e === 'object' ? e.id : e);
const noRaycast = (): void => {}; // a ring or a label is never what a click lands on: the disc is

export const mountScene = (el: HTMLElement, model: GraphModel, o: SceneOptions): GraphScene => {
  let colors = o.colors();
  let hover: number | null = null;
  let chosen: number | null = null;
  let shown: Shown = { nodes: [], edges: [], degree: new Map() };
  let matches: ReadonlySet<number> = new Set();
  let neighbours: ReadonlySet<number> = new Set();
  let wanted = new Set<number>();
  let fitted = false;
  let lastFit = -1;
  const gnodes = new Map<number, GNode>();

  const lit = (l: GLink): boolean => [hover, chosen].some((id) => id !== null && (id === endId(l.source) || id === endId(l.target)));

  // one texture and material per place, one for the ring: never a canvas per page
  let discs = new Map<number, THREE.SpriteMaterial>();
  const disc = (place: number): THREE.SpriteMaterial => {
    let m = discs.get(place);
    if (!m) {
      const color = [colors.mine, colors.team, colors.company][place]!;
      m = new THREE.SpriteMaterial({ map: shapeTexture(SHAPES[place]!, color, colors.ground), transparent: true, depthWrite: false });
      discs.set(place, m);
    }
    return m;
  };
  let ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringTexture(colors.ring), transparent: true, depthWrite: false }));
  ring.raycast = noRaycast;
  // labels are made the first time a page needs one, then only shown or hidden
  let labels = new Map<number, THREE.Sprite>();
  const labelOf = (n: GNode, r: number): THREE.Sprite => {
    let s = labels.get(n.id);
    if (!s) {
      const t = labelTexture(model.nodes[n.id]!.title, colors.ink);
      s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t.tex, transparent: true, depthWrite: false }));
      s.scale.set(t.w * 0.12, t.h * 0.12, 1);
      s.position.set(r * 1.3 + (t.w * 0.12) / 2, r * 1.1, 0);
      s.raycast = noRaycast;
      labels.set(n.id, s);
    }
    return s;
  };
  const want = (): void => {
    wanted = labelled(shown, { hovered: hover, chosen, matches, neighbours, top: TOP_LABELS });
  };
  const sync = (): void => {
    want();
    for (const n of g.graphData().nodes as GNode[]) {
      const obj = n.__threeObj;
      if (!obj) continue;
      const r = radius(n.degree);
      const have = labels.get(n.id);
      if (wanted.has(n.id)) {
        const s = labelOf(n, r);
        if (s.parent !== obj) obj.add(s);
        s.visible = true;
      } else if (have) have.visible = false;
      if (n.id === chosen) {
        ring.scale.set(r * 2.7, r * 2.7, 1);
        if (ring.parent !== obj) obj.add(ring);
      }
    }
    if (chosen === null) ring.removeFromParent();
  };
  const refreshLinks = (): void => {
    g.linkColor(g.linkColor()).linkWidth(g.linkWidth()).linkDirectionalParticles(g.linkDirectionalParticles());
  };

  const nodeObject = (n: GNode): THREE.Object3D => {
    const r = radius(n.degree);
    const group = new THREE.Group();
    const d = new THREE.Sprite(disc(n.place));
    d.scale.set(r * 2, r * 2, 1);
    group.add(d);
    if (wanted.has(n.id)) {
      const l = labelOf(n, r);
      l.visible = true;
      group.add(l);
    }
    if (n.id === chosen) {
      ring.scale.set(r * 2.7, r * 2.7, 1);
      group.add(ring);
    }
    return group;
  };

  // The page whose disc is under a click, by the click's own position (see pick.ts).
  const clickAt = (ev: MouseEvent): void => {
    const rect = el.getBoundingClientRect();
    const cam = g.camera() as THREE.PerspectiveCamera;
    const perUnit = rect.height / 2 / Math.tan(((cam.fov ?? 50) * Math.PI) / 360);
    const at = new THREE.Vector3();
    const nodes: PickNode[] = [];
    for (const n of g.graphData().nodes as GNode[]) if (n.x !== undefined) nodes.push({ id: n.id, x: n.x, y: n.y ?? 0, z: n.z ?? 0, radius: radius(n.degree) });
    const hit = pickAt(
      nodes,
      {
        toScreen: (n) => g.graph2ScreenCoords(n.x, n.y, n.z),
        distance: (n) => cam.position.distanceTo(at.set(n.x, n.y, n.z)),
        perUnit,
      },
      { x: ev.clientX - rect.left, y: ev.clientY - rect.top },
    );
    o.onChoose(hit);
  };

  const g = new (ForceGraph3D as unknown as new (el: HTMLElement, c: object) => Engine)(el, { controlType: 'orbit' })
    .width(el.clientWidth)
    .height(el.clientHeight)
    .backgroundColor(colors.ground)
    .showNavInfo(false)
    .graphData({ nodes: [], links: [] })
    .nodeId('id')
    .nodeVal((n: GNode) => 1.5 + Math.sqrt(n.degree))
    .nodeLabel(() => '') // the title is the canvas text beside the disc, never HTML
    .nodeThreeObject(nodeObject)
    .linkColor((l: GLink) => (lit(l) ? colors.lit : colors.link))
    .linkOpacity(0.35)
    .linkWidth((l: GLink) => (lit(l) ? 1.2 : 0))
    // no moving dots under reduced motion
    .linkDirectionalParticles((l: GLink) => (!o.reducedMotion && lit(l) ? 2 : 0))
    .linkDirectionalParticleWidth(1.6)
    .linkDirectionalParticleSpeed(0.004)
    .onNodeHover((n: GNode | null) => {
      hover = n ? n.id : null;
      el.style.cursor = n ? 'pointer' : 'default';
      sync();
      refreshLinks();
    })
    // the library hands a click the page it last hovered, found by a throttled raycast: a quick tap can be released before that raycast ran. Every click picks by its own position.
    .onNodeClick((_n: GNode, ev: MouseEvent) => clickAt(ev))
    .onBackgroundClick((ev: MouseEvent) => clickAt(ev));
  g.d3Force('link')?.distance(60);
  g.d3Force('charge')?.strength(-140);

  const settled = (): void => {
    if (fitted) return;
    fitted = true;
    lastFit = o.reducedMotion ? 0 : 400;
    g.zoomToFit(lastFit, 40); // reduced motion: the frame jumps into place, no glide
    o.onDrawn();
  };
  // the first settle frames the whole graph; a later search must not move the camera
  if (o.reducedMotion) g.warmupTicks(200).cooldownTicks(0).onEngineTick(() => {}).onEngineStop(settled); // laid out before it is drawn: nothing drifts on screen
  else g.cooldownTicks(200).onEngineStop(settled);
  g.renderer().setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const canvas = g.renderer().domElement as HTMLCanvasElement;
  const lost = (e: Event): void => {
    e.preventDefault();
    o.onLost();
  };
  canvas.addEventListener('webglcontextlost', lost);

  // orbit controls: wheel and pinch zoom, drag turns, right-drag or shift-drag pans, one finger turns and two pinch and pan
  const c = g.controls();
  c.enableDamping = !o.reducedMotion;
  c.dampingFactor = 0.12;
  c.zoomSpeed = 1.2;
  c.screenSpacePanning = true;
  c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  // a slow turn round the middle (none with reduced motion); the person touching the graph stops it for good
  c.autoRotate = !o.reducedMotion;
  c.autoRotateSpeed = 0.4;
  const stop = (): void => {
    c.autoRotate = false;
  };
  c.addEventListener('start', stop);
  // the wheel is the graph's: no page scroll or browser zoom may take it (the controls do the zoom themselves)
  const noScroll = (e: WheelEvent): void => e.preventDefault();
  el.addEventListener('wheel', noScroll, { passive: false });
  const unguard = guardPointers(c, el);
  const ro = new ResizeObserver(() => g.width(el.clientWidth).height(el.clientHeight));
  ro.observe(el);

  // for the end-to-end tests only: compiled out of every other build (vite.graph.config.ts `define`)
  const hooks = window as unknown as { __exploreGraph?: object };
  if (__NYX_TEST_HOOKS__) {
    hooks.__exploreGraph = {
      camera: () => g.camera().position.distanceTo(c.target),
      position: () => g.camera().position.toArray(),
      pointers: () => [...(c._pointers as number[])],
      fitted: () => fitted,
      fitMs: () => lastFit,
      autoRotate: () => c.autoRotate,
      ground: () => g.backgroundColor(),
      damping: () => c.enableDamping,
      particles: (i: number) => (g.linkDirectionalParticles() as (l: GLink) => number)({ source: i, target: i }),
      labels: () => [...labels.values()].filter((s) => s.visible && s.parent).length,
      nodeScreen: (i: number) => {
        const n = gnodes.get(i);
        if (!n || n.x === undefined) return null;
        const p = g.graph2ScreenCoords(n.x, n.y ?? 0, n.z ?? 0);
        const r = el.getBoundingClientRect();
        return { x: r.left + p.x, y: r.top + p.y };
      },
    };
  }

  const dropMaterials = (): void => {
    for (const m of discs.values()) {
      m.map?.dispose();
      m.dispose();
    }
    discs = new Map();
    for (const s of labels.values()) {
      s.removeFromParent();
      s.material.map?.dispose();
      s.material.dispose();
    }
    labels = new Map();
    ring.removeFromParent();
    ring.material.map?.dispose();
    ring.material.dispose();
  };

  return {
    setShown(next, hit) {
      shown = next;
      matches = hit;
      const nodes = next.nodes.map((i): GNode => {
        let n = gnodes.get(i);
        if (!n) {
          n = { id: i, degree: 0, place: model.place[i]! };
          gnodes.set(i, n);
        }
        n.degree = next.degree.get(i) ?? 0;
        return n;
      });
      want();
      g.graphData({ nodes, links: next.edges.map(([a, b]) => ({ source: a, target: b })) });
    },
    choose(i, near) {
      chosen = i;
      neighbours = near;
      sync();
      refreshLinks();
    },
    flyTo(i) {
      const n = gnodes.get(i);
      if (!n || n.x === undefined) return;
      const cam = g.camera().position.clone().sub(c.target);
      const dir = cam.lengthSq() > 0 ? cam.normalize() : new THREE.Vector3(0, 0, 1);
      const far = 150;
      g.cameraPosition({ x: n.x + dir.x * far, y: (n.y ?? 0) + dir.y * far, z: (n.z ?? 0) + dir.z * far }, { x: n.x, y: n.y ?? 0, z: n.z ?? 0 }, o.reducedMotion ? 0 : 600);
    },
    zoomBy(factor) {
      const p = g.camera().position.clone().sub(c.target).multiplyScalar(1 / factor);
      g.camera().position.copy(p.add(c.target));
      c.update();
    },
    fit() {
      lastFit = o.reducedMotion ? 0 : 400;
      g.zoomToFit(lastFit, 40);
    },
    recolor() {
      colors = o.colors();
      dropMaterials();
      ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringTexture(colors.ring), transparent: true, depthWrite: false }));
      ring.raycast = noRaycast;
      g.backgroundColor(colors.ground).nodeThreeObject(nodeObject);
      refreshLinks();
      sync();
    },
    destroy() {
      ro.disconnect();
      c.removeEventListener('start', stop);
      el.removeEventListener('wheel', noScroll);
      canvas.removeEventListener('webglcontextlost', lost);
      unguard();
      if (__NYX_TEST_HOOKS__) hooks.__exploreGraph = undefined;
      dropMaterials();
      g.renderer?.().forceContextLoss?.();
      g._destructor?.();
      el.replaceChildren();
    },
  };
};
