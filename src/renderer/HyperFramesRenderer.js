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
const s3 = require("../s3");

// Pristine HyperFrames install, copied once at bootstrap so each render gets a
// fresh, un-wiped copy. (See bootstrap.sh.)
const HF_PRISTINE = process.env.HF_PRISTINE_DIR || "/opt/hf-pristine";
// Where BUNDLED templates live on the box (legacy string-id path).
const TEMPLATES_DIR = process.env.TEMPLATES_DIR || "/opt/render-templates";
// Cache for DYNAMIC templates pulled from S3, keyed by <id>/<version>. The S3
// payload is immutable per version, so a cached copy is always valid.
const TEMPLATE_CACHE_DIR = process.env.TEMPLATE_CACHE_DIR || "/opt/template-cache";

class HyperFramesRenderer extends Renderer {
  async render(job, workdir) {
    const fps = job.fps || 30;

    // 1. Resolve the template → a HyperFrames template dir (bundled or S3).
    const templateDir = await this._resolveTemplate(job.template);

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

  // Resolve `job.template` → a local dir with index.html. Two forms:
  //   string                          → BUNDLED template under TEMPLATES_DIR.
  //   { id, version, bucket, region } → DYNAMIC template from S3
  //     (render-templates/<id>/<version>/), cached by id/version.
  async _resolveTemplate(template) {
    if (typeof template === "string") {
      return this._bundledTemplateDir(template);
    }
    if (template && typeof template === "object" && template.id) {
      return await this._s3TemplateDir(template);
    }
    throw new Error(`invalid template: ${JSON.stringify(template)}`);
  }

  _bundledTemplateDir(template) {
    // Untrusted id — strict, no traversal.
    if (!template || template.includes("..") || !/^[a-z0-9._-]+$/i.test(template)) {
      throw new Error(`invalid template id: ${JSON.stringify(template)}`);
    }
    const dir = path.join(TEMPLATES_DIR, template);
    const root = path.resolve(TEMPLATES_DIR);
    if (!path.resolve(dir).startsWith(root + path.sep)) {
      throw new Error("template path escapes TEMPLATES_DIR");
    }
    if (!fs.existsSync(path.join(dir, "index.html"))) {
      throw new Error(`template not found: ${template} (looked in ${dir})`);
    }
    return dir;
  }

  async _s3TemplateDir({ id, version, bucket, region }) {
    if (!id || typeof id !== "string" || id.includes("..") || !/^[a-z0-9._-]+$/i.test(id)) {
      throw new Error(`invalid template id: ${JSON.stringify(id)}`);
    }
    // Lock the template bucket to grovio* (matches the fleet role's IAM scope
    // + the output-bucket lock in index.js). Defense-in-depth so a message
    // can't point the renderer at an arbitrary bucket even if IAM changed.
    if (!bucket || typeof bucket !== "string" || !/^grovio[a-z0-9.-]{0,57}$/.test(bucket)) {
      throw new Error(
        `template bucket not allowed (must be a grovio* bucket): ${JSON.stringify(bucket)}`
      );
    }
    const rg = region || cfg.region;
    // version === "draft" renders the MUTABLE draft slot (playground
    // preview/publish-validation); an integer version is the IMMUTABLE
    // published path (cacheable).
    const isDraft = version === "draft";
    let prefix, cacheDir;
    if (isDraft) {
      prefix = `render-templates/${id}/draft/`;
      cacheDir = path.join(TEMPLATE_CACHE_DIR, id, "draft");
      fs.rmSync(cacheDir, { recursive: true, force: true }); // always re-fetch latest draft
    } else {
      const v = Number(version);
      if (!Number.isInteger(v) || v < 1) {
        throw new Error(`invalid template version: ${JSON.stringify(version)}`);
      }
      prefix = `render-templates/${id}/${v}/`;
      cacheDir = path.join(TEMPLATE_CACHE_DIR, id, String(v));
      if (fs.existsSync(path.join(cacheDir, "index.html"))) {
        return cacheDir; // immutable → reuse cache
      }
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    // Required files by exact key (the fleet role has GetObject only, no List).
    await s3.downloadToFile(bucket, prefix + "index.html", rg, path.join(cacheDir, "index.html"));
    await s3.downloadToFile(bucket, prefix + "hyperframes.json", rg, path.join(cacheDir, "hyperframes.json"));
    // meta.json is optional and may list assets (relative paths) to pull too.
    let assets = [];
    try {
      const metaText = await s3.getObjectText(bucket, prefix + "meta.json", rg);
      fs.writeFileSync(path.join(cacheDir, "meta.json"), metaText);
      const meta = JSON.parse(metaText);
      if (Array.isArray(meta.assets)) assets = meta.assets;
    } catch (e) {
      // meta.json optional — skip.
    }
    for (const a of assets) {
      if (typeof a !== "string" || a.includes("..") || a.startsWith("/")) continue;
      await s3.downloadToFile(bucket, prefix + a, rg, path.join(cacheDir, a));
    }
    if (!fs.existsSync(path.join(cacheDir, "index.html"))) {
      throw new Error(`template ${id}/${version} missing index.html after fetch`);
    }
    log.info("template.s3.fetched", { id, version, bucket, assets: assets.length });
    return cacheDir;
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
