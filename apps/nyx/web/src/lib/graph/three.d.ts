// three ships no types (they are a separate package, and not a dependency here): this is the part of it the scene uses, and the scene is the only code that uses it.
// The rest of the app talks to the scene through scene-types.ts and never sees three.
declare module 'three' {
  export class Vector3 {
    constructor(x?: number, y?: number, z?: number);
    x: number;
    y: number;
    z: number;
    set(x: number, y: number, z: number): this;
    copy(v: Vector3): this;
    clone(): Vector3;
    add(v: Vector3): this;
    sub(v: Vector3): this;
    multiplyScalar(n: number): this;
    normalize(): this;
    lengthSq(): number;
    distanceTo(v: Vector3): number;
    toArray(): number[];
  }
  export class Texture {
    dispose(): void;
  }
  export class CanvasTexture extends Texture {
    constructor(canvas: HTMLCanvasElement);
  }
  export class SpriteMaterial {
    constructor(parameters: { map?: Texture; transparent?: boolean; depthWrite?: boolean });
    map: Texture | null;
    dispose(): void;
  }
  export class Object3D {
    parent: Object3D | null;
    visible: boolean;
    position: Vector3;
    scale: Vector3;
    raycast: (...args: never[]) => void;
    add(o: Object3D): this;
    removeFromParent(): this;
  }
  export class Group extends Object3D {}
  export class Sprite extends Object3D {
    constructor(material: SpriteMaterial);
    material: SpriteMaterial;
  }
  export class PerspectiveCamera extends Object3D {
    fov: number;
  }
  export const TOUCH: { ROTATE: number; DOLLY_PAN: number };
}
