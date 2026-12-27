'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  runProfileSuite,
  compareReports,
  evaluateAssertions,
  summarizeTimings
} = require('../scripts/profile-bench.js');

test('summarizeTimings computes deterministic mean, p50, p95, and max', () => {
  const stats = summarizeTimings([1, 2, 3, 4, 5, 6, 7, 8, 9, 20]);
  assert.equal(stats.totalMs, 65);
  assert.equal(stats.meanMs, 6.5);
  assert.equal(stats.p50Ms, 5);
  assert.equal(stats.p95Ms, 20);
  assert.equal(stats.maxMs, 20);
});

test('runProfileSuite captures API, media, and VM snap metrics cleanly against ephemeral server', async () => {
  const snapshot = await runProfileSuite({
    skipBrowser: true,
    warmIterations: 3,
    projectId: 'two-story-apartment',
    collectionId: 'concept-4-jamaican-beach-hotel'
  });

  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.api.listProjects.status, 200);
  assert.equal(snapshot.api.loadProject.status, 200);
  assert.equal(snapshot.api.listCollections.status, 200);
  assert.equal(snapshot.api.loadCollection.status, 200);
  assert.equal(snapshot.api.generateImdfZip.status, 200);
  assert.ok(snapshot.api.generateImdfZip.wireBytes > 1000, 'IMDF zip archive has non-trivial bytes');
  assert.ok(snapshot.media.initialGalleryCount >= 10, 'measures real concept-4 gallery cards');
  assert.ok(snapshot.media.initialGalleryThumbBytes > 0, 'records gallery image transfer bytes');
  assert.equal(snapshot.browser.skipped, true);
  assert.ok(snapshot.browser.vmSnap200Moves.totalMs >= 0);
});

test('compareReports and evaluateAssertions flag unoptimized metrics and pass optimized metrics', () => {
  const baseline = {
    timestamp: '2026-12-27T00:00:00.000Z',
    projectId: 'two-story-apartment',
    collectionId: 'concept-4-jamaican-beach-hotel',
    api: {
      listProjects: { warmP95Ms: 8.5 },
      listCollections: { warmP95Ms: 6.2 },
      loadProject: { wireBytes: 42000 }
    },
    media: {
      cacheControlHeader: 'public, max-age=0',
      initialGalleryThumbBytes: 15_000_000,
      allCollectionsThumbBytes: 110_000_000,
      sampleLightboxViewBytes: 2_500_000
    },
    browser: {
      skipped: false,
      scriptTransferBytes: 760_000,
      snapToEdge200Moves: { totalMs: 42, p95Ms: 0.45, getImageDataCalls: 200 },
      galleryHover50Cycles: { totalMs: 38, canvasAddCount: 100 },
      levelSwitch10Cycles: { totalMs: 190, fromUrlCalls: 20 },
      viewportResize20Cycles: { totalMs: 85 }
    }
  };

  // Comparing baseline against itself must fail optimization assertions
  const selfFailures = evaluateAssertions(baseline, baseline);
  assert.ok(selfFailures.length >= 4);

  const optimized = {
    ...baseline,
    timestamp: '2026-12-27T01:00:00.000Z',
    api: {
      listProjects: { warmP95Ms: 0.8 },
      listCollections: { warmP95Ms: 0.7 },
      loadProject: { wireBytes: 6500 }
    },
    media: {
      cacheControlHeader: 'public, max-age=31536000, immutable',
      initialGalleryThumbBytes: 240_000,
      allCollectionsThumbBytes: 1_800_000,
      sampleLightboxViewBytes: 190_000
    },
    browser: {
      skipped: false,
      scriptTransferBytes: 380_000,
      snapToEdge200Moves: { totalMs: 0.8, p95Ms: 0.01, getImageDataCalls: 0 },
      galleryHover50Cycles: { totalMs: 2.1, canvasAddCount: 0 },
      levelSwitch10Cycles: { totalMs: 6.5, fromUrlCalls: 1 },
      viewportResize20Cycles: { totalMs: 1.2 }
    }
  };

  const rows = compareReports(baseline, optimized);
  assert.ok(rows.some((r) => r.id === 'initialGalleryThumbBytes' && r.deltaPct < -95));
  assert.deepEqual(evaluateAssertions(baseline, optimized), []);
});
