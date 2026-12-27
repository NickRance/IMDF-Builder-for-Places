const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { fabric, makeCanvas } = require('./helpers/fabric-stub.js');
const { generateIMDFFiles } = require('../imdf.js');
const { validateCollectionSlug, getProjectPhotosFilePath } = require('../server.js');

function loadBuilderWithPhotos() {
  const sandbox = {
    fabric,
    console,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add() {}, toggle() {} }, appendChild() {}, addEventListener() {} }),
      documentElement: { setAttribute() {}, getAttribute: () => 'light' }
    },
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async () => ({ ok: false, text: async () => '{}' })
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of ['../public/js/geo.js', '../public/js/photos.js', '../public/js/app.js']) {
    const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    vm.runInContext(src, sandbox);
    if (rel.endsWith('geo.js')) {
      sandbox.window.geoUtils = sandbox.geoUtils;
      sandbox.window.Georeference = sandbox.Georeference;
    }
  }

  return {
    IMDFBuilder: vm.runInContext('IMDFBuilder', sandbox),
    PhotoViewpointManager: vm.runInContext('PhotoViewpointManager', sandbox),
    Georeference: sandbox.Georeference
  };
}

const { IMDFBuilder, PhotoViewpointManager, Georeference } = loadBuilderWithPhotos();

function makeApp() {
  const app = Object.create(IMDFBuilder.prototype);
  app.canvas = makeCanvas();
  app.levels = [
    { id: 'lvl-1', name: 'Ground Floor', ordinal: 0, short_name: '1' },
    { id: 'lvl-2', name: 'Top Floor', ordinal: 1, short_name: '2' }
  ];
  app.currentLevel = app.levels[0];
  app.units = [];
  app.amenities = [];
  app.fixtures = [];
  app.openings = [];
  app.photos = [];
  app.venueId = 'venue-1';
  app.buildingId = 'building-1';
  app.selectedObject = null;
  app.projectId = 'demo';
  app.geo = new Georeference({
    lat: 18.4655, lon: -66.1057,
    anchorX: 300, anchorY: 200,
    metresPerPixel: 0.02, calibrated: true
  });
  app.photoManager = new PhotoViewpointManager(app);
  app.showToast = () => {};
  app.updateCounts = () => {};
  app.renderLevelsList = () => {};
  app.clearSelection = () => {};
  app.removeVertexHandles = () => {};
  app.generateUUID = (() => { let n = 0; return () => `p-${++n}`; })();

  // One unit on Level 1, one unit on Level 2
  const r1 = new fabric.Rect({ left: 300, top: 200, width: 200, height: 200 });
  const u1 = { id: 'unit-1', type: 'unit', name: 'Living Room', category: 'room', levelId: 'lvl-1', fabricObject: r1 };
  r1.imdfData = u1;
  app.units.push(u1);
  app.canvas.add(r1);

  const r2 = new fabric.Rect({ left: 300, top: 200, width: 200, height: 200 });
  const u2 = { id: 'unit-2', type: 'unit', name: 'Twin Bedroom', category: 'room', levelId: 'lvl-2', fabricObject: r2 };
  r2.imdfData = u2;
  app.units.push(u2);
  app.canvas.add(r2);

  return app;
}

test('photo pins auto-link to containing IMDF unit and export clean GeoJSON sidecar without polluting core IMDF', () => {
  const app = makeApp();
  const pin = app.photoManager.addPhotoPin({
    x: 380, y: 260,
    levelId: 'lvl-1',
    uri: '/uploads/photos/sample.jpeg',
    heading_deg: 135,
    fov_deg: 75,
    caption: 'Living room view'
  });

  assert.equal(pin.unitId, 'unit-1', 'auto-detected enclosing unit_id');
  const sidecar = app.photoManager.toSidecarGeoJSON();
  assert.equal(sidecar.type, 'FeatureCollection');
  assert.equal(sidecar.features.length, 1);
  const f = sidecar.features[0];
  assert.equal(f.feature_type, 'media_viewpoint');
  assert.equal(f.properties.level_id, 'lvl-1');
  assert.equal(f.properties.unit_id, 'unit-1');
  assert.equal(f.properties.heading_deg, 135);
  assert.equal(f.properties.fov_deg, 75);
  assert.equal(f.properties.uri, '/uploads/photos/sample.jpeg');

  // Core IMDF archive remains strictly 16 files with no media_viewpoint leakage
  const imdf = generateIMDFFiles({
    venue: { id: 'venue-1', name: 'Test', coordinates: [-66.1057, 18.4655] },
    building: { id: 'building-1', name: 'Test' },
    levels: app.levels,
    units: app.units.map(u => ({ ...u, coordinates: app.getObjectCoordinates(u.fabricObject) })),
    amenities: [], fixtures: [], openings: [], anchors: []
  });
  assert.equal(Object.keys(imdf).length, 16);
  assert.equal(imdf['photos.geojson'], undefined);
});

test('sidecar GeoJSON round-trips across viewports and preserves WGS84 coordinates on resize', () => {
  const app = makeApp();
  app.canvas.width = 800;
  app.canvas.height = 600;
  const bg = {
    width: 1000, height: 1000, left: 400, top: 300, scaleX: 0.54, scaleY: 0.54,
    scale(s) { this.scaleX = s; this.scaleY = s; },
    set(v) { Object.assign(this, v); }
  };
  app.canvas.backgroundImage = bg;

  app.photoManager.addPhotoPin({
    x: 420, y: 280, levelId: 'lvl-1', unitId: 'unit-1',
    uri: '/uploads/photos/a.jpeg', heading_deg: 210, fov_deg: 70, caption: 'A'
  });
  const before = app.photoManager.toSidecarGeoJSON();

  // Double viewport size and refit camera viewport without mutating IMDF world coordinates
  app.canvas.width = 1600;
  app.canvas.height = 1200;
  app.fitFloorplanViewport();

  const afterResize = app.photoManager.toSidecarGeoJSON();
  assert.ok(Math.abs(afterResize.features[0].geometry.coordinates[0] - before.features[0].geometry.coordinates[0]) < 1e-6);
  assert.ok(Math.abs(afterResize.features[0].geometry.coordinates[1] - before.features[0].geometry.coordinates[1]) < 1e-6);

  // Import into a fresh app at the resized georeference
  const fresh = makeApp();
  fresh.geo = new Georeference(app.geo.toJSON());
  fresh.photoManager.importSidecarGeoJSON(before);
  assert.equal(fresh.photos.length, 1);
  assert.equal(fresh.photos[0].heading_deg, 210);
  assert.equal(fresh.photos[0].unitId, 'unit-1');
  const reExported = fresh.photoManager.toSidecarGeoJSON();
  assert.ok(Math.abs(reExported.features[0].geometry.coordinates[0] - before.features[0].geometry.coordinates[0]) < 1e-6);
  assert.ok(Math.abs(reExported.features[0].geometry.coordinates[1] - before.features[0].geometry.coordinates[1]) < 1e-6);
});

test('level visibility and removeLevel properly filter and clean up photo pins', () => {
  const app = makeApp();
  const p1 = app.photoManager.addPhotoPin({ x: 350, y: 250, levelId: 'lvl-1', unitId: 'unit-1', uri: '/uploads/photos/1.jpeg' });
  const p2 = app.photoManager.addPhotoPin({ x: 350, y: 250, levelId: 'lvl-2', unitId: 'unit-2', uri: '/uploads/photos/2.jpeg' });

  app.currentLevel = app.levels[0];
  app.applyLevelVisibility();
  assert.equal(p1.fabricObject.visible, true);
  assert.equal(p2.fabricObject.visible, false);

  // Hiding photo pins hides even active-level pins without hiding units
  app.photoManager.visible = false;
  app.applyLevelVisibility();
  assert.equal(p1.fabricObject.visible, false);
  assert.equal(app.units[0].fabricObject.visible, true);

  // Removing Level 2 removes Level 2's photo pin
  app.removeLevel('lvl-2');
  assert.equal(app.photos.length, 1);
  assert.equal(app.photos[0].id, p1.id);
});

test('named photo collections validate slugs, switch cleanly, and toggle As-Built reference comparison in lightbox', async () => {
  assert.equal(validateCollectionSlug(undefined), 'default');
  assert.equal(validateCollectionSlug('default'), 'default');
  assert.equal(validateCollectionSlug('concept-tropical-modern'), 'concept-tropical-modern');
  assert.throws(() => validateCollectionSlug('../evil'), /Invalid collection ID/);
  assert.throws(() => validateCollectionSlug('UPPERCASE'), /Invalid collection ID/);

  assert.equal(
    getProjectPhotosFilePath('two-story-apartment', 'default'),
    path.join('projects', 'two-story-apartment.photos.geojson')
  );
  assert.equal(
    getProjectPhotosFilePath('two-story-apartment', 'concept-tropical-modern'),
    path.join('projects', 'two-story-apartment.photos.concept-tropical-modern.geojson')
  );

  // Build DOM stubs for collection select + lightbox elements inside a fresh VM harness
  const els = new Map();
  const makeEl = (tag = 'div') => ({
    tagName: tag.toUpperCase(),
    value: '',
    textContent: '',
    _innerHTML: '',
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = v; if (v === '') this.children = []; },
    src: '',
    alt: '',
    hidden: false,
    open: false,
    attrs: {},
    children: [],
    style: {},
    classList: { add() {}, toggle() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    addEventListener() {},
    showModal() { this.open = true; }
  });

  for (const id of [
    'photoCollectionSelect', 'photoUnitFilters', 'photosGalleryList',
    'photoLightbox', 'photoDlgTitle', 'photoDlgImg', 'photoDlgCaption',
    'photoDlgMeta', 'photoDlgCompareBtn'
  ]) {
    els.set(id, makeEl(id === 'photoCollectionSelect' ? 'select' : 'div'));
  }

  const sidecarsByQuery = {
    '/api/projects/two-story-apartment/photo-collections': {
      projectId: 'two-story-apartment',
      collections: [
        { id: 'default', label: 'As-Built (Default)', count: 1 },
        { id: 'concept-tropical-modern', label: 'Concept 1 — Warm Tropical Modern', count: 1 }
      ]
    },
    '/api/projects/two-story-apartment/photos': {
      type: 'FeatureCollection',
      imdf_sidecar_version: '1.0.0',
      collection_id: 'default',
      features: [{
        type: 'Feature',
        id: 'asbuilt-1',
        feature_type: 'media_viewpoint',
        geometry: { type: 'Point', coordinates: [-66.10568, 18.46548] },
        properties: {
          uri: '/uploads/photos/real-foyer.jpeg',
          level_id: 'lvl-1',
          unit_id: 'unit-1',
          unit_name: 'Living Room',
          heading_deg: 195,
          fov_deg: 70,
          caption: { en: 'As-built foyer' }
        }
      }]
    },
    '/api/projects/two-story-apartment/photos?collection=concept-tropical-modern': {
      type: 'FeatureCollection',
      imdf_sidecar_version: '1.0.0',
      collection_id: 'concept-tropical-modern',
      collection_label: 'Concept 1 — Warm Tropical Modern',
      features: [{
        type: 'Feature',
        id: 'concept-1',
        feature_type: 'media_viewpoint',
        geometry: { type: 'Point', coordinates: [-66.10568, 18.46548] },
        properties: {
          uri: '/uploads/photos/concept-foyer.jpg',
          reference_uri: '/uploads/photos/real-foyer.jpeg',
          viewpoint_slug: '04_entry_foyer',
          level_id: 'lvl-1',
          unit_id: 'unit-1',
          unit_name: 'Living Room',
          heading_deg: 195,
          fov_deg: 70,
          caption: { en: 'Concept foyer with North-bending stairs' }
        }
      }]
    }
  };

  const sandbox = {
    fabric,
    console,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(tag),
      documentElement: { setAttribute() {}, getAttribute: () => 'light' }
    },
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async (url) => {
      const payload = sidecarsByQuery[url];
      return {
        ok: Boolean(payload),
        status: payload ? 200 : 404,
        text: async () => JSON.stringify(payload || { error: 'not found' })
      };
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of ['../public/js/geo.js', '../public/js/photos.js', '../public/js/app.js']) {
    const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    vm.runInContext(src, sandbox);
    if (rel.endsWith('geo.js')) {
      sandbox.window.geoUtils = sandbox.geoUtils;
      sandbox.window.Georeference = sandbox.Georeference;
    }
  }

  const ScopedBuilder = vm.runInContext('IMDFBuilder', sandbox);
  const ScopedPhotoMgr = vm.runInContext('PhotoViewpointManager', sandbox);
  const ScopedGeo = sandbox.Georeference;

  const app = Object.create(ScopedBuilder.prototype);
  app.canvas = makeCanvas();
  app.levels = [{ id: 'lvl-1', name: 'Ground Floor', ordinal: 0, short_name: '1' }];
  app.currentLevel = app.levels[0];
  app.units = [];
  app.amenities = [];
  app.fixtures = [];
  app.openings = [];
  app.photos = [];
  app.venueId = 'venue-1';
  app.buildingId = 'building-1';
  app.projectId = 'two-story-apartment';
  app.geo = new ScopedGeo({
    lat: 18.4655, lon: -66.1057,
    anchorX: 300, anchorY: 200,
    metresPerPixel: 0.02, calibrated: true
  });
  app.photoManager = new ScopedPhotoMgr(app);
  app.showToast = () => {};
  app.updateCounts = () => {};

  const r1 = new fabric.Rect({ left: 300, top: 200, width: 200, height: 200 });
  const u1 = { id: 'unit-1', type: 'unit', name: 'Living Room', category: 'room', levelId: 'lvl-1', fabricObject: r1 };
  r1.imdfData = u1;
  app.units.push(u1);
  app.canvas.add(r1);

  await app.photoManager.loadSidecar('two-story-apartment');
  assert.equal(app.photoManager.activeCollection, 'default');
  assert.equal(app.photos.length, 1);
  assert.equal(app.photos[0].uri, '/uploads/photos/real-foyer.jpeg');
  assert.equal(els.get('photoCollectionSelect').children.length, 2);

  // Switch to named concept collection
  await app.photoManager.switchCollection('concept-tropical-modern');
  assert.equal(app.photoManager.activeCollection, 'concept-tropical-modern');
  assert.equal(app.photos.length, 1);
  assert.equal(app.photos[0].uri, '/uploads/photos/concept-foyer.jpg');
  assert.equal(app.photos[0].reference_uri, '/uploads/photos/real-foyer.jpeg');

  // Open lightbox and toggle As-Built reference comparison
  app.photoManager.openLightboxByIndex(0);
  assert.equal(els.get('photoDlgImg').src, '/uploads/photos/concept-foyer.jpg');
  assert.equal(els.get('photoDlgCompareBtn').hidden, false);
  assert.equal(els.get('photoDlgCompareBtn').getAttribute('aria-pressed'), 'false');

  app.photoManager.toggleReferenceComparison();
  assert.equal(els.get('photoDlgImg').src, '/uploads/photos/real-foyer.jpeg');
  assert.equal(els.get('photoDlgCompareBtn').getAttribute('aria-pressed'), 'true');
  assert.match(els.get('photoDlgTitle').textContent, /\[As-Built Reference\]/);

  app.photoManager.toggleReferenceComparison();
  assert.equal(els.get('photoDlgImg').src, '/uploads/photos/concept-foyer.jpg');
  assert.equal(els.get('photoDlgCompareBtn').getAttribute('aria-pressed'), 'false');
});
