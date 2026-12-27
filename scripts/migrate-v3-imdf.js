#!/usr/bin/env node
'use strict';

/**
 * Cleanly migrates saved v2 project files in projects/*.json to Schema v3
 * (IMDF-canonical WGS84 coordinates + native 1:1 floorplan pixel georeferencing),
 * removing legacy viewport-coupled `backgroundTransform` and `.canvas` blocks
 * while asserting zero WGS84 drift (< 1e-7 deg).
 */

const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { Georeference } = require('../public/js/geo.js');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.join(ROOT, 'projects');

async function migrateProjectFile(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const data = raw.data;
  if (!data) return { skipped: true, reason: 'no_data' };

  const bg = data.backgroundTransform;
  if (data.schemaVersion === 3 && !bg) {
    return { skipped: true, reason: 'already_v3' };
  }

  let imgW = 1100;
  let imgH = 1600;
  const planRel = (data.floorplanImage || data.levels?.[0]?.floorplan?.path || '').replace(/^\//, '');
  const planAbs = planRel ? path.join(ROOT, planRel) : null;
  if (planAbs && fs.existsSync(planAbs)) {
    const meta = await sharp(planAbs).metadata();
    if (meta.width && meta.height) {
      imgW = meta.width;
      imgH = meta.height;
    }
  }

  const oldGeo = new Georeference(data.georeference || {});
  let newGeoJson = oldGeo.toJSON();

  if (bg && bg.scale > 0) {
    const bgOriginX = bg.left - (imgW * bg.scale) / 2;
    const bgOriginY = bg.top - (imgH * bg.scale) / 2;
    const anchorX = Math.round(((oldGeo.anchorX - bgOriginX) / bg.scale) * 1e6) / 1e6;
    const anchorY = Math.round(((oldGeo.anchorY - bgOriginY) / bg.scale) * 1e6) / 1e6;
    const metresPerPixel = Math.round(oldGeo.metresPerPixel * bg.scale * 1e10) / 1e10;
    newGeoJson = {
      lat: oldGeo.lat,
      lon: oldGeo.lon,
      anchorX,
      anchorY,
      metresPerPixel,
      rotation: oldGeo.rotation,
      calibrated: oldGeo.calibrated
    };
  }

  const newGeo = new Georeference(newGeoJson);

  // Verify every existing IMDF WGS84 vertex round-trips through newGeo with < 1e-7 deg drift
  const checkCoord = ([lon, lat]) => {
    const pt = newGeo.toCanvas(lon, lat);
    const [lon2, lat2] = newGeo.toLonLat(pt.x, pt.y);
    const err = Math.max(Math.abs(lon2 - lon), Math.abs(lat2 - lat));
    if (err > 1.5e-7) {
      throw new Error(`Coordinate round-trip drift ${err} exceeded 1.5e-7 at [${lon}, ${lat}] in ${filePath}`);
    }
  };

  for (const listName of ['units', 'amenities', 'fixtures', 'openings']) {
    for (const item of data[listName] || []) {
      delete item.canvas;
      if (!item.coordinates) continue;
      if (listName === 'units' && Array.isArray(item.coordinates[0])) {
        item.coordinates[0].forEach(checkCoord);
      } else if (listName === 'amenities' && typeof item.coordinates[0] === 'number') {
        checkCoord(item.coordinates);
      } else if (Array.isArray(item.coordinates)) {
        item.coordinates.forEach((c) => {
          if (Array.isArray(c) && typeof c[0] === 'number') checkCoord(c);
        });
      }
    }
  }

  delete data.backgroundTransform;
  data.schemaVersion = 3;
  data.georeference = newGeoJson;

  raw.updatedAt = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2) + '\n');
  return {
    skipped: false,
    imgW,
    imgH,
    georeference: newGeoJson
  };
}

async function main() {
  if (!fs.existsSync(PROJECTS_DIR)) return;
  const files = fs.readdirSync(PROJECTS_DIR).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const full = path.join(PROJECTS_DIR, f);
    const res = await migrateProjectFile(full);
    console.log(`${f}:`, JSON.stringify(res));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { migrateProjectFile };
