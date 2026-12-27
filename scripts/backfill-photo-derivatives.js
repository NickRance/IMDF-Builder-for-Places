#!/usr/bin/env node
'use strict';

/**
 * Generates 320px .thumb.webp and 1600px .view.webp derivatives for all
 * photos referenced across projects/*.photos*.geojson sidecars and populates
 * thumb_uri, view_uri, reference_thumb_uri, and reference_view_uri.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensurePhotoDerivatives } = require('../media.js');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.join(ROOT, 'projects');
const PHOTOS_DIR = path.join(ROOT, 'uploads', 'photos');

async function resolveDerivativeForUri(uri) {
  if (!uri || !uri.startsWith('/uploads/photos/')) return null;
  const filename = path.basename(uri);
  if (filename.endsWith('.thumb.webp') || filename.endsWith('.view.webp')) return null;
  const absPath = path.join(PHOTOS_DIR, filename);
  if (!fs.existsSync(absPath)) return null;
  const stem = filename.replace(/\.[^.]+$/, '');
  return ensurePhotoDerivatives(absPath, stem, PHOTOS_DIR);
}

async function main() {
  if (!fs.existsSync(PROJECTS_DIR) || !fs.existsSync(PHOTOS_DIR)) return;
  const sidecarFiles = fs
    .readdirSync(PROJECTS_DIR)
    .filter((f) => f.includes('.photos') && f.endsWith('.geojson'))
    .sort();

  let generatedAssets = 0;
  for (const file of sidecarFiles) {
    const fullPath = path.join(PROJECTS_DIR, file);
    const fc = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (!Array.isArray(fc.features)) continue;

    for (const feat of fc.features) {
      const props = feat.properties || {};
      const mainDeriv = await resolveDerivativeForUri(props.uri);
      if (mainDeriv) {
        props.thumb_uri = mainDeriv.thumbUri;
        props.view_uri = mainDeriv.viewUri;
        generatedAssets++;
      }
      if (props.reference_uri) {
        const refDeriv = await resolveDerivativeForUri(props.reference_uri);
        if (refDeriv) {
          props.reference_thumb_uri = refDeriv.thumbUri;
          props.reference_view_uri = refDeriv.viewUri;
        }
      }
    }

    fs.writeFileSync(fullPath, JSON.stringify(fc, null, 2) + '\n');
    console.log(`Updated derivatives in ${file} (${fc.features.length} features)`);
  }
  console.log(`Processed ${generatedAssets} feature image derivative mappings.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
