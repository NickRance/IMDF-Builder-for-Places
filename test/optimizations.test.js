'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

process.env.IMDF_BENCH = '1';

const { fabric, makeCanvas } = require('./helpers/fabric-stub.js');
const { computeNearestEdgeField } = require('../public/js/snap-worker.js');
const { app: expressApp } = require('../server.js');

function loadFullSandbox() {
  const els = new Map();
  const makeEl = (tag = 'div') => ({
    tagName: tag.toUpperCase(),
    value: '',
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    _innerHTML: '',
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = v; },
    style: { setProperty() {} },
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    getAttribute: () => null,
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    querySelectorAll: () => [],
    addEventListener() {},
    showModal() { this.open = true; }
  });

  for (const id of [
    'propertiesPanel', 'undoBtn', 'redoBtn', 'photoLightbox', 'photoDlgTitle',
    'photoDlgStage', 'photoDlgImg', 'photoDlgRefImg', 'photoDlgWipeDivider',
    'photoDlgWipeRange', 'photoDlgWipeBtn', 'photoDlgCompareBtn',
    'photoDlgCaption', 'photoDlgMeta', 'photoDlgConcepts'
  ]) {
    els.set(id, makeEl());
  }

  const sandbox = {
    fabric: {
      ...fabric,
      Path: class Path extends fabric.Polygon {
        constructor(d, opts) { super([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }], opts); this.d = d; }
      },
      Text: class Text {
        constructor(text, opts) { Object.assign(this, opts); this.text = text; }
        set(v) { Object.assign(this, v); }
      },
      Group: class Group {
        constructor(children, opts) { Object.assign(this, { visible: true, evented: true, selectable: true }, opts); this.children = children; }
        getCenterPoint() { return { x: this.left, y: this.top }; }
        set(v) { Object.assign(this, v); }
      }
    },
    console,
    Int16Array,
    Int32Array,
    Uint8ClampedArray,
    Float32Array,
    Math,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: () => makeEl(),
      documentElement: { setAttribute() {}, getAttribute: () => 'light' }
    },
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async () => ({ ok: false, text: async () => '{}' })
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of ['../public/js/geo.js', '../public/js/snap-worker.js', '../public/js/photos.js', '../public/js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, rel), 'utf8'), sandbox);
    if (rel.endsWith('geo.js')) {
      sandbox.window.geoUtils = sandbox.geoUtils;
      sandbox.window.Georeference = sandbox.Georeference;
    }
  }

  return {
    IMDFBuilder: vm.runInContext('IMDFBuilder', sandbox),
    PhotoViewpointManager: vm.runInContext('PhotoViewpointManager', sandbox),
    Georeference: sandbox.Georeference,
    els
  };
}

test('computeNearestEdgeField locates exact nearest dark wall pixel in O(1) lookup', () => {
  const W = 80;
  const H = 80;
  const rgba = new Uint8ClampedArray(W * H * 4);
  rgba.fill(255);
  // Single dark wall pixel at (30, 50)
  const wallIdx = (50 * W + 30) * 4;
  rgba[wallIdx] = 10;
  rgba[wallIdx + 1] = 10;
  rgba[wallIdx + 2] = 10;
  rgba[wallIdx + 3] = 255;

  const field = computeNearestEdgeField(rgba, W, H, 15, 0.45);
  const queryIdx = 44 * W + 38; // dist = sqrt(8^2 + (-6)^2) = 10 <= 15
  assert.equal(field.nearestX[queryIdx], 30);
  assert.equal(field.nearestY[queryIdx], 50);

  const farIdx = 10 * W + 10; // dist > 15 -> -1
  assert.equal(field.nearestX[farIdx], -1);
  assert.equal(field.nearestY[farIdx], -1);
});

test('topological snapping, Shift-45 lock, calibrated room metrics, and self-intersection linter work accurately', () => {
  const { IMDFBuilder, Georeference } = loadFullSandbox();
  const builder = Object.create(IMDFBuilder.prototype);
  builder.canvas = makeCanvas();
  builder.snapEnabled = true;
  builder.snapRadius = 12;
  builder.snapField = null;
  builder.levels = [{ id: 'lvl-1', name: 'Ground', ordinal: 0 }];
  builder.currentLevel = builder.levels[0];
  builder.units = [];
  builder.amenities = [];
  builder.fixtures = [];
  builder.openings = [];
  builder.photos = [];
  builder.geo = new Georeference({
    lat: 18.4655, lon: -66.1057,
    anchorX: 0, anchorY: 0,
    metresPerPixel: 0.01, // 100 px = 1 m
    calibrated: true
  });

  // 4 m x 3 m rectangular room (400 px x 300 px -> 12.00 m^2, 14.00 m perimeter)
  const poly = new fabric.Polygon([
    { x: 100, y: 100 },
    { x: 500, y: 100 },
    { x: 500, y: 400 },
    { x: 100, y: 400 }
  ]);
  const u1 = { id: 'u-1', type: 'unit', name: 'Bedroom', category: 'bedroom', levelId: 'lvl-1', fabricObject: poly };
  poly.imdfData = u1;
  builder.units.push(u1);
  builder.canvas.add(poly);

  const metrics = builder.computeUnitMetrics(poly);
  assert.ok(Math.abs(metrics.areaSqM - 12.0) < 1e-4, `area ${metrics.areaSqM} == 12 m^2`);
  assert.ok(Math.abs(metrics.perimeterM - 14.0) < 1e-4, `perimeter ${metrics.perimeterM} == 14 m`);

  // Vertex snap: (505, 103) is within 10 px of corner (500, 100)
  const vertSnap = builder.resolveDrawPoint({ x: 505, y: 103 });
  assert.equal(vertSnap.x, 500);
  assert.equal(vertSnap.y, 100);

  // Edge snap: (300, 105) projects directly onto top wall (300, 100)
  const edgeSnap = builder.resolveDrawPoint({ x: 300, y: 105 });
  assert.ok(Math.abs(edgeSnap.x - 300) < 1e-6 && Math.abs(edgeSnap.y - 100) < 1e-6);

  // Shift-key 45-degree angle lock from (0, 0) for (100, 15) -> snaps onto 0-deg horizontal ray
  builder.snapEnabled = false;
  const locked = builder.resolveDrawPoint({ x: 100, y: 15 }, { x: 0, y: 0 }, true);
  assert.ok(Math.abs(locked.y) < 1e-6 && locked.x > 100);

  // Bowtie polygon triggers self-intersection warning
  const bowtie = new fabric.Polygon([
    { x: 0, y: 0 },
    { x: 100, y: 100 },
    { x: 100, y: 0 },
    { x: 0, y: 100 }
  ]);
  const uBad = { id: 'u-bad', type: 'unit', name: 'Bowtie', category: 'room', levelId: 'lvl-1', fabricObject: bowtie };
  bowtie.imdfData = uBad;
  builder.units.push(uBad);
  assert.ok(builder.exportWarnings().some((w) => w.includes('self-intersecting')));
});

test('Undo/Redo history restores added and deleted features and zero-alloc hover mutates pins in-place', async () => {
  const { IMDFBuilder, PhotoViewpointManager, Georeference } = loadFullSandbox();
  const builder = Object.create(IMDFBuilder.prototype);
  builder.canvas = makeCanvas();
  builder.levels = [{ id: 'lvl-1', name: 'Ground', ordinal: 0 }];
  builder.currentLevel = builder.levels[0];
  builder.units = [];
  builder.amenities = [];
  builder.fixtures = [];
  builder.openings = [];
  builder.photos = [];
  builder.venueId = 'v-1';
  builder.venueCategory = 'residential';
  builder.buildingId = 'b-1';
  builder.buildingCategory = 'unspecified';
  builder.addressId = null;
  builder.historyStack = [];
  builder.redoStack = [];
  builder._restoringHistory = false;
  builder.geo = new Georeference({ lat: 18.46, lon: -66.1, anchorX: 100, anchorY: 100, metresPerPixel: 0.01, calibrated: true });
  builder.photoManager = new PhotoViewpointManager(builder);
  builder.showToast = () => {};
  builder.updateCounts = () => {};
  builder.renderLevelsList = () => {};
  builder.applyGeoToInputs = () => {};
  builder.syncGeoFromInputs = () => {};
  builder.generateUUID = (() => { let n = 0; return () => `item-${++n}`; })();

  builder.resetHistory();
  assert.equal(builder.units.length, 0);

  builder.placeRectUnit({ x: 120, y: 140 });
  assert.equal(builder.units.length, 1);

  await builder.undo();
  assert.equal(builder.units.length, 0);

  await builder.redo();
  assert.equal(builder.units.length, 1);

  // Zero-allocation pin hover check + split-screen wipe toggle
  const pin = builder.photoManager.addPhotoPin({
    x: 150, y: 160, levelId: 'lvl-1',
    uri: '/uploads/photos/concept.jpg',
    view_uri: '/uploads/photos/concept.view.webp',
    reference_uri: '/uploads/photos/asbuilt.jpg',
    reference_view_uri: '/uploads/photos/asbuilt.view.webp',
    heading_deg: 90,
    fov_deg: 75
  });

  let addCalls = 0;
  const origAdd = builder.canvas.add;
  builder.canvas.add = (o) => { addCalls++; return origAdd(o); };
  builder.photoManager.setHover(pin.id, true);
  builder.photoManager.setHover(pin.id, false);
  assert.equal(addCalls, 0, 'hover mutates pin style in-place without recreating fabric.Group');

  builder.photoManager.currentFiltered = [pin];
  builder.photoManager.openLightboxByIndex(0);
  assert.equal(builder.photoManager.toggleWipeComparison(), true);
  assert.equal(builder.photoManager.wipeMode, true);
});

test('POST /api/generate-imdf -> POST /api/import-imdf round-trips two-story-apartment and GET /design-system parses DESIGN.md', async () => {
  const prevCwd = process.cwd();
  process.chdir(path.resolve(__dirname, '..'));

  const server = await new Promise((resolve) => {
    const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const projectJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../projects/two-story-apartment.json'), 'utf8')
    );

    // 1. Export two-story-apartment to a 16-file IMDF .zip buffer
    const zipBuffer = await new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ projectData: projectJson.data }));
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/generate-imdf',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        }
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    });
    assert.ok(zipBuffer.length > 2000, 'exported non-empty IMDF zip');

    // 2. Upload that .zip buffer to POST /api/import-imdf using multipart/form-data
    const boundary = '----IMDFTestBoundary987654';
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="archive"; filename="two-story.zip"\r\nContent-Type: application/zip\r\n\r\n`
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
    const multipartBody = Buffer.concat([preamble, zipBuffer, epilogue]);

    const importRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/import-imdf',
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': multipartBody.length
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        }
      );
      req.on('error', reject);
      req.write(multipartBody);
      req.end();
    });

    assert.equal(importRes.status, 200);
    assert.equal(importRes.json.success, true);
    const imported = importRes.json.projectData;
    assert.equal(imported.venue.id, '2a000000-0000-4000-8000-000000000001');
    assert.equal(imported.venue.category, 'residential');
    assert.equal(imported.levels.length, 2);
    assert.equal(imported.units.length, projectJson.data.units.length);

    // 3. Query DESIGN.md finish schedule & room mapping for Concept 4
    const dsRes = await new Promise((resolve, reject) => {
      http.get(
        `http://127.0.0.1:${port}/api/projects/two-story-apartment/design-system?collection=concept-4-jamaican-beach-hotel`,
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        }
      ).on('error', reject);
    });

    assert.equal(dsRes.status, 200);
    assert.equal(dsRes.json.available, true);
    assert.ok(dsRes.json.name.includes('Jamaican Beach Hotel'));
    assert.ok(dsRes.json.swatches.length >= 20, 'parsed 60-30-10 LRV swatches');
    const kitchenSpec = dsRes.json.roomsByUnitId['2a100004-0000-4000-8000-000000000004'];
    assert.ok(kitchenSpec, 'mapped DESIGN.md kitchen finishes to IMDF Kitchen unit_id');
    assert.ok(kitchenSpec.shellFinishes.some((f) => f.surface === 'backsplash'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    process.chdir(prevCwd);
  }
});
