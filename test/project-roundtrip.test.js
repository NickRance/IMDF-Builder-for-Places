// Schema v3 Round-Trip Suite: Canonical IMDF WGS84 persistence + 1:1 native
// floorplan world-space coordinates (fitted via camera viewportTransform).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { fabric, makeCanvas } = require('./helpers/fabric-stub.js');
const { generateIMDFFiles, parseIMDFFiles } = require('../imdf.js');

function loadBuilderClass() {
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

  for (const rel of ['../public/js/geo.js', '../public/js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, rel), 'utf8'), sandbox);
    if (rel.endsWith('geo.js')) {
      sandbox.window.geoUtils = sandbox.geoUtils;
      sandbox.window.Georeference = sandbox.Georeference;
    }
  }

  return {
    IMDFBuilder: vm.runInContext('IMDFBuilder', sandbox),
    Georeference: sandbox.Georeference,
    sandbox
  };
}

const { IMDFBuilder, Georeference, sandbox } = loadBuilderClass();

function makeApp() {
  const app = Object.create(IMDFBuilder.prototype);
  app.canvas = makeCanvas();
  app.levels = [];
  app.units = [];
  app.amenities = [];
  app.fixtures = [];
  app.openings = [];
  app.photos = [];
  app.venueId = 'venue-fixed-1';
  app.venueName = 'Trial Floor';
  app.venueCategory = 'residential';
  app.buildingId = 'building-fixed-1';
  app.buildingCategory = 'unspecified';
  app.addressId = 'addr-fixed-1';
  app.currentLevel = null;
  app.selectedObject = null;
  app.projectId = null;
  app.floorplanImage = null;
  app.geo = new Georeference({
    lat: -33.8688, lon: 151.2093,
    anchorX: 400, anchorY: 300,
    metresPerPixel: 0.05, calibrated: true
  });
  app.showToast = () => {};
  app.updateCounts = () => {};
  app.renderLevelsList = () => {};
  app.clearSelection = () => {};
  app.removeVertexHandles = () => {};
  app.applyLevelVisibility = () => {};
  app.generateUUID = (() => { let n = 0; return () => `id-${++n}`; })();
  return app;
}

function populate(app) {
  const level = { id: 'lvl-0', name: 'Ground Floor', ordinal: 0, short_name: '0' };
  app.levels.push(level);
  app.currentLevel = level;

  const poly = new fabric.Polygon(
    [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 200 },
     { x: 200, y: 200 }, { x: 200, y: 300 }, { x: 100, y: 300 }],
    { objectCaching: true }
  );
  const unit = {
    id: 'u-1', type: 'unit', name: 'L-shaped Room', category: 'terrace',
    restriction: 'restricted', exchangeId: 'room1@contoso.com',
    levelId: level.id, fabricObject: poly
  };
  poly.imdfData = unit;
  app.units.push(unit);
  app.canvas.add(poly);

  const rect = new fabric.Rect({ left: 420, top: 120, width: 80, height: 60 });
  const unit2 = {
    id: 'u-2', type: 'unit', name: 'Hot Desk Zone', category: 'room',
    restriction: 'restricted', exchangeId: '', levelId: level.id, fabricObject: rect
  };
  rect.imdfData = unit2;
  app.units.push(unit2);
  app.canvas.add(rect);

  const circle = new fabric.Circle({ left: 250, top: 150, originX: 'center', originY: 'center', radius: 12 });
  const amenity = { id: 'a-1', type: 'amenity', name: 'Desk 1', category: 'seating', levelId: level.id, fabricObject: circle };
  circle.imdfData = amenity;
  app.amenities.push(amenity);
  app.canvas.add(circle);

  const wall = new fabric.Line([100, 100, 300, 100], {});
  const fixture = { id: 'f-1', type: 'fixture', category: 'wall', levelId: level.id, fabricObject: wall };
  wall.imdfData = fixture;
  app.fixtures.push(fixture);
  app.canvas.add(wall);

  const door = new fabric.Line([150, 300, 180, 300], {});
  const opening = { id: 'o-1', type: 'opening', category: 'pedestrian', levelId: level.id, fabricObject: door };
  door.imdfData = opening;
  app.openings.push(opening);
  app.canvas.add(door);

  return app;
}

function collect(app) {
  const values = {
    projectName: 'Trial Floor',
    buildingName: 'Building A',
    addrStreet: '120 Mercer St',
    addrLocality: 'New York',
    addrProvince: 'NY',
    addrCountry: 'US',
    addrPostcode: '10012'
  };
  app.syncGeoFromInputs = () => {};
  const previous = sandbox.document.getElementById;
  sandbox.document.getElementById = (id) =>
    (values[id] !== undefined ? { value: values[id] } : null);
  try {
    return app.collectProjectData();
  } finally {
    sandbox.document.getElementById = previous;
  }
}

function restore(saved) {
  const app = makeApp();
  app.geo = new Georeference(saved.georeference);
  app.venueId = saved.venue?.id;
  app.venueCategory = saved.venue?.category;
  app.buildingId = saved.building?.id;
  app.addressId = saved.address?.id;
  app.levels = (saved.levels || []).map(l => ({ ...l }));
  app.restoreCollection(saved.units, 'unit', app.units);
  app.restoreCollection(saved.amenities, 'amenity', app.amenities);
  app.restoreCollection(saved.fixtures, 'fixture', app.fixtures);
  app.restoreCollection(saved.openings, 'opening', app.openings);
  return app;
}

test('Schema v3 persists pure IMDF coordinates without screen-coupled canvas or backgroundTransform blocks', () => {
  const saved = collect(populate(makeApp()));
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.backgroundTransform, undefined);
  assert.ok(saved.units.every(u => u.canvas === undefined && Array.isArray(u.coordinates)));
  assert.ok(saved.amenities.every(a => a.canvas === undefined && Array.isArray(a.coordinates)));
  assert.ok(saved.fixtures.every(f => f.canvas === undefined && Array.isArray(f.coordinates)));
  assert.ok(saved.openings.every(o => o.canvas === undefined && Array.isArray(o.coordinates)));
});

test('venue, building, and address UUIDs plus residential categories survive save/load/export unchanged', () => {
  const saved = collect(populate(makeApp()));
  assert.equal(saved.venue.id, 'venue-fixed-1');
  assert.equal(saved.venue.category, 'residential');
  assert.equal(saved.building.id, 'building-fixed-1');
  assert.equal(saved.address.id, 'addr-fixed-1');
  assert.equal(saved.units[0].category, 'terrace');

  const imdf = generateIMDFFiles(saved);
  assert.equal(imdf['venue.geojson'].features[0].id, 'venue-fixed-1');
  assert.equal(imdf['venue.geojson'].features[0].properties.category, 'residential');
  assert.equal(imdf['building.geojson'].features[0].id, 'building-fixed-1');
  assert.equal(imdf['address.geojson'].features[0].id, 'addr-fixed-1');
});

test('issue #12: all 4 feature collections and L-shaped polygon shapes survive v3 IMDF round-trip', () => {
  const saved = collect(populate(makeApp()));
  const app = restore(saved);
  assert.equal(app.units.length, 2);
  assert.equal(app.amenities.length, 1);
  assert.equal(app.fixtures.length, 1);
  assert.equal(app.openings.length, 1);
  assert.equal(app.canvas.getObjects().length, 5);

  const poly = app.units[0].fabricObject;
  assert.equal(poly.type, 'polygon');
  assert.equal(poly.points.length, 6);

  const second = collect(app);
  second.units[0].coordinates[0].forEach((pos, i) => {
    assert.ok(Math.abs(pos[0] - saved.units[0].coordinates[0][i][0]) < 1e-6);
    assert.ok(Math.abs(pos[1] - saved.units[0].coordinates[0][i][1]) < 1e-6);
  });
  assert.ok(Math.abs(second.amenities[0].coordinates[0] - saved.amenities[0].coordinates[0]) < 1e-6);
  assert.ok(Math.abs(second.amenities[0].coordinates[1] - saved.amenities[0].coordinates[1]) < 1e-6);
});

test('exported 16-file IMDF archive imports back into Schema v3 via parseIMDFFiles losslessly', () => {
  const saved = collect(populate(makeApp()));
  const imdfFiles = generateIMDFFiles(saved);
  const reimported = parseIMDFFiles(imdfFiles);

  assert.equal(reimported.schemaVersion, 3);
  assert.equal(reimported.venue.id, 'venue-fixed-1');
  assert.equal(reimported.venue.category, 'residential');
  assert.equal(reimported.building.id, 'building-fixed-1');
  assert.equal(reimported.levels.length, 1);
  assert.equal(reimported.units.length, 2);
  assert.equal(reimported.units[0].category, 'terrace');
  assert.equal(reimported.units[0].exchangeId, 'room1@contoso.com');
  assert.equal(reimported.openings.length, 1);
  assert.equal(reimported.fixtures.length, 1);
});

test('resizing or opening across monitors updates camera viewportTransform without drifting WGS84 or mutating objects', () => {
  const app = populate(makeApp());
  app.canvas.width = 800;
  app.canvas.height = 600;
  app.canvas.backgroundImage = { width: 1100, height: 1600, left: 0, top: 0, originX: 'left', originY: 'top', scaleX: 1, scaleY: 1 };
  app.fitFloorplanViewport();
  const vptSmall = app.canvas.viewportTransform.slice();
  const before = collect(app);

  // Double monitor dimensions — camera zoom doubles while world coordinates stay untouched
  app.canvas.width = 1600;
  app.canvas.height = 1200;
  app.fitFloorplanViewport();
  const vptLarge = app.canvas.viewportTransform.slice();
  assert.ok(Math.abs(vptLarge[0] - vptSmall[0] * 2) < 1e-9, 'camera zoom scales 2x');

  const after = collect(app);
  assert.deepEqual(after.georeference, before.georeference, 'world georeference is monitor-invariant');
  assert.deepEqual(after.units, before.units, 'WGS84 coordinates are 100% monitor-invariant');
});

test('exported coordinates land on real site, walls measure true metric length, and warnings catch issues', () => {
  const { signedArea } = require('../public/js/geo.js');
  const app = populate(makeApp());
  const saved = collect(app);

  saved.units[0].coordinates[0].forEach(([lon, lat]) => {
    assert.ok(Math.abs(lon - 151.2093) < 0.01);
    assert.ok(Math.abs(lat + 33.8688) < 0.01);
  });

  const [a, b] = saved.fixtures[0].coordinates;
  const dx = (b[0] - a[0]) * 111320 * Math.cos(-33.8688 * Math.PI / 180);
  const dy = (b[1] - a[1]) * 111320;
  assert.ok(Math.abs(Math.sqrt(dx * dx + dy * dy) - 10) < 0.05);

  saved.units.forEach(u => {
    const ring = u.coordinates[0];
    assert.deepEqual(ring[0], ring[ring.length - 1]);
    assert.ok(signedArea(ring) > 0);
  });

  app.geo.calibrated = false;
  assert.ok(app.exportWarnings().some(w => w.includes('calibrated')));
  app.geo.calibrated = true;
  app.levels = [];
  assert.ok(app.exportWarnings().some(w => w.includes('no longer exists')));
});
