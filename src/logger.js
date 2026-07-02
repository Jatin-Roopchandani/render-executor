"use strict";

// Tiny structured logger — one JSON line per event so CloudWatch/journald can
// parse it. No deps. Levels: info, warn, error.

function emit(level, msg, fields) {
  const line = { level, msg, ...fields };
  const out = level === "error" || level === "warn" ? process.stderr : process.stdout;
  out.write(JSON.stringify(line) + "\n");
}

module.exports = {
  info: (msg, fields = {}) => emit("info", msg, fields),
  warn: (msg, fields = {}) => emit("warn", msg, fields),
  error: (msg, fields = {}) => emit("error", msg, fields),
};
