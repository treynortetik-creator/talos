// What the graph scene (its own bundle, loaded only when a graph is drawn) offers the page, and what it asks of it. Types only: the page imports this without the scene.
import type { GraphModel, Shown } from '../graph-logic.ts';
import type { GraphColors } from './colors.ts';

export interface SceneOptions {
  /** The theme's colours now; asked for again by `recolor`. */
  colors: () => GraphColors;
  reducedMotion: boolean;
  /** A page was chosen by a click or a tap on the drawing (null: the background). */
  onChoose: (i: number | null) => void;
  /** The first layout settled and the whole graph was framed: the drawing is there. */
  onDrawn: () => void;
  /** The browser took the drawing away (a lost context). */
  onLost: () => void;
}

export interface GraphScene {
  /** Draw these pages and links (every page of the model that `shown` holds); `matches` are the search matches that get a label. */
  setShown(shown: Shown, matches: ReadonlySet<number>): void;
  /** The chosen page gets a ring, a label and lit links; null clears it. */
  choose(i: number | null, neighbours: ReadonlySet<number>): void;
  /** Move the camera to a page. */
  flyTo(i: number): void;
  zoomBy(factor: number): void;
  fit(): void;
  /** The theme changed: draw again in its colours. */
  recolor(): void;
  destroy(): void;
}

export type MountScene = (el: HTMLElement, model: GraphModel, o: SceneOptions) => GraphScene;
