"use strict";

// HyperFramesRenderer — the ONLY file in this project that knows HyperFrames
// exists. Everything HyperFrames-specific is contained here:
//   - the "private copy per render" workaround (a successful render deletes
//     HyperFrames' own dist/cli.js, so each render runs from a throwaway copy),
//   - chrome-headless-shell wiring (deterministic BeginFrame capture),
//   - template resolution + the variables file,
//   - software/CPU rendering and the background-image authoring rule.
// To add another engine (Remotion, custom), write a sibling class with the same
// render() signature and register it in ./index.js — nothing else changes.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const { Renderer } = require("./Renderer");
const cfg = require("../config");
const log = require("../logger");

// Pristine HyperFrames install, copied once at bootstrap so each render gets a
// fresh, un-wiped copy. (See bootstrap.sh.)
const HF_PRISTINE = process.env.HF_PRISTINE_DIR || "/opt/hf-pristine";
// Where the HTML/GSAP templates live on the box (bundled or pulled).
const TEMPLATES_DIR = process.env.TEMPLATES_DIR || "/opt/render-templates";

class HyperFramesRenderer extends Renderer {
  async render(job, workdir) {
    const fps = job.fps || 30;

    // 1. Resolve the logical template id → a HyperFrames template dir.
    const templateDir = this._resolveTemplate(job.template);

    // 2. Write the variables HyperFrames will inject (--variables-file).
    const variablesFile = path.join(workdir, "variables.json");
    fs.writeFileSync(variablesFile, JSON.stringify(job.variables || {}));

    // 3. Private copy of HyperFrames (self-wipe fix). Run via node + the copy's
    //    cli.js so the global install is never touched.
    const hfCopy = path.join(workdir, "hf");
    fs.cpSync(HF_PRISTINE, hfCopy, { recursive: true });
    const cliJs = path.join(hfCopy, "dist", "cli.js");
    if (!fs.existsSync(cliJs)) {
      throw new Error(`HyperFrames cli.js not found in pristine copy at ${cliJs}`);
    }

    // 4. Render → mp4.
    const out = path.join(workdir, "out.mp4");
    await this._run(
      [
        cliJs,
        "render",
        templateDir,
        "-o",
        out,
        "--variables-file",
        variablesFile,
        "-f",
        String(fps),
        "-q",
        "standard",
        "--workers",
        "3",
      ],
      {
        // chrome-headless-shell (deterministic) + software/CPU rendering.
        PRODUCER_HEADLESS_SHELL_PATH: process.env.PRODUCER_HEADLESS_SHELL_PATH || "",
        PUPPETEER_EXECUTABLE_PATH:
          process.env.PUPPETEER_EXECUTABLE_PATH ||
          process.env.PRODUCER_HEADLESS_SHELL_PATH ||
          "",
        PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "true",
        PRODUCER_BROWSER_GPU_MODE: "software",
        CONTAINER: "true",
      }
    );

    if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
      throw new Error("HyperFrames produced no output file");
    }
    return { videoPath: out };
  }

  _resolveTemplate(template) {
    // template is untrusted (from the message). Strict id, no traversal.
    if (!template || template.includes("..") || !/^[a-z0-9._-]+$/i.test(template)) {
      throw new Error(`invalid template id: ${JSON.stringify(template)}`);
    }
    const dir = path.join(TEMPLATES_DIR, template);
    // Belt-and-suspenders: ensure the resolved path stays inside TEMPLATES_DIR.
    const root = path.resolve(TEMPLATES_DIR);
    if (!path.resolve(dir).startsWith(root + path.sep)) {
      throw new Error("template path escapes TEMPLATES_DIR");
    }
    if (!fs.existsSync(path.join(dir, "index.html"))) {
      throw new Error(`template not found: ${template} (looked in ${dir})`);
    }
    return dir;
  }

  // Spawn `node <args>` with the extra env, a hard timeout, and SIGKILL on
  // exceed. Resolves on exit 0, rejects otherwise.
  _run(args, extraEnv) {
    return new Promise((resolve, reject) => {
      const child = spawn("node", args, {
        env: { ...process.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stderr = "";
      child.stdout.on("data", () => {}); // drain progress noise
      child.stderr.on("data", (d) => {
        stderr += d.toString();
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });

      const killer = setTimeout(() => {
        log.warn("hyperframes.render.timeout", { timeoutMs: cfg.renderTimeoutMs });
        child.kill("SIGKILL");
      }, cfg.renderTimeoutMs);

      child.on("error", (err) => {
        clearTimeout(killer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        clearTimeout(killer);
        if (code === 0) return resolve();
        reject(
          new Error(
            `hyperframes exited code=${code} signal=${signal}: ${stderr.trim().slice(-500)}`
          )
        );
      });
    });
  }
}

module.exports = { HyperFramesRenderer };
