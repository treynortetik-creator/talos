# Third-party software

Nyx's own code is under the MIT licence (LICENSE). The pages-and-links screen (web/src/lib/graph/) draws in 3D with the libraries below. They are built into one separate
file, `graph/graph.js`, in the web app's output (web/vite.graph.config.ts), which a browser downloads only to draw that screen. Every licence below asks that its copyright and
permission notice stay with copies of the software: each package's own LICENSE file is in its folder in `node_modules`, and this list is the notice that goes with the built file.
The versions are the ones in web/package-lock.json; the two named in web/package.json are pinned exactly.

| Package | Version | Licence | Copyright |
|---|---|---|---|
| three | 0.184.0 | MIT | three.js authors |
| 3d-force-graph, three-forcegraph, three-render-objects, kapsule, accessor-fn, d3-force-3d, d3-binarytree, d3-octree, float-tooltip, data-bind-mapper | 1.80.0, 1.43.6, 1.46.0, 1.16.3, 1.5.3, 3.0.6, 1.0.2, 1.1.0, 1.8.0, 1.0.3 | MIT | Vasco Asturiano |
| d3-array, d3-color, d3-dispatch, d3-format, d3-interpolate, d3-quadtree, d3-scale, d3-scale-chromatic, d3-selection, d3-time, d3-time-format, d3-timer, internmap | 3.2.5, 3.1.1, 3.0.2, 3.1.3, 3.0.2, 3.0.2, 4.0.3, 3.1.1, 3.0.1, 3.1.1, 4.1.1, 3.0.2, 2.0.3 | ISC | Mike Bostock |
| ngraph.graph, ngraph.forcelayout, ngraph.events, ngraph.random | 20.1.2, 3.3.1, 1.4.0, 1.2.0 | BSD-3-Clause | Andrei Kashcha |
| ngraph.merge | 1.0.0 | MIT | Andrei Kashcha |
| lodash-es | 4.18.1 | MIT | OpenJS Foundation and other contributors |
| polished | 4.3.1 | MIT | Brian Hough and Maximilian Stoiber |
| preact | 11.2.0 | MIT | Jason Miller |
| tinycolor2 | 1.6.0 | MIT | Brian Grinstead |
| @tweenjs/tween.js | 25.0.0 | MIT | Tween.js authors |
| @babel/runtime | 7.29.15 | MIT | Sebastian McKenzie and other contributors |

d3-scale-chromatic also carries the colour schemes of ColorBrewer, by Cynthia Brewer, Mark Harrower and The Pennsylvania State University, under the Apache License,
Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Its LICENSE file in `node_modules/d3-scale-chromatic` has the notice in full.

None of these is named anywhere a person using Nyx can see.
