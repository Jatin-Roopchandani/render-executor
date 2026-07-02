"use strict";

// Runtime config, all from env (written to /etc/html-render.env by the launch
// template, plus a couple of optional overrides). No secrets here — AWS creds
// come from the instance role automatically.

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var: ${name}`);
  return v;
}

const renderQueueUrl = required("HTML_RENDER_QUEUE_URL");

// The results + DLQ queue URLs are the render-queue URL with the queue-name
// suffix swapped (…-html-render → …-html-render-results / …-html-render-dlq),
// so we only need the one URL injected. Allow an explicit override.
function deriveSibling(suffix) {
  return renderQueueUrl.replace(/(\/[^/]*html-render)$/, `$1${suffix}`);
}

module.exports = {
  region: process.env.AWS_REGION || "ap-south-1",

  // queues
  renderQueueUrl,
  resultsQueueUrl: process.env.HTML_RENDER_RESULTS_QUEUE_URL || deriveSibling("-results"),
  dlqUrl: process.env.HTML_RENDER_DLQ_URL || deriveSibling("-dlq"),

  // sqs / lease tuning
  pollWaitSeconds: int("HTML_RENDER_POLL_WAIT_SECONDS", 20), // long-poll
  visibilitySeconds: int("HTML_RENDER_VISIBILITY_SECONDS", 420), // the lease
  heartbeatSeconds: int("HTML_RENDER_HEARTBEAT_SECONDS", 30), // extend while rendering

  // render
  renderTimeoutMs: int("HTML_RENDER_TIMEOUT_MS", 180000), // hard cap per render
  rendererImpl: process.env.RENDERER_IMPL || "hyperframes",

  // output — the dispatcher SHOULD put bucket/key/region in the message; these
  // are the fallback if it doesn't. Region falls back to the fleet's region.
  defaultOutputBucket: process.env.HTML_RENDER_OUTPUT_BUCKET || "",
  defaultOutputRegion: process.env.HTML_RENDER_OUTPUT_REGION || "",
  outputPrefix: process.env.HTML_RENDER_OUTPUT_PREFIX || "html-renders/",

  // scale-in: terminate self after this many idle (empty-receive) minutes. 0 = never.
  idleMaxMinutes: int("HTML_RENDER_IDLE_MAX_MINUTES", 0),
};

function int(name, def) {
  const v = process.env[name];
  return v ? parseInt(v, 10) : def;
}
