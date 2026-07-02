"use strict";

/**
 * Renderer — the contract every render engine must satisfy.
 *
 * A Renderer turns a (template + variables) into a local VIDEO FILE. That's it.
 * It knows NOTHING about SQS, S3, or the job lifecycle — the orchestrator owns
 * all of that. This is the seam that makes the engine swappable: HyperFrames
 * today, Remotion or a custom engine tomorrow, with zero changes to the
 * orchestrator.
 *
 * @typedef {Object} RenderJob
 * @property {string} renderId   Unique id for this render.
 * @property {string} template   Logical template/style id. The renderer resolves
 *                               it to whatever it needs (HyperFrames: a template
 *                               dir; Remotion: a composition id). The
 *                               orchestrator never interprets this.
 * @property {Object} variables  Data to fill the template (copy, colors, image
 *                               URLs, prices, …). Engine-agnostic.
 * @property {number} [fps]      Frames per second (default 30).
 *
 * @typedef {Object} RenderOutput
 * @property {string} videoPath  Absolute path to the produced .mp4 on local disk.
 *
 * Contract for `render(job, workdir)`:
 *   - `workdir` is a fresh, empty temp dir the renderer may use for scratch and
 *     for the output file. The orchestrator deletes it afterwards.
 *   - MUST produce a playable mp4 and return its path in `videoPath`.
 *   - MUST throw on any failure. The orchestrator treats a throw as "render
 *     failed" → the SQS message is NOT deleted → it redelivers/dead-letters.
 *   - SHOULD respect being CPU-only/deterministic; that's an engine concern,
 *     not the orchestrator's.
 */
class Renderer {
  /**
   * @param {RenderJob} job
   * @param {string} workdir
   * @returns {Promise<RenderOutput>}
   */
  // eslint-disable-next-line no-unused-vars
  async render(job, workdir) {
    throw new Error("Renderer.render() must be implemented by a subclass");
  }
}

module.exports = { Renderer };
