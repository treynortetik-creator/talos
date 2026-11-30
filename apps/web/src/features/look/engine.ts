// The lazy chunk of the Amphora look: the timeline, the layer over the page, the geometry and the 3D scene (with three.js).
// Fetched once the page is idle (loadStage.ts), never at start-up. A switch that comes before it has loaded is a plain one.
export { TransitionController } from './controller.ts'
export { describePanels } from './describe.ts'
export { createDom } from './domLayer.ts'
export { prefetchTextures } from './jarModel.ts'
export { slotFor } from './slots.ts'
export { createWarmStage } from './stage.ts'
