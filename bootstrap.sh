#!/usr/bin/env bash
#
# bootstrap.sh — provisions a bare Ubuntu 24.04 box into a render worker.
# Run on each box by the SSM bootstrap association (or by hand during the
# smoke-test). Idempotent-ish: safe to re-run to update.
#
# Sources it pulls from (a single box, several places — all normal):
#   - apt repos            → Node 22, FFmpeg, chromium shared libs, fonts
#   - Chrome-for-Testing   → chrome-headless-shell (deterministic capture)
#   - npm registry         → HyperFrames (pinned)              [Model A]
#   - this bundle (from S3)→ the executor (already extracted alongside this file)
#
# NOTE: the exact chromium shared-lib package set is confirmed during the
# step-3 smoke-test on a real box (Ubuntu 24.04's t64 transition renamed a few).
set -euxo pipefail

HYPERFRAMES_VERSION="${HYPERFRAMES_VERSION:-0.7.17}"
HF_PRISTINE_DIR="/opt/hf-pristine"
EXECUTOR_DIR="/opt/render-executor"
PUPPETEER_CACHE="/opt/puppeteer"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"   # this extracted bundle

# ----------------------------------------------------------------------
# 1. Base runtime — Node 22 (NodeSource; Ubuntu's default is too old for
#    HyperFrames), FFmpeg, the chromium shared libs, fonts, unzip.
# ----------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl unzip ffmpeg \
  fontconfig fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-noto-cjk \
  libnss3 libnspr4 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libcairo2 libpango-1.0-0 libxshmfence1 libdrm2 \
  libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libasound2t64 libatspi2.0-0t64

if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# ----------------------------------------------------------------------
# 2. chrome-headless-shell (deterministic BeginFrame capture). HyperFrames'
#    own downloader is broken, so we use @puppeteer/browsers directly.
# ----------------------------------------------------------------------
mkdir -p "$PUPPETEER_CACHE"
npx --yes @puppeteer/browsers install chrome-headless-shell@stable --path "$PUPPETEER_CACHE"
SHELL_PATH="$(find "$PUPPETEER_CACHE/chrome-headless-shell" -name chrome-headless-shell -type f | head -1)"
[ -n "$SHELL_PATH" ] || { echo "chrome-headless-shell not found after install"; exit 1; }

# ----------------------------------------------------------------------
# 3. HyperFrames (pinned), and a pristine copy. A successful render deletes
#    HyperFrames' own dist/cli.js, so each render runs from a throwaway copy of
#    this pristine master (see HyperFramesRenderer).
# ----------------------------------------------------------------------
npm install -g "hyperframes@${HYPERFRAMES_VERSION}"
HF_GLOBAL="$(dirname "$(dirname "$(readlink -f "$(command -v hyperframes)")")")"
rm -rf "$HF_PRISTINE_DIR"
cp -a "$HF_GLOBAL" "$HF_PRISTINE_DIR"

# ----------------------------------------------------------------------
# 4. Install the executor (this bundle) + its deps, and the templates.
# ----------------------------------------------------------------------
mkdir -p "$EXECUTOR_DIR"
cp -a "$SRC_DIR/." "$EXECUTOR_DIR/"
( cd "$EXECUTOR_DIR" && npm install --omit=dev )

# Templates → /opt/render-templates (TEMPLATES_DIR). Bundled with the executor
# for now (the `smoke` template ships for the smoke-test); brand templates can
# be sourced separately (S3/git) later without touching the executor.
mkdir -p /opt/render-templates
cp -a "$SRC_DIR/templates/." /opt/render-templates/ 2>/dev/null || true

# ----------------------------------------------------------------------
# 5. Render-engine env appended to /etc/html-render.env (queue URLs are already
#    written there by the launch template UserData).
# ----------------------------------------------------------------------
{
  echo "PRODUCER_HEADLESS_SHELL_PATH=${SHELL_PATH}"
  echo "PUPPETEER_EXECUTABLE_PATH=${SHELL_PATH}"
  echo "PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true"
  echo "PRODUCER_BROWSER_GPU_MODE=software"
  echo "HF_PRISTINE_DIR=${HF_PRISTINE_DIR}"
  echo "TEMPLATES_DIR=${TEMPLATES_DIR:-/opt/render-templates}"
} >> /etc/html-render.env
# de-dup (last value wins on re-run)
awk -F= '!seen[$1]++' /etc/html-render.env > /etc/html-render.env.tmp && mv /etc/html-render.env.tmp /etc/html-render.env

# ----------------------------------------------------------------------
# 5b. CloudWatch agent — ship the executor log off the (ephemeral) Spot box,
#     so a failed render on a since-terminated box is still debuggable.
# ----------------------------------------------------------------------
LOG_GROUP="$(grep -E '^HTML_RENDER_LOG_GROUP=' /etc/html-render.env | cut -d= -f2-)"
LOG_GROUP="${LOG_GROUP:-/grovio/render-executor}"
touch /var/log/render-executor.log
if [ ! -x /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl ]; then
  curl -fsSL -o /tmp/cwagent.deb \
    https://amazoncloudwatch-agent.s3.amazonaws.com/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb
  dpkg -i -E /tmp/cwagent.deb || apt-get install -f -y
fi
mkdir -p /opt/aws/amazon-cloudwatch-agent/etc
cat >/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json <<CWEOF
{
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/log/render-executor.log",
            "log_group_name": "${LOG_GROUP}",
            "log_stream_name": "{instance_id}"
          }
        ]
      }
    }
  }
}
CWEOF
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json

# ----------------------------------------------------------------------
# 6. systemd service.
# ----------------------------------------------------------------------
cp "$SRC_DIR/render-executor.service" /etc/systemd/system/render-executor.service
systemctl daemon-reload
systemctl enable render-executor
systemctl restart render-executor
echo "bootstrap complete"
