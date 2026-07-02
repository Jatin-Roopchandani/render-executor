"use strict";

// S3 adapter — uploads a finished video file. Renderer-agnostic.

const fs = require("fs");
const path = require("path");
const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");

const cfg = require("./config");

// One client per region, cached. The output bucket may live in a different
// region than the fleet (e.g. an asset bucket stranded in another region), so
// we sign/upload in the *bucket's* region, not the fleet's.
const clients = new Map();
function clientFor(region) {
  const r = region || cfg.region;
  if (!clients.has(r)) clients.set(r, new S3Client({ region: r }));
  return clients.get(r);
}

// Upload a local file to s3://bucket/key in the bucket's region, stored
// public-read so the URL resolves like every other media asset (matches
// media/storage.py). Returns { bucket, key, region, url }.
async function uploadVideo(localPath, bucket, key, region) {
  const r = region || cfg.region;
  await clientFor(r).send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: fs.createReadStream(localPath),
      ContentType: "video/mp4",
      ACL: "public-read",
    })
  );
  return {
    bucket,
    key,
    region: r,
    url: `https://${bucket}.s3.${r}.amazonaws.com/${key}`,
  };
}

// Download s3://bucket/key (in the bucket's region) to destPath, creating
// parent dirs. Throws on error (incl. missing key). Used to pull dynamic
// template payloads (render-templates/<id>/<version>/) at render time.
async function downloadToFile(bucket, key, region, destPath) {
  const r = region || cfg.region;
  const res = await clientFor(r).send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(destPath);
    res.Body.on("error", reject);
    ws.on("error", reject);
    ws.on("finish", resolve);
    res.Body.pipe(ws);
  });
}

// Fetch a small object's text (e.g. meta.json).
async function getObjectText(bucket, key, region) {
  const r = region || cfg.region;
  const res = await clientFor(r).send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  const chunks = [];
  for await (const c of res.Body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf-8");
}

module.exports = { uploadVideo, downloadToFile, getObjectText };
