"use strict";

// S3 adapter — uploads a finished video file. Renderer-agnostic.

const fs = require("fs");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");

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

module.exports = { uploadVideo };
