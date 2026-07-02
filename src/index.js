"use strict";

// Render executor — the orchestrator (poll loop).
//
//   pull a job from SQS
//     → hand (template + variables) to the RENDERER (an interface; HyperFrames
//       today, swappable) → get back a local .mp4
//     → upload the .mp4 to S3
//     → post a completion to the results queue
//     → mark the job done (delete the SQS message)
//
// The orchestrator owns the job lifecycle (SQS, S3, retries, the visibility
// lease). It knows NOTHING about how rendering happens — that's behind
// createRenderer(). Golden rule: delete the SQS message ONLY on success; any
// failure just doesn't delete, so SQS redelivers and eventually dead-letters.

const fs = require("fs");
const os = require("os");
const path = require("path");

const cfg = require("./config");
const log = require("./logger");
const sqs = require("./sqs");
const s3 = require("./s3");
const { createRenderer } = require("./renderer");

const renderer = createRenderer(cfg.rendererImpl); // the ONLY coupling: an interface

let shuttingDown = false;
let lastWorkAt = Date.now();

async function main() {
  log.info("executor.start", { renderer: cfg.rendererImpl, region: cfg.region });

  // Spot interruption / ECS-style stop → finish the current render, then exit.
  process.on("SIGTERM", () => {
    log.warn("executor.sigterm");
    shuttingDown = true;
  });

  while (!shuttingDown) {
    let msg;
    try {
      msg = await sqs.receiveOne();
    } catch (err) {
      log.error("sqs.receive.error", { error: String(err) });
      await sleep(2000);
      continue;
    }

    if (!msg) {
      if (idleTooLong()) {
        log.info("executor.idle.exit", { idleMaxMinutes: cfg.idleMaxMinutes });
        break; // a process manager / ASG lifecycle hook can terminate the box
      }
      continue; // long-poll already waited; loop again
    }

    lastWorkAt = Date.now();
    await handle(msg);
  }

  log.info("executor.stop");
}

async function handle(msg) {
  const receipt = msg.ReceiptHandle;
  let job;
  try {
    job = parseJob(msg.Body);
  } catch (err) {
    // Unparseable message → it can never succeed → let it redeliver to the DLQ
    // (don't delete). maxReceiveCount will dead-letter it.
    log.error("job.parse.error", { error: String(err) });
    return;
  }

  // Use a filesystem-safe id for the scratch dir — never the raw renderId (it
  // comes from the message; a `/` or `..` would escape tmpdir).
  const safeId = job.renderId.replace(/[^A-Za-z0-9._-]/g, "_");
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `render-${safeId}-`));
  const heartbeat = startHeartbeat(receipt, job.renderId);

  try {
    log.info("render.start", { renderId: job.renderId, template: job.template });

    // 1. Render (engine behind the interface) → local mp4.
    const { videoPath } = await renderer.render(job, workdir);

    // 2. Upload to S3 (location + region from the message, or the fallback).
    const { bucket, key, region } = outputTarget(job);
    const uploaded = await s3.uploadVideo(videoPath, bucket, key, region);
    log.info("render.uploaded", { renderId: job.renderId, key: uploaded.key });

    // 3. Signal completion on the results queue.
    await sqs
      .sendResult({
        renderId: job.renderId,
        status: "completed",
        bucket: uploaded.bucket,
        key: uploaded.key,
        region: uploaded.region,
        url: uploaded.url,
      })
      .catch((err) => log.warn("results.send.error", { renderId: job.renderId, error: String(err) }));

    // 4. Mark the job DONE (delete from the render queue) — only now.
    await sqs.markDone(receipt);
    log.info("render.done", { renderId: job.renderId });
  } catch (err) {
    // Failure → do NOT delete. SQS redelivers after the lease; release it now so
    // the retry is prompt. 3× → DLQ.
    log.error("render.failed", { renderId: job.renderId, error: String(err) });
    await sqs.release(receipt).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    rmrf(workdir);
  }
}

// --- helpers ---

function parseJob(body) {
  const j = JSON.parse(body);
  if (typeof j.renderId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(j.renderId)) {
    throw new Error("missing or invalid renderId");
  }
  // template is either a bundled id string, or a dynamic-store ref
  // { id, version, bucket, region }. Detailed validation is in the renderer.
  const t = j.template;
  const validString = typeof t === "string" && t.length > 0;
  const validObject =
    t && typeof t === "object" && typeof t.id === "string" && t.id.length > 0;
  if (!validString && !validObject) {
    throw new Error("missing or invalid template");
  }
  return j;
}

// Decide WHERE the render is uploaded. The message is untrusted, and the fleet
// role can PutObject across grovio* buckets, so we must NOT let the message
// pick an arbitrary destination (confused-deputy). The bucket is locked to the
// configured one (or, if unset, must match the grovio* IAM scope), and the key
// is always confined under the configured prefix with no traversal.
function outputTarget(job) {
  const requested = job.output && job.output.bucket;

  let bucket;
  if (cfg.defaultOutputBucket) {
    if (requested && requested !== cfg.defaultOutputBucket) {
      throw new Error("output bucket not allowed (locked to HTML_RENDER_OUTPUT_BUCKET)");
    }
    bucket = cfg.defaultOutputBucket;
  } else if (requested) {
    if (!/^grovio[a-z0-9.-]+$/.test(requested)) {
      throw new Error("output bucket not allowed (must be a grovio* bucket)");
    }
    bucket = requested;
  } else {
    throw new Error("no output bucket: set HTML_RENDER_OUTPUT_BUCKET or include output.bucket");
  }

  const safeId = String(job.renderId).replace(/[^A-Za-z0-9._-]/g, "_");
  let key = `${cfg.outputPrefix}${safeId}.mp4`;
  if (job.output && job.output.key) {
    const k = String(job.output.key);
    // Must stay under the configured prefix; reject traversal / absolute paths.
    if (k.includes("..") || k.startsWith("/") || !k.startsWith(cfg.outputPrefix)) {
      throw new Error("output key not allowed (must be under prefix, no traversal)");
    }
    key = k;
  }

  // Upload in the bucket's region (it may differ from the fleet's). Validated.
  let region = cfg.defaultOutputRegion || cfg.region;
  if (job.output && job.output.region) {
    const rg = String(job.output.region);
    if (!/^[a-z]{2}-[a-z]+-\d$/.test(rg)) {
      throw new Error("invalid output region");
    }
    region = rg;
  }

  return { bucket, key, region };
}

// Extend the visibility lease periodically so a slow-but-healthy render isn't
// redelivered mid-flight.
function startHeartbeat(receipt, renderId) {
  return setInterval(() => {
    sqs
      .extendLease(receipt)
      .catch((err) => log.warn("lease.extend.error", { renderId, error: String(err) }));
  }, cfg.heartbeatSeconds * 1000);
}

function idleTooLong() {
  if (!cfg.idleMaxMinutes) return false;
  return Date.now() - lastWorkAt > cfg.idleMaxMinutes * 60 * 1000;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    log.warn("workdir.cleanup.error", { dir, error: String(err) });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

main().catch((err) => {
  log.error("executor.fatal", { error: String(err) });
  process.exit(1);
});
