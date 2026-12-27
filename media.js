'use strict';

const fs = require('node:fs').promises;
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

async function fileExists(filepath) {
  try {
    await fs.access(filepath);
    return true;
  } catch {
    return false;
  }
}

function hashFileSha256(filepath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsSync.createReadStream(filepath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Generates deterministic content-addressed WebP derivatives (<stem>.thumb.webp
 * at 320 px width for gallery cards, <stem>.view.webp at 1600 px width for the
 * lightbox) inside photosDir if they do not already exist.
 */
async function ensurePhotoDerivatives(sourcePath, stem, photosDir) {
  const safeStem = String(stem).replace(/[^a-zA-Z0-9_-]/g, '');
  const thumbFilename = `${safeStem}.thumb.webp`;
  const viewFilename = `${safeStem}.view.webp`;
  const thumbPath = path.join(photosDir, thumbFilename);
  const viewPath = path.join(photosDir, viewFilename);

  const [hasThumb, hasView] = await Promise.all([fileExists(thumbPath), fileExists(viewPath)]);

  if (!hasThumb) {
    await sharp(sourcePath)
      .rotate()
      .resize({ width: 320, withoutEnlargement: true })
      .webp({ quality: 78, effort: 4 })
      .toFile(thumbPath);
  }

  if (!hasView) {
    await sharp(sourcePath)
      .rotate()
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 84, effort: 4 })
      .toFile(viewPath);
  }

  return {
    thumbFilename,
    viewFilename,
    thumbUri: `/uploads/photos/${thumbFilename}`,
    viewUri: `/uploads/photos/${viewFilename}`
  };
}

module.exports = {
  ensurePhotoDerivatives,
  hashFileSha256,
  fileExists
};
