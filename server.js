const express = require('express');
const compression = require('compression');
const multer = require('multer');
const os = require('os');
const path = require('path');
const fs = require('fs').promises;
const { randomUUID } = require('crypto');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const { rateLimit } = require('express-rate-limit');
const { version } = require('./package.json');
const { generateIMDFFiles, parseIMDFFiles } = require('./imdf');
const { ensurePhotoDerivatives, hashFileSha256, fileExists } = require('./media');

const app = express();
const PORT = process.env.PORT || 3000;

// mtimeMs-keyed metadata index caches to eliminate O(N) full-file JSON re-parsing
const projectMetaCache = new Map(); // filepath -> { mtimeMs, summary }
const sidecarMetaCache = new Map(); // filepath -> { mtimeMs, label, count }
const designSystemCache = new Map(); // filepath -> { mtimeMs, parsed }

async function resolveConceptsRoot() {
  const candidates = [
    process.env.CONCEPTS_ROOT,
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '../..')
  ].filter(Boolean);
  for (const dir of candidates) {
    if (await fileExists(path.join(dir, 'concepts', 'viewpoint-spec.json'))) {
      return dir;
    }
  }
  return null;
}

function parseDesignMarkdown(mdText, viewpoints = []) {
  const nameMatch = mdText.match(/^name:\s*"([^"]+)"/m);
  const descMatch = mdText.match(/^description:\s*"([^"]+)"/m);

  // 1. Parse 60-30-10 Finish Schedule Markdown table
  const swatches = [];
  const tableRowRe = /^\|\s*`([A-Z]+-\d+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*`(#[0-9A-Fa-f]{6})`\s*\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|/gm;
  let m;
  while ((m = tableRowRe.exec(mdText)) !== null) {
    swatches.push({
      code: m[1].trim(),
      proportion: m[2].trim(),
      name: m[3].trim(),
      hex: m[4].trim(),
      lrv: m[5].trim(),
      token: m[6].trim(),
      category: m[7].trim()
    });
  }

  // Build token -> swatch lookup and human-friendly role table lookup
  const swatchByToken = new Map(swatches.map((s) => [s.token, s]));
  const materialHexMap = new Map();
  const roleRowRe = /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*`(\{colors\.[^`]+\})`\s*(?:\/\s*`[^`]+`\s*)?\|\s*`(\{materials\.[^`]+\})`\s*\|/gm;
  while ((m = roleRowRe.exec(mdText)) !== null) {
    const colorSwatch = swatchByToken.get(m[3].trim());
    materialHexMap.set(m[4].trim(), {
      title: m[1].trim(),
      role: m[2].trim(),
      hex: colorSwatch ? colorSwatch.hex : null,
      code: colorSwatch ? colorSwatch.code : null
    });
  }

  // 2. Parse room blocks under `rooms:` YAML code fence and join to IMDF unit_id via render filename
  const unitIdByRender = new Map();
  for (const vp of viewpoints) {
    if (vp.filename && vp.unit_id && !unitIdByRender.has(vp.filename)) {
      unitIdByRender.set(vp.filename, { unitId: vp.unit_id, unitName: vp.unit_name });
    }
  }

  const roomsByUnitId = {};
  const roomsBlockMatch = mdText.match(/```yaml\s*\nrooms:\n([\s\S]*?)```/);
  if (roomsBlockMatch) {
    const body = roomsBlockMatch[1];
    const roomRe = /^ {4}([a-z0-9_]+):\n((?: {6,}.*\n|\s*\n)*)/gm;
    let rm;
    while ((rm = roomRe.exec(body)) !== null) {
      const slug = rm[1];
      const chunk = rm[2];
      const renderMatch = chunk.match(/render:\s*"([^"]+)"/);
      const notesMatch = chunk.match(/signature_notes:\s*"([^"]+)"/);
      const dimMatch = chunk.match(/dimensions:\s*"([^"]+)"/);
      const shellFinishes = [];
      const shellMatch = chunk.match(/ {6}shell:\n((?: {8}[a-z0-9_]+:.*\n)+)/);
      if (shellMatch) {
        const lineRe = / {8}([a-z0-9_]+):\s*"([^"]+)"/g;
        let sl;
        while ((sl = lineRe.exec(shellMatch[1])) !== null) {
          const surface = sl[1].replace(/_/g, ' ');
          const token = sl[2];
          const matInfo = materialHexMap.get(token);
          const colInfo = swatchByToken.get(token);
          shellFinishes.push({
            surface,
            token,
            label: matInfo ? matInfo.title : (colInfo ? colInfo.name : token.replace(/[{}]/g, '').split('.').pop().replace(/_/g, ' ')),
            hex: (matInfo && matInfo.hex) || (colInfo && colInfo.hex) || null,
            code: (matInfo && matInfo.code) || (colInfo && colInfo.code) || null
          });
        }
      }

      const renderFile = renderMatch ? renderMatch[1] : null;
      const mapped = renderFile ? unitIdByRender.get(renderFile) : null;
      const roomSpec = {
        slug,
        render: renderFile,
        dimensions: dimMatch ? dimMatch[1] : null,
        signatureNotes: notesMatch ? notesMatch[1] : '',
        shellFinishes
      };
      if (mapped && mapped.unitId) {
        roomsByUnitId[mapped.unitId] = roomSpec;
      }
      roomsByUnitId[slug] = roomSpec;
    }
  }

  return {
    available: true,
    name: nameMatch ? nameMatch[1] : '',
    description: descMatch ? descMatch[1] : '',
    swatches,
    roomsByUnitId
  };
}

async function writeJsonAtomic(filepath, payload) {
  const tmpPath = `${filepath}.tmp-${process.pid}-${Date.now()}`;
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) + '\n';
  await fs.writeFile(tmpPath, serialized);
  await fs.rename(tmpPath, filepath);
}

// Rate limiters
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // Limit each IP to 20 upload requests per windowMs
  skip: () => process.env.IMDF_BENCH === '1',
  message: 'Too many upload requests, please try again later.'
});

const projectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 project requests per windowMs
  skip: () => process.env.IMDF_BENCH === '1',
  message: 'Too many requests, please try again later.'
});

// Middleware
app.use(compression());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static('public', { maxAge: '5m' }));

// Create directories if they don't exist
const ensureDirectories = async () => {
  const dirs = ['uploads', path.join('uploads', 'photos'), 'projects'];
  for (const dir of dirs) {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      console.log(`Directory ${dir} already exists or error:`, err.message);
    }
  }
};

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: 'uploads/',
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${file.originalname}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'application/pdf', 'image/svg+xml'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only PNG, JPEG, PDF, and SVG are allowed.'));
    }
  }
});

// Separate multer for room/viewpoint photos (streamed via temp disk, content-hashed for deduplication)
const photoTempStorage = multer.diskStorage({
  destination: os.tmpdir(),
  filename: (req, file, cb) => {
    cb(null, `imdf-photo-${Date.now()}-${randomUUID()}`);
  }
});

const photoUpload = multer({
  storage: photoTempStorage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid photo type. Only JPEG, PNG, and WebP are allowed.'));
    }
  }
});

// Separate multer for IMDF .zip archive imports
const archiveUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (
      file.mimetype === 'application/zip' ||
      file.mimetype === 'application/x-zip-compressed' ||
      file.mimetype === 'application/octet-stream' ||
      /\.zip$/i.test(file.originalname || '')
    ) {
      cb(null, true);
    } else {
      cb(new Error('Invalid archive type. Please upload an IMDF .zip file.'));
    }
  }
});

// Helper function to validate and sanitize project ID
function validateProjectId(id) {
  // Only allow alphanumeric characters and hyphens (UUID format)
  if (!/^[a-zA-Z0-9-]+$/.test(id)) {
    throw new Error('Invalid project ID format');
  }
  // Additional length check (UUIDs are 36 characters with hyphens)
  if (id.length > 50) {
    throw new Error('Invalid project ID length');
  }
  return id;
}

// Helper function to safely construct and validate project file path
function getProjectFilePath(id) {
  const validatedId = validateProjectId(id);
  const filename = `${validatedId}.json`;
  const filepath = path.join('projects', filename);
  
  // Resolve to absolute path and ensure it's within the projects directory
  const resolvedPath = path.resolve(filepath);
  const projectsDir = path.resolve('projects');
  
  if (!resolvedPath.startsWith(projectsDir)) {
    throw new Error('Invalid project path');
  }
  
  return filepath;
}

// Validate optional photo collection slug ('default' maps to <id>.photos.geojson;
// named collections map to <id>.photos.<collection>.geojson).
function validateCollectionSlug(slug) {
  if (slug === undefined || slug === null || slug === '' || slug === 'default') {
    return 'default';
  }
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) {
    throw new Error('Invalid collection ID');
  }
  return slug;
}

// Companion photo sidecar path (kept separate from core IMDF to preserve
// strict Apple Maps / Microsoft Places 16-file IMDF 1.0.0 compatibility).
function getProjectPhotosFilePath(id, collection = 'default') {
  const validatedId = validateProjectId(id);
  const validatedCollection = validateCollectionSlug(collection);
  const filename = validatedCollection === 'default'
    ? `${validatedId}.photos.geojson`
    : `${validatedId}.photos.${validatedCollection}.geojson`;
  const filepath = path.join('projects', filename);

  const resolvedPath = path.resolve(filepath);
  const projectsDir = path.resolve('projects');

  if (!resolvedPath.startsWith(projectsDir + path.sep)) {
    throw new Error('Invalid project path');
  }

  return filepath;
}

// Routes

// App version (single source of truth for the header credit line)
app.get('/api/version', (req, res) => {
  res.json({ version });
});

// Upload floor plan
app.post('/api/upload', uploadLimiter, upload.single('floorplan'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    res.json({
      success: true,
      filename: req.file.filename,
      path: `/uploads/${req.file.filename}`,
      mimetype: req.file.mimetype
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Upload a room/viewpoint photo with SHA-256 deduplication and WebP derivatives
app.post('/api/upload-photo', uploadLimiter, photoUpload.single('photo'), async (req, res) => {
  const tempPath = req.file && req.file.path;
  try {
    if (!req.file || !tempPath) {
      return res.status(400).json({ error: 'No photo uploaded' });
    }
    const sha256 = await hashFileSha256(tempPath);
    const extMap = { 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/webp': '.webp' };
    const ext = extMap[req.file.mimetype] || '.jpeg';
    const stem = sha256.slice(0, 16);
    const filename = `${stem}${ext}`;
    const photosDir = path.join('uploads', 'photos');
    const destPath = path.join(photosDir, filename);

    let deduplicated = false;
    if (await fileExists(destPath)) {
      deduplicated = true;
      await fs.unlink(tempPath).catch(() => {});
    } else {
      await fs.copyFile(tempPath, destPath);
      await fs.unlink(tempPath).catch(() => {});
    }

    const derivatives = await ensurePhotoDerivatives(destPath, stem, photosDir);

    res.json({
      success: true,
      filename,
      path: `/uploads/photos/${filename}`,
      thumb_uri: derivatives.thumbUri,
      view_uri: derivatives.viewUri,
      sha256,
      size_bytes: req.file.size,
      media_type: req.file.mimetype,
      deduplicated
    });
  } catch (error) {
    if (tempPath) await fs.unlink(tempPath).catch(() => {});
    res.status(500).json({ error: error.message });
  }
});

// Serve content-addressed photos with long-lived immutable browser caching
app.use('/uploads/photos', express.static(path.join('uploads', 'photos'), {
  maxAge: '365d',
  immutable: true
}));

// Serve floorplan uploads with revalidateable short-term caching
app.use('/uploads', express.static('uploads', {
  maxAge: '1h'
}));

// Save project
app.post('/api/projects/save', projectLimiter, async (req, res) => {
  try {
    const { projectId, projectName, projectData } = req.body;
    const id = projectId ? validateProjectId(projectId) : randomUUID();
    const filepath = getProjectFilePath(id);
    
    const project = {
      id,
      name: projectName,
      createdAt: projectData.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: projectData
    };

    await writeJsonAtomic(filepath, project);
    const st = await fs.stat(filepath);
    projectMetaCache.set(filepath, {
      mtimeMs: st.mtimeMs,
      summary: {
        id: project.id,
        name: project.name,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      }
    });
    res.json({ success: true, projectId: id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Load project
app.get('/api/projects/:id', projectLimiter, async (req, res) => {
  try {
    const filepath = getProjectFilePath(req.params.id);
    const data = await fs.readFile(filepath, 'utf-8');
    res.json(JSON.parse(data));
  } catch (error) {
    if (error.code === 'ENOENT') {
      res.status(404).json({ error: 'Project not found' });
    } else if (error.message === 'Invalid project ID format' || error.message === 'Invalid project path' || error.message === 'Invalid project ID length') {
      res.status(400).json({ error: 'Invalid project ID' });
    } else {
      res.status(500).json({ error: 'Error loading project' });
    }
  }
});

async function readSidecarSummary(filepath, fallbackLabel) {
  const st = await fs.stat(filepath);
  const cached = sidecarMetaCache.get(filepath);
  if (cached && cached.mtimeMs === st.mtimeMs) {
    return cached;
  }
  const fc = JSON.parse(await fs.readFile(filepath, 'utf-8'));
  const entry = {
    mtimeMs: st.mtimeMs,
    label: fc.collection_label || fallbackLabel,
    count: Array.isArray(fc.features) ? fc.features.length : 0
  };
  sidecarMetaCache.set(filepath, entry);
  return entry;
}

// List available photo collections (As-Built default + named concept sidecars) for a project
app.get('/api/projects/:id/photo-collections', projectLimiter, async (req, res) => {
  try {
    const validatedId = validateProjectId(req.params.id);
    const files = await fs.readdir('projects');
    const defaultFile = `${validatedId}.photos.geojson`;
    const prefix = `${validatedId}.photos.`;
    const suffix = '.geojson';
    const collections = [];

    let defaultMeta = { id: 'default', label: 'As-Built (Default)', count: 0 };
    if (files.includes(defaultFile)) {
      try {
        const meta = await readSidecarSummary(path.join('projects', defaultFile), 'As-Built (Default)');
        defaultMeta = { id: 'default', label: meta.label, count: meta.count };
      } catch {
        // Keep fallback metadata if malformed
      }
    }
    collections.push(defaultMeta);

    const namedFiles = files
      .filter((f) => f !== defaultFile && f.startsWith(prefix) && f.endsWith(suffix))
      .sort();

    const namedCollections = [];
    for (const file of namedFiles) {
      const slug = file.slice(prefix.length, -suffix.length);
      try {
        validateCollectionSlug(slug);
        const meta = await readSidecarSummary(path.join('projects', file), slug);
        namedCollections.push({
          id: slug,
          label: meta.label,
          count: meta.count
        });
      } catch {
        // Skip invalid filenames or unreadable JSON
      }
    }
    namedCollections.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    collections.push(...namedCollections);

    res.json({ projectId: validatedId, collections });
  } catch (error) {
    if (error.message === 'Invalid project ID format' || error.message === 'Invalid project path' || error.message === 'Invalid project ID length') {
      res.status(400).json({ error: 'Invalid project ID' });
    } else {
      res.status(500).json({ error: 'Error listing photo collections' });
    }
  }
});

// Load companion photo sidecar GeoJSON for a project (optional ?collection=<slug>)
app.get('/api/projects/:id/photos', projectLimiter, async (req, res) => {
  try {
    const collection = validateCollectionSlug(req.query.collection);
    const filepath = getProjectPhotosFilePath(req.params.id, collection);
    const data = await fs.readFile(filepath, 'utf-8');
    res.json(JSON.parse(data));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.json({
        type: 'FeatureCollection',
        imdf_sidecar_version: '1.0.0',
        collection_id: req.query.collection || 'default',
        features: []
      });
    } else if (error.message === 'Invalid collection ID') {
      res.status(400).json({ error: 'Invalid collection ID' });
    } else if (error.message === 'Invalid project ID format' || error.message === 'Invalid project path' || error.message === 'Invalid project ID length') {
      res.status(400).json({ error: 'Invalid project ID' });
    } else {
      res.status(500).json({ error: 'Error loading photo sidecar' });
    }
  }
});

// Save companion photo sidecar GeoJSON for a project (optional ?collection=<slug>)
app.post('/api/projects/:id/photos', projectLimiter, async (req, res) => {
  try {
    const collection = validateCollectionSlug(req.query.collection);
    const filepath = getProjectPhotosFilePath(req.params.id, collection);
    const sidecar = req.body;
    if (!sidecar || sidecar.type !== 'FeatureCollection' || !Array.isArray(sidecar.features)) {
      return res.status(400).json({ error: 'Expected a GeoJSON FeatureCollection' });
    }
    await writeJsonAtomic(filepath, sidecar);
    const st = await fs.stat(filepath);
    sidecarMetaCache.set(filepath, {
      mtimeMs: st.mtimeMs,
      label: sidecar.collection_label || collection,
      count: sidecar.features.length
    });
    res.json({ success: true, collection, count: sidecar.features.length });
  } catch (error) {
    if (error.message === 'Invalid collection ID') {
      res.status(400).json({ error: 'Invalid collection ID' });
    } else if (error.message === 'Invalid project ID format' || error.message === 'Invalid project path' || error.message === 'Invalid project ID length') {
      res.status(400).json({ error: 'Invalid project ID' });
    } else {
      res.status(500).json({ error: 'Error saving photo sidecar' });
    }
  }
});

// Load parsed DESIGN.md finish schedule, 60-30-10 swatches, and per-unit architectural notes for a concept collection
app.get('/api/projects/:id/design-system', projectLimiter, async (req, res) => {
  try {
    validateProjectId(req.params.id);
    const collection = validateCollectionSlug(req.query.collection);
    if (collection === 'default') {
      return res.json({ available: false, collection: 'default' });
    }
    const conceptsRoot = await resolveConceptsRoot();
    if (!conceptsRoot) {
      return res.json({ available: false, collection });
    }
    const specPath = path.join(conceptsRoot, 'concepts', 'viewpoint-spec.json');
    const spec = JSON.parse(await fs.readFile(specPath, 'utf-8'));
    const colEntry = (spec.collections || []).find((c) => c.id === collection);
    if (!colEntry || !colEntry.source_dir) {
      return res.json({ available: false, collection });
    }
    const designPath = path.join(conceptsRoot, colEntry.source_dir, 'DESIGN.md');
    if (!(await fileExists(designPath))) {
      return res.json({ available: false, collection });
    }
    const st = await fs.stat(designPath);
    const cached = designSystemCache.get(designPath);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return res.json({ ...cached.parsed, collection });
    }
    const mdText = await fs.readFile(designPath, 'utf-8');
    const parsed = parseDesignMarkdown(mdText, spec.viewpoints || []);
    designSystemCache.set(designPath, { mtimeMs: st.mtimeMs, parsed });
    res.json({ ...parsed, collection });
  } catch (error) {
    if (error.message === 'Invalid collection ID' || error.message === 'Invalid project ID format' || error.message === 'Invalid project ID length') {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Error loading design system' });
    }
  }
});

// List projects (using mtimeMs-keyed summary cache to avoid parsing full project files on warm requests)
app.get('/api/projects', projectLimiter, async (req, res) => {
  try {
    const files = await fs.readdir('projects');
    const jsonFiles = files.filter((f) => f.endsWith('.json')).sort();
    const projects = await Promise.all(
      jsonFiles.map(async (file) => {
        const filepath = path.join('projects', file);
        const st = await fs.stat(filepath);
        const cached = projectMetaCache.get(filepath);
        if (cached && cached.mtimeMs === st.mtimeMs) {
          return cached.summary;
        }
        const project = JSON.parse(await fs.readFile(filepath, 'utf-8'));
        const summary = {
          id: project.id,
          name: project.name,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt
        };
        projectMetaCache.set(filepath, { mtimeMs: st.mtimeMs, summary });
        return summary;
      })
    );
    res.json(projects);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate and download IMDF files
app.post('/api/generate-imdf', projectLimiter, async (req, res) => {
  try {
    const { projectData } = req.body;
    
    // Generate IMDF files
    const imdfFiles = generateIMDFFiles(projectData);
    
    // Create a ZIP file
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename=imdf-export.zip');
    
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.pipe(res);
    
    // Add each IMDF file to the archive
    for (const [filename, content] of Object.entries(imdfFiles)) {
      archive.append(JSON.stringify(content, null, 2), { name: filename });
    }
    
    await archive.finalize();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Import a 16-file IMDF .zip archive into Schema v3 IMDF-canonical projectData
app.post('/api/import-imdf', uploadLimiter, archiveUpload.single('archive'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'No IMDF .zip archive uploaded' });
    }
    const zip = new AdmZip(req.file.buffer);
    const filesMap = {};
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const base = path.basename(entry.entryName);
      if (base === 'manifest.json' || base.endsWith('.geojson')) {
        const raw = entry.getData().toString('utf8');
        filesMap[base] = JSON.parse(raw);
      }
    }
    if (!filesMap['manifest.json'] && !filesMap['unit.geojson'] && !filesMap['level.geojson']) {
      return res.status(400).json({ error: 'Archive does not contain IMDF manifest.json or .geojson collections' });
    }
    const projectData = parseIMDFFiles(filesMap);
    // Re-attach levelId onto amenities whose unitIds match an imported unit
    const unitLevelMap = new Map((projectData.units || []).map((u) => [u.id, u.levelId]));
    for (const a of projectData.amenities || []) {
      if (!a.levelId && Array.isArray(a.unitIds) && a.unitIds.length > 0) {
        a.levelId = unitLevelMap.get(a.unitIds[0]) || (projectData.levels[0]?.id ?? null);
      } else if (!a.levelId && projectData.levels[0]) {
        a.levelId = projectData.levels[0].id;
      }
    }
    res.json({ success: true, projectData });
  } catch (error) {
    res.status(400).json({ error: `Failed to parse IMDF archive: ${error.message}` });
  }
});

// Error-handling middleware — ensure API errors return JSON, never an HTML error
// page (an HTML body is what caused the "JSON.parse: unexpected character" upload
// failures reported in issue #4).
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  // Multer surfaces file-size violations with this code; its filter rejects bad types.
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File too large. Maximum size is 50MB.' });
  }
  console.error('Request error:', err.message);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// Start server only when executed directly (allows unit testing route helpers)
if (require.main === module) {
  ensureDirectories().then(() => {
    app.listen(PORT, () => {
      console.log(`IMDF Builder server running on http://localhost:${PORT}`);
    });
  });
}

module.exports = {
  app,
  validateProjectId,
  validateCollectionSlug,
  getProjectFilePath,
  getProjectPhotosFilePath,
  parseDesignMarkdown
};
