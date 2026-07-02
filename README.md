# render-executor

Our custom runtime for the HTML→MP4 render Spot fleet. It pulls render jobs from
SQS, runs a **pluggable renderer**, uploads the video to S3, and marks the job
done. The render engine (HyperFrames today) sits behind an interface and is
fully swappable — the orchestrator has no idea which engine it's using.

This is **our** code; it lives in the repo. HyperFrames is **not** vendored here
— it's pulled from npm on the box (pinned). See `bootstrap.sh`.

## Architecture (the key boundary)

```
            ┌──────────────────────── orchestrator (src/index.js) ───────────────────────┐
  SQS  ───▶ │ receive job → renderer.render(job, workdir) → upload S3 → result → markDone │ ───▶ S3
            └───────────────────────────────────┬────────────────────────────────────────┘
                                                │ depends only on the INTERFACE
                                   ┌────────────▼─────────────┐
                                   │  Renderer  (src/renderer) │   createRenderer() picks by RENDERER_IMPL
                                   ├───────────────────────────┤
                                   │ HyperFramesRenderer  ◀── only file that knows HyperFrames exists
                                   │ (RemotionRenderer)   ◀── add later: one file + one switch case
                                   └───────────────────────────┘
```

- **`src/index.js`** — the orchestrator. Owns the job lifecycle (SQS receive /
  delete / visibility heartbeat, S3 upload, results, retries). Knows nothing
  about rendering. **Golden rule: delete the SQS message only on success**; a
  failure just doesn't delete → SQS redelivers → 3× → DLQ.
- **`src/renderer/Renderer.js`** — the contract: `render(job, workdir) → { videoPath }`.
- **`src/renderer/index.js`** — the factory (`RENDERER_IMPL=hyperframes|…`).
- **`src/renderer/HyperFramesRenderer.js`** — the only HyperFrames-aware file
  (private-copy-per-render self-wipe fix, chrome-headless-shell, templates,
  variables, software rendering).
- **`src/sqs.js`, `src/s3.js`, `src/config.js`, `src/logger.js`** — infra glue,
  all renderer-agnostic.

### Swapping the engine
Add `src/renderer/RemotionRenderer.js` implementing `render(job, workdir)`,
register it in `src/renderer/index.js`, set `RENDERER_IMPL=remotion`. The
orchestrator, SQS, and S3 code are untouched.

## Job message (render queue) → expected shape
```json
{
  "renderId": "run42:slot3",
  "template": "urban-monkey",
  "variables": { "headline": "…", "price": "₹1,250", "image": "https://…" },
  "fps": 30,
  "output": { "bucket": "grovio-beta-assets", "key": "html-renders/run42-slot3.mp4" }
}
```
`output` is optional; without it the executor falls back to `HTML_RENDER_OUTPUT_BUCKET`
+ `HTML_RENDER_OUTPUT_PREFIX`.

## Result message (results queue)
```json
{ "renderId": "run42:slot3", "status": "completed", "bucket": "…", "key": "…", "url": "https://…" }
```

## Config (env — from `/etc/html-render.env`)
| var | required | meaning |
|---|---|---|
| `HTML_RENDER_QUEUE_URL` | yes | render work queue (results/DLQ derived by suffix) |
| `AWS_REGION` | — | default ap-south-1 |
| `RENDERER_IMPL` | — | `hyperframes` (default) |
| `HTML_RENDER_VISIBILITY_SECONDS` | — | lease (default 420) |
| `HTML_RENDER_TIMEOUT_MS` | — | per-render hard cap (default 180000) |
| `HTML_RENDER_OUTPUT_BUCKET` / `_PREFIX` | — | fallback output location |
| `PRODUCER_HEADLESS_SHELL_PATH`, `HF_PRISTINE_DIR`, `TEMPLATES_DIR` | — | set by `bootstrap.sh` (HyperFrames-specific) |

## Deploy / run on the fleet
Each Spot box **self-provisions on launch** via the CDK launch-template UserData:
1. `git clone`s this public repo at a **pinned commit SHA** (no credentials —
   public clone), then removes `.git`,
2. runs `bash bootstrap.sh` → installs the runtime (Node 22 / FFmpeg /
   chrome-headless-shell), `npm i -g hyperframes@<pinned>` (HyperFrames is NOT
   vendored — pulled from npm), makes the pristine copy, installs the executor,
   and starts the `render-executor` systemd service.

The box authenticates to AWS (SQS/S3/CloudWatch) purely via its **EC2 instance
role** — no keys or tokens live on the box or in this repo.

**Update flow:** push a new commit, then bump the pinned SHA the fleet clones
(reproducible renders). New boxes pick it up on boot / recycle.

Run `npm run check` to syntax-check all source files.
