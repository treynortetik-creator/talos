// The little pictures the scene is made of: a shape for each place (a disc for Mine, a rounded square for My team, a ring-edged disc for the Company, so the places differ
// without colour), a ring for the chosen page, and a label for a page's title. Titles are drawn as canvas text, never as HTML. One texture per place and colour, never one per page.
import * as THREE from 'three';

const SIZE = 64;
const LABEL_PX = 28;
const FACE = 'system-ui, sans-serif';

function canvas(w: number, h: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return { c, g: c.getContext('2d') as CanvasRenderingContext2D };
}

export type Shape = 'mine' | 'team' | 'company';

export function shapeTexture(shape: Shape, color: string, ground: string): THREE.Texture {
  const { c, g } = canvas(SIZE, SIZE);
  g.fillStyle = color;
  g.beginPath();
  if (shape === 'team') g.roundRect(5, 5, SIZE - 10, SIZE - 10, 14);
  else g.arc(SIZE / 2, SIZE / 2, 30, 0, Math.PI * 2);
  g.fill();
  if (shape === 'company') {
    // the ring cut into the disc, in the ground's colour
    g.strokeStyle = ground;
    g.lineWidth = 4;
    g.beginPath();
    g.arc(SIZE / 2, SIZE / 2, 21, 0, Math.PI * 2);
    g.stroke();
  }
  return new THREE.CanvasTexture(c);
}

export function ringTexture(color: string): THREE.Texture {
  const { c, g } = canvas(SIZE, SIZE);
  g.strokeStyle = color;
  g.lineWidth = 4;
  g.beginPath();
  g.arc(SIZE / 2, SIZE / 2, 28, 0, Math.PI * 2);
  g.stroke();
  return new THREE.CanvasTexture(c);
}

export function labelTexture(text: string, color: string): { tex: THREE.Texture; w: number; h: number } {
  const probe = canvas(1, 1).g;
  const font = `500 ${LABEL_PX}px ${FACE}`;
  probe.font = font;
  const t = [...text].length > 40 ? `${[...text].slice(0, 39).join('')}…` : text;
  const w = Math.ceil(probe.measureText(t).width) + 8;
  const h = 36;
  const { c, g } = canvas(w, h);
  g.font = font;
  g.fillStyle = color;
  g.textBaseline = 'middle';
  g.fillText(t, 4, h / 2);
  return { tex: new THREE.CanvasTexture(c), w, h };
}
