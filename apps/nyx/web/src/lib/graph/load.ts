// Whether a graph can be drawn here, and getting the scene (its own bundle) when it can. The bundle is large (the 3D libraries), so it is never asked for on any screen but the
// graph's, and never in a browser that cannot draw it: that browser fetches nothing and shows the list.
import type { MountScene } from './scene-types.ts';

type CanvasLike = { getContext(kind: string): unknown };
type DocLike = { createElement(tag: 'canvas'): CanvasLike };

/** True when a WebGL context can be made (asked of a throwaway canvas, and handed back at once so it does not use up one of the browser's few). */
export function webglAvailable(doc: DocLike = document): boolean {
  try {
    const canvas = doc.createElement('canvas');
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as { getExtension?: (n: string) => { loseContext?: () => void } | null } | null;
    if (!gl) return false;
    gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    return true;
  } catch {
    return false;
  }
}

/** The scene's own bundle, by its address (the build's), or the source in development. A failure to load is the caller's to show: the list stays. */
export async function loadScene(): Promise<MountScene> {
  const mod: { mountScene: MountScene } = import.meta.env.DEV
    ? await import('./entry.ts')
    : await import(/* @vite-ignore */ __NYX_GRAPH_URL__);
  return mod.mountScene;
}
