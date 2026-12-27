const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const { randomUUID, createHash } = require('crypto');
const archiver = require('archiver');
const rateLimit = require('express-rate-limit');
const { version } = require('./package.json');
const { generateIMDFFiles } = require('./imdf');

const app = express();
const PORT = process.env.PORT || 3000;

// Rate limiters
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // Limit each IP to 20 upload requests per windowMs
  message: 'Too many upload requests, please try again later.'
});

const projectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 project requests per windowMs
  message: 'Too many requests, please try again later.'
});

// Middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static('public'));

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

// Separate multer for room/viewpoint photos (content-hashed for deduplication)
const photoUpload = multer({
  storage: multer.memoryStorage(),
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

// Upload a room/viewpoint photo with SHA-256 deduplication
app.post('/api/upload-photo', uploadLimiter, photoUpload.single('photo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No photo uploaded' });
    }
    const sha256 = createHash('sha256').update(req.file.buffer).digest('hex');
    const extMap = { 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/webp': '.webp' };
    const ext = extMap[req.file.mimetype] || '.jpeg';
    const filename = `${sha256.slice(0, 16)}${ext}`;
    const destPath = path.join('uploads', 'photos', filename);

    let deduplicated = false;
    try {
      await fs.access(destPath);
      deduplicated = true;
    } catch {
      await fs.writeFile(destPath, req.file.buffer);
    }

    res.json({
      success: true,
      filename,
      path: `/uploads/photos/${filename}`,
      sha256,
      size_bytes: req.file.size,
      media_type: req.file.mimetype,
      deduplicated
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Serve uploaded files
app.use('/uploads', express.static('uploads'));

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

    await fs.writeFile(filepath, JSON.stringify(project, null, 2));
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

// List available photo collections (As-Built default + named concept sidecars) for a project
app.get('/api/projects/:id/photo-collections', projectLimiter, async (req, res) => {
  try {
    const validatedId = validateProjectId(req.params.id);
    const files = await fs.readdir('projects');
    const defaultFile = `${validatedId}.photos.geojson`;
    const prefix = `${validatedId}.photos.`;
    const suffix = '.geojson';
    const collections = [];

    // Always expose 'default' first so projects can view/create their primary As-Built sidecar
    let defaultMeta = { id: 'default', label: 'As-Built (Default)', count: 0 };
    if (files.includes(defaultFile)) {
      try {
        const fc = JSON.parse(await fs.readFile(path.join('projects', defaultFile), 'utf-8'));
        defaultMeta = {
          id: 'default',
          label: fc.collection_label || 'As-Built (Default)',
          count: Array.isArray(fc.features) ? fc.features.length : 0
        };
      } catch {
        // Keep fallback metadata if malformed
      }
    }
    collections.push(defaultMeta);

    const namedFiles = files
      .filter((f) => f !== defaultFile && f.startsWith(prefix) && f.endsWith(suffix))
      .sort();

    for (const file of namedFiles) {
      const slug = file.slice(prefix.length, -suffix.length);
      try {
        validateCollectionSlug(slug);
        const fc = JSON.parse(await fs.readFile(path.join('projects', file), 'utf-8'));
        collections.push({
          id: slug,
          label: fc.collection_label || slug,
          count: Array.isArray(fc.features) ? fc.features.length : 0
        });
      } catch {
        // Skip invalid filenames or unreadable JSON
      }
    }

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
    await fs.writeFile(filepath, JSON.stringify(sidecar, null, 2) + '\n');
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

// List projects
app.get('/api/projects', projectLimiter, async (req, res) => {
  try {
    const files = await fs.readdir('projects');
    const projects = [];
    
    for (const file of files) {
      if (file.endsWith('.json')) {
        const data = await fs.readFile(path.join('projects', file), 'utf-8');
        const project = JSON.parse(data);
        projects.push({
          id: project.id,
          name: project.name,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt
        });
      }
    }
    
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
  getProjectPhotosFilePath
};
