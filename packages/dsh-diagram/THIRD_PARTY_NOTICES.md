# Third-party notices

This package includes a reduced static runtime derived from
[jgraph/drawio](https://github.com/jgraph/drawio), version 31.4.5.

The draw.io source code is licensed under Apache License 2.0. Its icon sets,
stencil libraries, templates, and third-party assets retain the terms and
notices documented by the upstream project. This package does not claim
affiliation with or endorsement by draw.io Ltd or draw.io AG.

It also includes libavoid-js (vendor/drawio/js/libavoid-js), the
obstacle-avoiding edge router draw.io ships, licensed under the GNU Lesser
General Public License, Version 2.1 (vendor/drawio/js/libavoid-js/LICENSE).
Its files are included unmodified, as draw.io ships them, and draw.io's own
js/extensions.min.js, which the canvas loads at start, contains the same code.
According to draw.io's notes on the bundle (js/libavoid-js/README.md in
draw.war), libavoid.min.js is built by draw.io from the libavoid C++ library of
Adaptagrams (https://www.adaptagrams.org/, LGPL-2.1), with an embind binding
written by draw.io and a patch that removes VPSC's internal exceptions,
compiled to JavaScript with Emscripten. The repository of that build,
jgraph/drawio-libavoid, is not public. libavoid-routing.js is draw.io's own
routing code, shipped as readable source.

Only the local editor runtime and basic shape resources are included. Cloud
storage integrations, online search, server-side export, and vendor template
libraries are not enabled by this plugin.
