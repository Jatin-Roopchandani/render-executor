"use strict";

// Renderer factory — the ONE place the concrete engine is chosen. The
// orchestrator calls createRenderer() and depends only on the Renderer
// interface; it never imports a concrete engine. Swap engines by env:
//   RENDERER_IMPL=hyperframes (default) | remotion | custom | …

const { HyperFramesRenderer } = require("./HyperFramesRenderer");
// Future engines — each just implements Renderer.render():
// const { RemotionRenderer } = require("./RemotionRenderer");

function createRenderer(impl = process.env.RENDERER_IMPL || "hyperframes") {
  switch (impl) {
    case "hyperframes":
      return new HyperFramesRenderer();
    // case "remotion":
    //   return new RemotionRenderer();
    default:
      throw new Error(`unknown RENDERER_IMPL: ${impl}`);
  }
}

module.exports = { createRenderer };
