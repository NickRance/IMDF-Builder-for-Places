#!/usr/bin/env node
'use strict';

/**
 * Automated HTTP/API, Media Footprint, and Headless Chrome Canvas Profiler
 * for IMDF-Builder-for-Places.
 *
 * Usage:
 *   IMDF_BENCH=1 node scripts/profile-bench.js [--out benchmarks/baseline.json]
 *   IMDF_BENCH=1 node scripts/profile-bench.js --out benchmarks/after.json \
 *     --compare benchmarks/baseline.json --report benchmarks/REPORT.md --assert-improvements
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

process.env.IMDF_BENCH = '1';

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function parseArgs(argv) {
  const opts = {
    out: null,
    compare: null,
    report: null,
    assertImprovements: false,
    skipBrowser: false,
    projectId: 'two-story-apartment',
    collectionId: 'concept-4-jamaican-beach-hotel',
    warmIterations: 25
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i];
    else if (a === '--compare') opts.compare = argv[++i];
    else if (a === '--report') opts.report = argv[++i];
    else if (a === '--assert-improvements') opts.assertImprovements = true;
    else if (a === '--skip-browser') opts.skipBrowser = true;
    else if (a === '--project') opts.projectId = argv[++i];
    else if (a === '--collection') opts.collectionId = argv[++i];
    else if (a === '--iterations') opts.warmIterations = parseInt(argv[++i], 10) || 25;
  }
  return opts;
}

function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
  return round3(sortedValues[idx]);
}

function summarizeTimings(samples) {
  if (!samples.length) return { totalMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = samples.slice().sort((a, b) => a - b);
  const total = samples.reduce((s, v) => s + v, 0);
  return {
    totalMs: round3(total),
    meanMs: round3(total / samples.length),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: round3(sorted[sorted.length - 1])
  };
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

// Raw HTTP client that records true wire bytes BEFORE decompression (unlike fetch)
function rawHttpRequest(baseUrl, reqPath, options = {}) {
  const url = new URL(reqPath, baseUrl);
  const method = options.method || 'GET';
  const bodyBuf = options.body ? Buffer.from(options.body) : null;
  const headers = {
    'Accept-Encoding': 'gzip, deflate',
    ...(bodyBuf ? { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length } : {}),
    ...(options.headers || {})
  };

  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const durationMs = performance.now() - t0;
          const wireBuffer = Buffer.concat(chunks);
          let decodedBuffer = wireBuffer;
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip') decodedBuffer = zlib.gunzipSync(wireBuffer);
            else if (enc === 'deflate') decodedBuffer = zlib.inflateSync(wireBuffer);
          } catch {
            decodedBuffer = wireBuffer;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            durationMs,
            wireBytes: wireBuffer.length,
            decodedBytes: decodedBuffer.length,
            body: decodedBuffer
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function profileEndpoint(baseUrl, reqPath, warmIterations, options = {}) {
  const cold = await rawHttpRequest(baseUrl, reqPath, options);
  const warmSamples = [];
  let lastRes = cold;
  for (let i = 0; i < warmIterations; i++) {
    lastRes = await rawHttpRequest(baseUrl, reqPath, options);
    warmSamples.push(lastRes.durationMs);
  }
  const stats = summarizeTimings(warmSamples);
  return {
    status: lastRes.status,
    coldMs: round3(cold.durationMs),
    warmMeanMs: stats.meanMs,
    warmP50Ms: stats.p50Ms,
    warmP95Ms: stats.p95Ms,
    wireBytes: lastRes.wireBytes,
    decodedBytes: lastRes.decodedBytes,
    contentEncoding: lastRes.headers['content-encoding'] || 'identity'
  };
}

async function profileApiAndMedia(baseUrl, opts) {
  const { projectId, collectionId, warmIterations } = opts;

  const listProjects = await profileEndpoint(baseUrl, '/api/projects', warmIterations);
  const loadProjectRes = await rawHttpRequest(baseUrl, `/api/projects/${encodeURIComponent(projectId)}`);
  const projectJson = loadProjectRes.status === 200 ? JSON.parse(loadProjectRes.body.toString('utf8')) : { data: {} };

  const loadProject = await profileEndpoint(baseUrl, `/api/projects/${encodeURIComponent(projectId)}`, warmIterations);
  const listCollections = await profileEndpoint(
    baseUrl,
    `/api/projects/${encodeURIComponent(projectId)}/photo-collections`,
    warmIterations
  );
  const loadCollection = await profileEndpoint(
    baseUrl,
    `/api/projects/${encodeURIComponent(projectId)}/photos?collection=${encodeURIComponent(collectionId)}`,
    warmIterations
  );

  const exportPayload = JSON.stringify({ projectData: projectJson.data || {} });
  const generateImdfZip = await profileEndpoint(baseUrl, '/api/generate-imdf', Math.min(10, warmIterations), {
    method: 'POST',
    body: exportPayload
  });

  // Measure actual media bytes transferred by gallery cards and lightbox
  const colsRes = await rawHttpRequest(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/photo-collections`);
  const colsBody = colsRes.status === 200 ? JSON.parse(colsRes.body.toString('utf8')) : { collections: [] };
  const collections = Array.isArray(colsBody.collections) ? colsBody.collections : [];

  let initialGalleryThumbBytes = 0;
  let initialGalleryCount = 0;
  let sampleLightboxViewBytes = 0;
  let cacheControlHeader = '';
  const uniqueThumbUrls = new Set();

  for (const col of collections) {
    const qs = col.id !== 'default' ? `?collection=${encodeURIComponent(col.id)}` : '';
    const fcRes = await rawHttpRequest(baseUrl, `/api/projects/${encodeURIComponent(projectId)}/photos${qs}`);
    if (fcRes.status !== 200) continue;
    const fc = JSON.parse(fcRes.body.toString('utf8'));
    const features = Array.isArray(fc.features) ? fc.features : [];

    let colThumbBytes = 0;
    for (let idx = 0; idx < features.length; idx++) {
      const props = features[idx].properties || {};
      const thumbUrl = props.thumb_uri || props.uri;
      const viewUrl = props.view_uri || props.uri;
      if (thumbUrl) {
        uniqueThumbUrls.add(thumbUrl);
        if (col.id === collectionId) {
          const imgRes = await rawHttpRequest(baseUrl, thumbUrl);
          if (imgRes.status === 200) {
            colThumbBytes += imgRes.wireBytes;
            initialGalleryCount++;
            if (!cacheControlHeader) {
              cacheControlHeader = imgRes.headers['cache-control'] || '';
            }
          }
        }
      }
      if (col.id === collectionId && idx === 0 && viewUrl) {
        const viewRes = await rawHttpRequest(baseUrl, viewUrl);
        if (viewRes.status === 200) {
          sampleLightboxViewBytes = viewRes.wireBytes;
        }
      }
    }
    if (col.id === collectionId) {
      initialGalleryThumbBytes = colThumbBytes;
    }
  }

  let allCollectionsThumbBytes = 0;
  for (const thumbUrl of uniqueThumbUrls) {
    const imgRes = await rawHttpRequest(baseUrl, thumbUrl);
    if (imgRes.status === 200) {
      allCollectionsThumbBytes += imgRes.wireBytes;
      if (!cacheControlHeader) {
        cacheControlHeader = imgRes.headers['cache-control'] || '';
      }
    }
  }

  return {
    api: {
      listProjects,
      loadProject,
      listCollections,
      loadCollection,
      generateImdfZip
    },
    media: {
      cacheControlHeader,
      initialGalleryCount,
      initialGalleryThumbBytes,
      uniqueThumbCount: uniqueThumbUrls.size,
      allCollectionsThumbBytes,
      sampleLightboxViewBytes
    }
  };
}

// Deterministic in-process VM benchmark fallback when headless Chrome is skipped
function runVmSnapBenchmark() {
  const { fabric, makeCanvas } = require('../test/helpers/fabric-stub.js');
  const W = 1100;
  const H = 1600;
  const rgba = new Uint8ClampedArray(W * H * 4);
  rgba.fill(255);
  // Paint synthetic dark architectural wall grid every 120 px
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (x % 120 < 3 || y % 120 < 3) {
        const idx = (y * W + x) * 4;
        rgba[idx] = 20;
        rgba[idx + 1] = 20;
        rgba[idx + 2] = 20;
        rgba[idx + 3] = 255;
      }
    }
  }

  let getImageDataCalls = 0;
  const fakeSnapCanvas = {
    width: W,
    height: H,
    getContext: () => ({
      drawImage() {},
      getImageData(x0, y0, w, h) {
        getImageDataCalls++;
        const out = new Uint8ClampedArray(w * h * 4);
        for (let dy = 0; dy < h; dy++) {
          const srcStart = ((y0 + dy) * W + x0) * 4;
          const dstStart = dy * w * 4;
          out.set(rgba.subarray(srcStart, srcStart + w * 4), dstStart);
        }
        return { data: out, width: w, height: h };
      }
    })
  };

  const sandbox = {
    fabric,
    console,
    Int16Array,
    Int32Array,
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    Math,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) =>
        tag === 'canvas'
          ? fakeSnapCanvas
          : { style: {}, classList: { add() {}, toggle() {} }, appendChild() {}, addEventListener() {} },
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
    const abs = path.join(__dirname, rel);
    if (!fs.existsSync(abs)) continue;
    vm.runInContext(fs.readFileSync(abs, 'utf8'), sandbox);
    if (rel.endsWith('geo.js')) {
      sandbox.window.geoUtils = sandbox.geoUtils;
      sandbox.window.Georeference = sandbox.Georeference;
    }
  }

  const IMDFBuilder = vm.runInContext('IMDFBuilder', sandbox);
  const app = Object.create(IMDFBuilder.prototype);
  app.canvas = makeCanvas();
  app.snapEnabled = true;
  app.snapRadius = 12;
  app.canvas.backgroundImage = {
    width: W,
    height: H,
    left: 0,
    top: 0,
    originX: 'left',
    originY: 'top',
    scaleX: 0.4,
    scaleY: 0.4,
    _originalElement: { naturalWidth: W, naturalHeight: H }
  };
  app.buildSnapCanvas();
  // Reset counter so we strictly measure per-mousemove readbacks, not one-time setup
  getImageDataCalls = 0;

  const samples = [];
  for (let i = 0; i < 200; i++) {
    const pt = { x: 40 + (i * 1.8), y: 40 + (i * 2.5) };
    const t0 = performance.now();
    app.snapToEdge(pt);
    samples.push(performance.now() - t0);
  }
  return {
    ...summarizeTimings(samples),
    getImageDataCalls
  };
}

async function profileBrowser(baseUrl, opts) {
  const chromePath = process.env.CHROME_PATH || DEFAULT_CHROME_PATH;
  if (opts.skipBrowser || !fs.existsSync(chromePath)) {
    return {
      skipped: true,
      reason: opts.skipBrowser ? 'skip_browser_flag' : 'chrome_not_found',
      vmSnap200Moves: runVmSnapBenchmark()
    };
  }

  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--disable-gpu-vsync', '--no-sandbox']
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    let eagerScriptWireBytes = 0;
    const eagerScripts = [];
    let trackingInitialLoad = true;
    let levelSwitchImageRequests = 0;
    let trackingLevelSwitch = false;

    page.on('response', async (res) => {
      try {
        const u = res.url();
        if (trackingInitialLoad && /\.js($|\?)/i.test(u)) {
          const buf = await res.body();
          eagerScriptWireBytes += buf.length;
          eagerScripts.push({ url: new URL(u).pathname, bytes: buf.length });
        }
        if (trackingLevelSwitch && /\/uploads\/.*\.(png|jpg|jpeg|svg|pdf)($|\?)/i.test(u)) {
          levelSwitchImageRequests++;
        }
      } catch {
        // Ignore cancelled responses
      }
    });

    const navT0 = performance.now();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    const initialPageLoadMs = round3(performance.now() - navT0);
    trackingInitialLoad = false;

    // 1. Load two-story-apartment project + switch to target concept collection
    const loadMetrics = await page.evaluate(
      async ({ projectId, collectionId }) => {
        const builder = typeof app !== 'undefined' ? app : window.app;
        const t0 = performance.now();
        await builder.loadProject(projectId);
        const loadProjectMs = performance.now() - t0;

        const t1 = performance.now();
        if (builder.photoManager) {
          await builder.photoManager.switchCollection(collectionId);
        }
        const switchCollectionMs = performance.now() - t1;
        return {
          loadProjectMs,
          switchCollectionMs,
          unitsCount: builder.units.length,
          levelsCount: builder.levels.length,
          photosCount: builder.photos.length
        };
      },
      { projectId: opts.projectId, collectionId: opts.collectionId }
    );

    // 2. Profile 200 mouse-move edge-snap lookups + full handleCanvasMove calls
    const snapMetrics = await page.evaluate(() => {
      const builder = typeof app !== 'undefined' ? app : window.app;
      builder.snapEnabled = true;

      let getImageDataCalls = 0;
      if (builder.snapCtx && typeof builder.snapCtx.getImageData === 'function') {
        const origGetImageData = builder.snapCtx.getImageData.bind(builder.snapCtx);
        builder.snapCtx.getImageData = function (...args) {
          getImageDataCalls++;
          return origGetImageData(...args);
        };
      }

      const bg = builder.canvas.backgroundImage;
      const isCentered = bg && bg.originX === 'center';
      const w = (bg && (bg._originalElement?.naturalWidth || bg.width)) || 1100;
      const h = (bg && (bg._originalElement?.naturalHeight || bg.height)) || 1600;
      const sx = (bg && bg.scaleX) || 1;
      const sy = (bg && bg.scaleY) || 1;

      const xMin = isCentered ? bg.left - (w * sx) * 0.4 : w * 0.1;
      const xMax = isCentered ? bg.left + (w * sx) * 0.4 : w * 0.9;
      const yMin = isCentered ? bg.top - (h * sy) * 0.4 : h * 0.1;
      const yMax = isCentered ? bg.top + (h * sy) * 0.4 : h * 0.9;

      const samples = [];
      let over16MsCount = 0;
      for (let i = 0; i < 200; i++) {
        const frac = i / 199;
        const pt = {
          x: xMin + (xMax - xMin) * frac,
          y: yMin + (yMax - yMin) * ((i * 7) % 200) / 199
        };
        const t0 = performance.now();
        builder.snapToEdge(pt);
        const dt = performance.now() - t0;
        samples.push(dt);
        if (dt > 16.67) over16MsCount++;
      }

      return { samples, getImageDataCalls, over16MsCount };
    });

    // 3. Profile 50 gallery hover cycles (mouseenter -> mouseleave)
    const hoverMetrics = await page.evaluate(() => {
      const builder = typeof app !== 'undefined' ? app : window.app;
      const pm = builder.photoManager;
      const targetPhoto = builder.photos.find((p) => p.levelId === builder.currentLevel?.id) || builder.photos[0];
      if (!pm || !targetPhoto) {
        return { samples: [], canvasAddCount: 0, syncRenderAllCount: 0 };
      }

      let canvasAddCount = 0;
      let syncRenderAllCount = 0;
      const origAdd = builder.canvas.add.bind(builder.canvas);
      const origRenderAll = builder.canvas.renderAll.bind(builder.canvas);
      builder.canvas.add = function (...args) {
        canvasAddCount++;
        return origAdd(...args);
      };
      builder.canvas.renderAll = function (...args) {
        syncRenderAllCount++;
        return origRenderAll(...args);
      };

      const samples = [];
      try {
        for (let i = 0; i < 50; i++) {
          const t0 = performance.now();
          pm.setHover(targetPhoto.id, true);
          pm.setHover(targetPhoto.id, false);
          samples.push(performance.now() - t0);
        }
      } finally {
        builder.canvas.add = origAdd;
        builder.canvas.renderAll = origRenderAll;
      }

      return { samples, canvasAddCount, syncRenderAllCount };
    });

    // 4. Profile 10 level-switch round-trips (20 selectLevel transitions)
    trackingLevelSwitch = true;
    const levelSwitchMetrics = await page.evaluate(async () => {
      const builder = typeof app !== 'undefined' ? app : window.app;
      if (builder.levels.length < 2) return { samples: [], fromUrlCalls: 0 };

      let fromUrlCalls = 0;
      const origFromURL = fabric.Image.fromURL.bind(fabric.Image);
      fabric.Image.fromURL = function (...args) {
        fromUrlCalls++;
        return origFromURL(...args);
      };

      const samples = [];
      try {
        for (let i = 0; i < 10; i++) {
          const t0 = performance.now();
          await builder.selectLevel(builder.levels[1]);
          await builder.selectLevel(builder.levels[0]);
          samples.push(performance.now() - t0);
        }
      } finally {
        fabric.Image.fromURL = origFromURL;
      }
      return { samples, fromUrlCalls };
    });
    trackingLevelSwitch = false;

    // 5. Profile 20 rapid window resize events in a burst
    const resizeMetrics = await page.evaluate(async () => {
      const builder = typeof app !== 'undefined' ? app : window.app;
      let buildSnapCalls = 0;
      const origBuildSnap = builder.buildSnapCanvas ? builder.buildSnapCanvas.bind(builder) : null;
      if (origBuildSnap) {
        builder.buildSnapCanvas = function (...args) {
          buildSnapCalls++;
          return origBuildSnap(...args);
        };
      }

      const samples = [];
      try {
        for (let i = 0; i < 20; i++) {
          const t0 = performance.now();
          window.dispatchEvent(new Event('resize'));
          samples.push(performance.now() - t0);
        }
        await new Promise((r) => requestAnimationFrame(() => r()));
      } finally {
        if (origBuildSnap) builder.buildSnapCanvas = origBuildSnap;
      }
      return { samples, buildSnapCalls };
    });

    const snapStats = summarizeTimings(snapMetrics.samples);
    const hoverStats = summarizeTimings(hoverMetrics.samples);
    const levelStats = summarizeTimings(levelSwitchMetrics.samples);
    const resizeStats = summarizeTimings(resizeMetrics.samples);

    return {
      skipped: false,
      initialPageLoadMs,
      scriptTransferBytes: eagerScriptWireBytes,
      eagerScripts,
      loadProjectMs: round3(loadMetrics.loadProjectMs),
      switchCollectionMs: round3(loadMetrics.switchCollectionMs),
      snapToEdge200Moves: {
        ...snapStats,
        getImageDataCalls: snapMetrics.getImageDataCalls,
        over16MsCount: snapMetrics.over16MsCount
      },
      galleryHover50Cycles: {
        ...hoverStats,
        canvasAddCount: hoverMetrics.canvasAddCount,
        syncRenderAllCount: hoverMetrics.syncRenderAllCount
      },
      levelSwitch10Cycles: {
        ...levelStats,
        fromUrlCalls: levelSwitchMetrics.fromUrlCalls,
        imageRequests: levelSwitchImageRequests
      },
      viewportResize20Cycles: {
        ...resizeStats,
        buildSnapCalls: resizeMetrics.buildSnapCalls
      },
      vmSnap200Moves: runVmSnapBenchmark()
    };
  } finally {
    await browser.close();
  }
}

function pctChange(before, after) {
  if (before === 0) return after === 0 ? 0 : 100;
  return Math.round(((after - before) / before) * 1000) / 10;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function compareReports(baseline, current) {
  const rows = [
    {
      id: 'initialGalleryThumbBytes',
      label: 'Initial Concept Gallery Transfer (12 cards)',
      unit: 'bytes',
      before: baseline.media.initialGalleryThumbBytes,
      after: current.media.initialGalleryThumbBytes
    },
    {
      id: 'allCollectionsThumbBytes',
      label: 'All 6 Collections Unique Thumbnails Transfer',
      unit: 'bytes',
      before: baseline.media.allCollectionsThumbBytes,
      after: current.media.allCollectionsThumbBytes
    },
    {
      id: 'sampleLightboxViewBytes',
      label: 'Single Lightbox Photo Transfer',
      unit: 'bytes',
      before: baseline.media.sampleLightboxViewBytes,
      after: current.media.sampleLightboxViewBytes
    },
    {
      id: 'apiListProjectsWarmP95',
      label: 'GET /api/projects (warm p95)',
      unit: 'ms',
      before: baseline.api.listProjects.warmP95Ms,
      after: current.api.listProjects.warmP95Ms
    },
    {
      id: 'apiListCollectionsWarmP95',
      label: 'GET /api/projects/:id/photo-collections (warm p95)',
      unit: 'ms',
      before: baseline.api.listCollections.warmP95Ms,
      after: current.api.listCollections.warmP95Ms
    },
    {
      id: 'apiLoadProjectWireBytes',
      label: 'GET /api/projects/two-story-apartment (wire bytes)',
      unit: 'bytes',
      before: baseline.api.loadProject.wireBytes,
      after: current.api.loadProject.wireBytes
    }
  ];

  if (!baseline.browser?.skipped && !current.browser?.skipped) {
    rows.push(
      {
        id: 'scriptTransferBytes',
        label: 'Eager JS Bundle Transfer on First Load',
        unit: 'bytes',
        before: baseline.browser.scriptTransferBytes,
        after: current.browser.scriptTransferBytes
      },
      {
        id: 'snapTotalMs',
        label: 'snapToEdge (200 pointer moves total)',
        unit: 'ms',
        before: baseline.browser.snapToEdge200Moves.totalMs,
        after: current.browser.snapToEdge200Moves.totalMs
      },
      {
        id: 'snapP95Ms',
        label: 'snapToEdge (per-move p95)',
        unit: 'ms',
        before: baseline.browser.snapToEdge200Moves.p95Ms,
        after: current.browser.snapToEdge200Moves.p95Ms
      },
      {
        id: 'snapGetImageDataCalls',
        label: 'snapToEdge GPU->CPU getImageData() calls (200 moves)',
        unit: 'count',
        before: baseline.browser.snapToEdge200Moves.getImageDataCalls,
        after: current.browser.snapToEdge200Moves.getImageDataCalls
      },
      {
        id: 'hoverTotalMs',
        label: 'Gallery Card Hover (50 enter/leave cycles total)',
        unit: 'ms',
        before: baseline.browser.galleryHover50Cycles.totalMs,
        after: current.browser.galleryHover50Cycles.totalMs
      },
      {
        id: 'hoverCanvasAdds',
        label: 'Gallery Card Hover Fabric Group Rebuilds (50 cycles)',
        unit: 'count',
        before: baseline.browser.galleryHover50Cycles.canvasAddCount,
        after: current.browser.galleryHover50Cycles.canvasAddCount
      },
      {
        id: 'levelSwitchTotalMs',
        label: 'Level Switch Ground<->Top (10 round-trips total)',
        unit: 'ms',
        before: baseline.browser.levelSwitch10Cycles.totalMs,
        after: current.browser.levelSwitch10Cycles.totalMs
      },
      {
        id: 'levelSwitchFromUrlCalls',
        label: 'Level Switch Image Decodes (fabric.Image.fromURL)',
        unit: 'count',
        before: baseline.browser.levelSwitch10Cycles.fromUrlCalls,
        after: current.browser.levelSwitch10Cycles.fromUrlCalls
      },
      {
        id: 'resizeTotalMs',
        label: 'Burst Window Resize (20 events synchronous cost)',
        unit: 'ms',
        before: baseline.browser.viewportResize20Cycles.totalMs,
        after: current.browser.viewportResize20Cycles.totalMs
      }
    );
  }

  return rows.map((r) => ({
    ...r,
    deltaPct: pctChange(r.before, r.after)
  }));
}

function renderMarkdownReport(baseline, current, rows) {
  const fmt = (val, unit) => {
    if (unit === 'bytes') return formatBytes(val);
    if (unit === 'ms') return `${val.toFixed(3)} ms`;
    return String(val);
  };

  const lines = [
    '# IMDF-Builder-for-Places Performance Benchmark Report',
    '',
    `- **Dataset**: \`${current.projectId}\` (\`${current.collectionId}\`)`,
    `- **Baseline Captured**: \`${baseline.timestamp}\``,
    `- **Optimized Captured**: \`${current.timestamp}\``,
    `- **Photo Cache-Control**: \`${ baseline.media.cacheControlHeader || '(none)' }\` -> \`${ current.media.cacheControlHeader || '(none)' }\``,
    '',
    '| Metric | Baseline | Optimized | Change |',
    '| --- | ---: | ---: | ---: |'
  ];

  for (const r of rows) {
    const sign = r.deltaPct > 0 ? '+' : '';
    lines.push(`| ${r.label} | ${fmt(r.before, r.unit)} | ${fmt(r.after, r.unit)} | **${sign}${r.deltaPct.toFixed(1)}%** |`);
  }
  lines.push('');
  return lines.join('\n');
}

function evaluateAssertions(baseline, current) {
  const failures = [];

  if (baseline.media.initialGalleryThumbBytes > 0) {
    const ratio = current.media.initialGalleryThumbBytes / baseline.media.initialGalleryThumbBytes;
    if (ratio > 0.15) {
      failures.push(
        `Expected initialGalleryThumbBytes reduction >= 85%, got ${((1 - ratio) * 100).toFixed(1)}% (${current.media.initialGalleryThumbBytes} vs ${baseline.media.initialGalleryThumbBytes})`
      );
    }
  }

  if (!String(current.media.cacheControlHeader).includes('immutable')) {
    failures.push(`Expected immutable Cache-Control on /uploads/photos, got "${current.media.cacheControlHeader}"`);
  }

  if (!baseline.browser?.skipped && !current.browser?.skipped) {
    if (current.browser.snapToEdge200Moves.getImageDataCalls !== 0) {
      failures.push(
        `Expected 0 getImageData() calls during snapToEdge mousemove, got ${current.browser.snapToEdge200Moves.getImageDataCalls}`
      );
    }
    if (current.browser.galleryHover50Cycles.canvasAddCount !== 0) {
      failures.push(
        `Expected 0 fabric.Group canvas.add rebuilds during hover, got ${current.browser.galleryHover50Cycles.canvasAddCount}`
      );
    }
    if (current.browser.levelSwitch10Cycles.fromUrlCalls > 2) {
      failures.push(
        `Expected <= 2 floorplan decodes across 10 level-switch cycles, got ${current.browser.levelSwitch10Cycles.fromUrlCalls}`
      );
    }
  } else if (current.browser?.vmSnap200Moves) {
    if (current.browser.vmSnap200Moves.getImageDataCalls !== 0) {
      failures.push(
        `Expected 0 VM getImageData() calls during snapToEdge mousemove, got ${current.browser.vmSnap200Moves.getImageDataCalls}`
      );
    }
  }

  return failures;
}

async function runProfileSuite(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  const prevCwd = process.cwd();
  process.chdir(ROOT_DIR);

  const { app } = require('../server.js');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const { api, media } = await profileApiAndMedia(baseUrl, opts);
    const browser = await profileBrowser(baseUrl, opts);

    return {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      projectId: opts.projectId,
      collectionId: opts.collectionId,
      api,
      media,
      browser
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    process.chdir(prevCwd);
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const result = await runProfileSuite(opts);

  if (opts.out) {
    const outPath = path.resolve(ROOT_DIR, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');
    console.log(`Wrote benchmark snapshot -> ${outPath}`);
  }

  if (opts.compare) {
    const basePath = path.resolve(ROOT_DIR, opts.compare);
    const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8'));
    const rows = compareReports(baseline, result);
    const md = renderMarkdownReport(baseline, result, rows);
    console.log('\n' + md);

    if (opts.report) {
      const reportPath = path.resolve(ROOT_DIR, opts.report);
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, md);
      console.log(`Wrote comparison report -> ${reportPath}`);
    }

    if (opts.assertImprovements) {
      const failures = evaluateAssertions(baseline, result);
      if (failures.length > 0) {
        console.error('Performance assertion failures:');
        for (const f of failures) console.error(`  - ${f}`);
        process.exit(1);
      }
      console.log('All quantitative optimization thresholds PASSED.');
    }
  } else if (!opts.out) {
    console.log(JSON.stringify(result, null, 2));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  runProfileSuite,
  runVmSnapBenchmark,
  compareReports,
  renderMarkdownReport,
  evaluateAssertions,
  summarizeTimings
};
