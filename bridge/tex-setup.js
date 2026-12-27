#!/usr/bin/env node
// Build-time setup for the résumé jobs: run by the staged package.json's
// heroku-postbuild (hosting/deploy-heroku.sh puts this file beside the bridge).
// Does nothing unless BRIDGE_APP_TEX=1.
// Downloads the pinned tectonic release into vendor/, checked against the
// SHA-256 below, and fails the build loudly if anything is wrong.
//
// With BRIDGE_APP_TEX_CACHE_IN_SLUG=1 it also builds the sample into
// vendor/tex-cache, for a hub whose slug has room; by default it does not, and
// the hub fills a cache on the dyno (resume-tex.js).

"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { findEngine, warmCache } = require("./resume-tex.js");

// The static (musl) x86_64 Linux build. The SHA-256 is of the archive as
// downloaded on 2026-12-27; it matched the digest GitHub lists for the asset.
const RELEASE = {
  url: "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-unknown-linux-musl.tar.gz",
  sha256: "8533d07f9ccbd7a65824b9e0459041bca34af1eb33daba48f59215593753a3b7",
};
const DOWNLOAD = { attempts: 4, timeoutMs: 120 * 1000, maxBytes: 100 * 1024 * 1024, redirects: 5 };

function get(url, redirects = DOWNLOAD.redirects) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: DOWNLOAD.timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).href, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode)); }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > DOWNLOAD.maxBytes) return req.destroy(new Error("the download is larger than expected"));
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
  });
}

const sizeOf = (p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0) : fs.statSync(p).size);
const mb = (bytes) => (bytes / 1e6).toFixed(1) + " MB";

async function setup({ dir = __dirname, url = RELEASE.url, sha256 = RELEASE.sha256, download = get, cacheInSlug = false,
  retryMs = 5000, env = process.env, log = (line) => process.stdout.write(line + "\n") } = {}) {
  log("tex-setup: downloading " + url);
  let archive = null;
  for (let attempt = 1; !archive; attempt++) {
    try {
      archive = await download(url);
    } catch (e) {
      if (attempt >= DOWNLOAD.attempts) throw new Error("download failed after " + attempt + " attempts: " + e.message);
      log("tex-setup: download attempt " + attempt + " failed (" + e.message + "), retrying");
      await new Promise((r) => setTimeout(r, retryMs * attempt));
    }
  }
  const got = crypto.createHash("sha256").update(archive).digest("hex");
  if (got !== sha256) throw new Error("sha256 mismatch: expected " + sha256 + ", got " + got);
  log("tex-setup: sha256 verified (" + mb(archive.length) + " download)");

  const vendor = path.join(dir, "vendor");
  fs.rmSync(vendor, { recursive: true, force: true });
  fs.mkdirSync(vendor, { recursive: true });
  const file = path.join(vendor, "tectonic.tar.gz");
  fs.writeFileSync(file, archive);
  execFileSync("tar", ["-xzf", file, "-C", vendor, "tectonic"]);
  fs.rmSync(file);
  fs.chmodSync(path.join(vendor, "tectonic"), 0o755);
  const engine = findEngine({ dir, env });
  if (!engine) throw new Error("the unpacked tectonic does not run here, or the fonts folder is missing");
  log("tex-setup: " + engine.version + " runs; engine " + mb(sizeOf(engine.bin)) + ", fonts " + mb(sizeOf(engine.fonts)));

  if (cacheInSlug) {
    engine.cacheDir = path.join(vendor, "tex-cache");
    fs.mkdirSync(engine.cacheDir);
    const started = Date.now();
    await warmCache(engine, fs.readFileSync(path.join(dir, "tex-warm.tex"), "utf8"), { env, retryMs });
    fs.writeFileSync(path.join(engine.cacheDir, ".warm"), engine.version + "\n");
    log("tex-setup: package cache in the slug: " + mb(sizeOf(engine.cacheDir)) + ", built in " +
      ((Date.now() - started) / 1000).toFixed(1) + " s");
  } else {
    log("tex-setup: no package cache in the slug (BRIDGE_APP_TEX_CACHE_IN_SLUG is not 1); the hub fills one on the dyno when it starts");
  }
  log("tex-setup: done, vendor/ holds " + mb(sizeOf(vendor)));
}

module.exports = { setup, RELEASE };

if (require.main === module) {
  // PDF builds are off unless asked for (app-jobs.js): no download, no weight
  // in the slug.
  if (process.env.BRIDGE_APP_TEX !== "1") {
    process.stdout.write("tex-setup: skipped: BRIDGE_APP_TEX is not 1, so this hub builds no PDFs\n");
    process.exit(0);
  }
  const wrong = process.platform !== "linux" || process.arch !== "x64";
  (wrong ? Promise.reject(new Error("the pinned tectonic build is for x86_64 Linux, not " + process.arch + " " + process.platform))
    : setup({ cacheInSlug: process.env.BRIDGE_APP_TEX_CACHE_IN_SLUG === "1" }))
    .catch((e) => {
      process.stderr.write("tex-setup: FAILED: " + e.message + (e.log ? "\n" + e.log : "") + "\n");
      process.exit(1);
    });
}
