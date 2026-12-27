// IMDF Builder Application

class IMDFBuilder {
    constructor() {
        this.canvas = null;
        this.currentTool = 'select';
        this.currentLevel = null;
        this.levels = [];
        this.units = [];
        this.amenities = [];
        this.fixtures = [];
        this.openings = [];
        this.photos = [];
        this.venueId = this.generateUUID();
        this.venueName = '';
        this.venueCategory = 'businesscampus';
        this.buildingId = this.generateUUID();
        this.buildingCategory = 'unspecified';
        this.addressId = null;
        this.createdAt = null;
        this.selectedObject = null;
        this.projectId = null;
        this.floorplanImage = null;
        this.photoManager = (typeof PhotoViewpointManager !== 'undefined')
            ? new PhotoViewpointManager(this)
            : null;

        // Georeferencing — canvas pixels to WGS84 (see public/js/geo.js)
        this.geo = new Georeference({});
        this.calibrationPoints = [];

        // Multi-page PDF floor plans: the uploaded document, plus the page each
        // level was traced from.
        this.pdfSource = null;      // { path, pageCount }
        this.pendingPageChoice = null;

        // Polygon drawing state
        this.polyPoints = [];       // vertices collected so far
        this.polyLines = [];        // preview line objects on canvas
        this.polyDots = [];         // vertex dot objects on canvas
        this.previewLine = null;    // rubber-band line tracking mouse

        // Polygon vertex editing
        this.vertexHandles = null;  // array of handle circles for selected polygon

        // Edge-snapping state (O(1) precomputed nearest-edge lookup field)
        this.snapEnabled = true;
        this.snapRadius = 12;       // screen pixels
        this.snapCanvas = null;     // one-time pixel extraction canvas
        this.snapCtx = null;
        this.snapField = null;      // { width, height, sampleScaleX, sampleScaleY, nearestX, nearestY }
        this._snapWorker = null;
        this._snapJobSeq = 0;

        // LRU caches for decoded floorplan assets & PDF documents
        this.floorplanAssetCache = new Map(); // `${url}#${page}` -> { img, snapField }
        this.pdfDocCache = new Map();         // pdfUrl -> PDFDocumentProxy
        this._resizeRaf = 0;

        // Undo / Redo snapshot command stack (max 50 canonical v3 states)
        this.historyStack = [];
        this.redoStack = [];
        this._restoringHistory = false;

        this.init();
    }

    init() {
        this.initPdfJs();
        this.initCanvas();
        this.attachEventListeners();
        this.initGeoControls();
        if (this.photoManager) this.photoManager.initUI();
        this.updateCounts();
        this.initTheme();
        this.loadVersion();
        this.resetHistory();
    }

    async loadVersion() {
        try {
            const res = await fetch('/api/version');
            const { version } = await res.json();
            const el = document.getElementById('appVersion');
            if (el && version) el.textContent = `v${version}`;
        } catch {
            // Non-fatal: leave the placeholder if the version can't be fetched.
        }
    }

    initTheme() {
        // The inline head script already set data-theme; mirror it into the UI and
        // wire the toggle. Falls back to OS preference when nothing is stored.
        const saved = localStorage.getItem('imdf-theme');
        const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        this.applyTheme(saved || (prefersDark ? 'dark' : 'light'));

        const toggle = document.getElementById('themeToggle');
        if (toggle) {
            toggle.addEventListener('click', () => {
                const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
                localStorage.setItem('imdf-theme', next);
                this.applyTheme(next);
            });
        }
    }

    applyTheme(theme) {
        const isDark = theme === 'dark';
        document.documentElement.setAttribute('data-theme', theme);

        const icon = document.querySelector('.theme-toggle-icon');
        const label = document.querySelector('.theme-toggle-label');
        if (icon) icon.textContent = isDark ? '☀' : '☾';
        if (label) label.textContent = isDark ? 'Light' : 'Dark';

        // Keep the Fabric drawing surface in sync with the theme.
        if (this.canvas) {
            this.canvas.backgroundColor = isDark ? '#1e1e1e' : '#ffffff';
            this.canvas.renderAll();
        }
    }

    initPdfJs() {
        // pdf.js is lazy-loaded on first .pdf upload/restore via ensurePdfJs()
        this._pdfJsPromise = null;
        if (typeof window !== 'undefined' && window.pdfjsLib) {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/lib/pdf.worker.min.js';
        }
    }

    async ensurePdfJs() {
        if (typeof window !== 'undefined' && window.pdfjsLib) {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/lib/pdf.worker.min.js';
            return window.pdfjsLib;
        }
        if (this._pdfJsPromise) return this._pdfJsPromise;
        this._pdfJsPromise = new Promise((resolve, reject) => {
            if (typeof document === 'undefined' || !document.head) {
                reject(new Error('PDF support unavailable in headless context'));
                return;
            }
            const script = document.createElement('script');
            script.src = '/lib/pdf.min.js';
            script.async = true;
            script.onload = () => {
                if (window.pdfjsLib) {
                    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/lib/pdf.worker.min.js';
                    resolve(window.pdfjsLib);
                } else {
                    reject(new Error('PDF library loaded without pdfjsLib global'));
                }
            };
            script.onerror = () => {
                this._pdfJsPromise = null;
                reject(new Error('Failed to load /lib/pdf.min.js'));
            };
            document.head.appendChild(script);
        });
        return this._pdfJsPromise;
    }

    initCanvas() {
        const canvasElement = document.getElementById('mainCanvas');
        const container = canvasElement.parentElement;

        // Set canvas size to fill container
        canvasElement.width = container.clientWidth;
        canvasElement.height = container.clientHeight;

        this.canvas = new fabric.Canvas('mainCanvas', {
            backgroundColor: '#ffffff',
            selection: true
        });

        // Handle window resize — coalesce via requestAnimationFrame and update camera only
        window.addEventListener('resize', () => {
            if (this._resizeRaf) return;
            const schedule = typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame
                : (fn) => setTimeout(fn, 0);
            this._resizeRaf = schedule(() => {
                this._resizeRaf = 0;
                const container = canvasElement.parentElement;
                if (!container) return;
                this.canvas.setDimensions({
                    width: container.clientWidth,
                    height: container.clientHeight
                });
                this.fitFloorplanViewport();
                this.requestRender();
            });
        });

        // Canvas event handlers
        this.canvas.on('selection:created', (e) => this.handleSelection(e));
        this.canvas.on('selection:updated', (e) => this.handleSelection(e));
        this.canvas.on('selection:cleared', () => this.clearSelection());
        this.canvas.on('mouse:down', (e) => this.handleCanvasClick(e));
        this.canvas.on('mouse:move', (e) => this.handleCanvasMove(e));
        this.canvas.on('mouse:dblclick', (e) => this.handleCanvasDblClick(e));

        // ── Panning (ALT + drag) and zoom (mouse wheel) ──────────────
        let isPanning = false;
        let lastPosX = 0;
        let lastPosY = 0;

        this.canvas.on('mouse:down', (opt) => {
            if (opt.e.altKey) {
                isPanning = true;
                lastPosX = opt.e.clientX;
                lastPosY = opt.e.clientY;
                this.canvas.selection = false;
            }
        });

        this.canvas.on('mouse:move', (opt) => {
            if (!isPanning) return;

            const e = opt.e;
            const vpt = this.canvas.viewportTransform;

            vpt[4] += e.clientX - lastPosX;
            vpt[5] += e.clientY - lastPosY;

            this.canvas.requestRenderAll();

            lastPosX = e.clientX;
            lastPosY = e.clientY;
        });

        this.canvas.on('mouse:up', () => {
            if (!isPanning) return;
            isPanning = false;
            // Restore rubber-band selection, which panning disabled
            this.canvas.selection = this.currentTool === 'select';
        });

        // Zoom to cursor with the mouse wheel
        this.canvas.on('mouse:wheel', (opt) => {
            const delta = opt.e.deltaY;

            let zoom = this.canvas.getZoom();

            zoom *= Math.pow(0.999, delta);

            if (zoom > 10) zoom = 10;
            if (zoom < 0.1) zoom = 0.1;

            this.canvas.zoomToPoint(
                {
                    x: opt.e.offsetX,
                    y: opt.e.offsetY
                },
                zoom
            );
            if (this.vertexHandles) {

                const radius = Math.max(2, 6 / zoom);

                this.vertexHandles.forEach(handle => {
                    handle.set({
                        radius: radius,
                        strokeWidth: Math.max(1, 2 / zoom)
                    });
                });

            }

            opt.e.preventDefault();
            opt.e.stopPropagation();
        });

        window.addEventListener('keydown', (e) => {
            // Never hijack keys while the user is typing into a form field
            const t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

            if ((e.metaKey || e.ctrlKey) && !e.altKey) {
                const k = e.key.toLowerCase();
                if (k === 'z') {
                    e.preventDefault();
                    if (e.shiftKey) this.redo();
                    else this.undo();
                    return;
                }
                if (k === 'y') {
                    e.preventDefault();
                    this.redo();
                    return;
                }
            }

            if (e.key === 'Delete' || e.key === 'Backspace') this.deleteSelected();
            if (e.key === 'Escape') this.cancelPolygon();
        });

        // When a polygon vertex handle or photo cone heading handle moves, update live
        this.canvas.on('object:moving', (e) => {
            const obj = e.target;
            if (!obj) return;
            if (obj._vertexHandle) {
                this.updatePolygonVertex(obj, !!(e.e && e.e.shiftKey));
            } else if (obj._photoHeadingHandle && this.photoManager) {
                this.photoManager.updateHeadingFromHandle(obj);
            } else if (obj.imdfData && obj.imdfData.type === 'photo' && this.photoManager && this.photoManager.headingHandle) {
                this.photoManager.showHeadingHandle(obj.imdfData);
            }
        });

        this.canvas.on('object:modified', () => {
            if (!this._restoringHistory) {
                this.pushHistory('transform');
                if (this.selectedObject && this.selectedObject.imdfData && this.selectedObject.imdfData.type === 'unit') {
                    this.showProperties(this.selectedObject.imdfData);
                }
            }
        });
    }

    attachEventListeners() {
        // Project controls
        document.getElementById('newProjectBtn').addEventListener('click', () => this.newProject());
        document.getElementById('saveProjectBtn').addEventListener('click', () => this.saveProject());
        document.getElementById('loadProjectBtn').addEventListener('click', () => this.showLoadProjectModal());
        const importImdfBtn = document.getElementById('importImdfBtn');
        const importImdfInput = document.getElementById('importImdfInput');
        if (importImdfBtn && importImdfInput) {
            importImdfBtn.addEventListener('click', () => importImdfInput.click());
            importImdfInput.addEventListener('change', (e) => this.handleImportImdfFile(e));
        }

        // Upload floor plan
        document.getElementById('uploadBtn').addEventListener('click', () => this.uploadFloorplan());

        // Level management
        document.getElementById('addLevelBtn').addEventListener('click', () => this.addLevel());

        // Tool selection
        document.querySelectorAll('.btn-tool').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const tool = e.currentTarget.dataset.tool;
                this.setTool(tool);
            });
        });

        // Delete selected
        document.getElementById('deleteBtn').addEventListener('click', () => this.deleteSelected());

        // Canvas controls
        const undoBtn = document.getElementById('undoBtn');
        const redoBtn = document.getElementById('redoBtn');
        if (undoBtn) undoBtn.addEventListener('click', () => this.undo());
        if (redoBtn) redoBtn.addEventListener('click', () => this.redo());
        document.getElementById('zoomInBtn').addEventListener('click', () => this.zoomIn());
        document.getElementById('zoomOutBtn').addEventListener('click', () => this.zoomOut());
        document.getElementById('resetViewBtn').addEventListener('click', () => this.resetView());

        // Export
        document.getElementById('exportBtn').addEventListener('click', () => this.exportIMDF());

        // Snap toggle
        const snapToggle = document.getElementById('snapToggle');
        if (snapToggle) {
            snapToggle.addEventListener('change', (e) => {
                this.snapEnabled = e.target.checked;
                this.showToast(`Edge snapping ${this.snapEnabled ? 'on' : 'off'}`, 'info');
            });
        }

        // Georeferencing controls
        ['venueCoords', 'geoScale', 'geoRotation'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.addEventListener('change', () => {
                this.syncGeoFromInputs();
                this.updateGeoReadout();
            });
        });

        const calibrateBtn = document.getElementById('calibrateScaleBtn');
        if (calibrateBtn) calibrateBtn.addEventListener('click', () => this.startCalibration());

        const anchorBtn = document.getElementById('setAnchorBtn');
        if (anchorBtn) anchorBtn.addEventListener('click', () => this.startAnchorPick());

        // Modal close buttons
        document.querySelectorAll('.close').forEach(btn => {
            btn.addEventListener('click', () => {
                const modal = btn.closest('.modal');
                if (modal) modal.style.display = 'none';
            });
        });
    }

    setTool(tool) {
        // Cancel any in-progress polygon draw when switching tools
        if (this.polyPoints.length > 0) this.cancelPolygon();

        this.currentTool = tool;
        document.querySelectorAll('.btn-tool').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tool === tool);
        });

        if (tool === 'select') {
            this.canvas.selection = true;
            this.canvas.isDrawingMode = false;
            this.hideDrawingHint();
        } else {
            this.canvas.selection = false;
            this.canvas.isDrawingMode = false;
            if (tool === 'unit') {
                this.showDrawingHint('Click to place vertices — double-click or click near start to close the polygon. Esc to cancel.');
            } else if (tool === 'photo') {
                this.showDrawingHint('Click anywhere on the floor plan to place the uploaded photo pin.');
            } else {
                this.hideDrawingHint();
            }
        }

        this.updateCanvasInfo(`Tool: ${tool}`);
    }

    showDrawingHint(msg) {
        const el = document.getElementById('drawingHint');
        if (el) { el.textContent = msg; el.style.display = 'block'; }
    }

    hideDrawingHint() {
        const el = document.getElementById('drawingHint');
        if (el) el.style.display = 'none';
    }

    handleCanvasClick(event) {
        if (!event.pointer) return;
        if (event.e.altKey) return; // panning

        // Georeferencing tools come first: they work before any level exists and
        // must still fire when the click lands on an existing shape.
        if (this.currentTool === 'calibrate' || this.currentTool === 'anchor') {
            const p = this.canvas.getPointer(event.e);
            if (this.currentTool === 'calibrate') this.handleCalibrationClick(p);
            else this.handleAnchorClick(p);
            return;
        }

        if (this.currentTool === 'photo') {
            const p = this.canvas.getPointer(event.e);
            if (this.photoManager) this.photoManager.placePhotoAtCanvasPoint(p.x, p.y);
            return;
        }

        if (this.currentTool === 'select') return;
        if (event.target) return; // clicking an existing object
        if (event.target && event.target._vertexHandle) return;

        if (!this.currentLevel) {
            this.showToast('Please add and select a level first', 'error');
            return;
        }

        const raw = this.canvas.getPointer(event.e);
        const anchorPt = (this.currentTool === 'unit' && this.polyPoints.length > 0)
            ? this.polyPoints[this.polyPoints.length - 1]
            : null;
        const pointer = this.resolveDrawPoint(raw, anchorPt, !!(event.e && event.e.shiftKey));

        switch (this.currentTool) {
            case 'unit':
                this.handlePolygonClick(pointer);
                break;
            case 'unit-rect':
                this.placeRectUnit(pointer);
                break;
            case 'amenity':
                this.placeAmenity(pointer);
                break;
            case 'fixture':
                this.placeFixture(pointer);
                break;
            case 'opening':
                this.placeOpening(pointer);
                break;
        }
    }

    handleCanvasMove(event) {
        const raw = this.canvas.getPointer(event.e);
        const anchorPt = (this.currentTool === 'unit' && this.polyPoints.length > 0)
            ? this.polyPoints[this.polyPoints.length - 1]
            : null;
        const pos = this.resolveDrawPoint(raw, anchorPt, !!(event.e && event.e.shiftKey));

        // Show snap cursor dot
        this.updateSnapCursor(pos, raw !== pos || this.polyPoints.length > 0);

        // Update rubber-band preview line + live metric segment HUD while drawing polygon
        if (this.currentTool === 'unit' && this.polyPoints.length > 0) {
            const last = this.polyPoints[this.polyPoints.length - 1];
            if (this.previewLine) {
                this.previewLine.set({ x1: last.x, y1: last.y, x2: pos.x, y2: pos.y });
            } else {
                this.previewLine = new fabric.Line([last.x, last.y, pos.x, pos.y], {
                    stroke: '#ff5c00',
                    strokeWidth: 1.5,
                    strokeDashArray: [4, 4],
                    selectable: false,
                    evented: false,
                    excludeFromExport: true
                });
                this.canvas.add(this.previewLine);
            }
            if (this.geo) {
                const segMetres = Math.hypot(pos.x - last.x, pos.y - last.y) * (this.geo.metresPerPixel || 0.05);
                this.updateCanvasInfo(`Tool: unit · Segment: ${segMetres.toFixed(2)} m${event.e && event.e.shiftKey ? ' (45° lock)' : ''}`);
            }
            this.requestRender();
        }
    }

    requestRender() {
        if (!this.canvas) return;
        if (typeof this.canvas.requestRenderAll === 'function') {
            this.canvas.requestRenderAll();
        } else if (typeof this.canvas.renderAll === 'function') {
            this.canvas.renderAll();
        }
    }

    handleCanvasDblClick(event) {
        if (this.currentTool === 'unit' && this.polyPoints.length >= 3) {
            this.closePolygon();
            return;
        }
        if (this.currentTool === 'select' && event && event.target && event.target.imdfData &&
            event.target.imdfData.type === 'photo' && this.photoManager) {
            this.photoManager.openLightboxById(event.target.imdfData.id);
        }
    }

    updateSnapCursor(snapped, show) {
        const el = document.getElementById('snapCursor');
        if (!el) return;
        if (!show) { el.style.display = 'none'; return; }
        // Convert canvas coords back to DOM coords
        const vpt = this.canvas.viewportTransform;
        const point = fabric.util.transformPoint(
            new fabric.Point(snapped.x, snapped.y),
            this.canvas.viewportTransform
        );

        el.style.left = point.x + 'px';
        el.style.top = point.y + 'px';
        el.style.display = 'block';
    }

    // ── Polygon drawing ───────────────────────────────────────────

    handlePolygonClick(pointer) {
        const CLOSE_RADIUS = 14; // px — click near first vertex to close

        // Check if clicking near the first vertex to close the polygon
        if (this.polyPoints.length >= 3) {
            const first = this.polyPoints[0];
            const dx = pointer.x - first.x;
            const dy = pointer.y - first.y;
            if (Math.sqrt(dx * dx + dy * dy) < CLOSE_RADIUS) {
                this.closePolygon();
                return;
            }
        }

        // Add the vertex
        this.polyPoints.push({ x: pointer.x, y: pointer.y });

        // Draw a vertex dot
        const dot = new fabric.Circle({
            left: pointer.x,
            top: pointer.y,
            radius: Math.max(2, 6 / this.canvas.getZoom()),
            fill: this.polyPoints.length === 1 ? '#28a745' : '#ff5c00',
            stroke: '#fff',
            strokeWidth: 1.5,
            originX: 'center',
            originY: 'center',
            selectable: false,
            evented: false,
            excludeFromExport: true
        });
        this.canvas.add(dot);
        this.polyDots.push(dot);

        // Draw an edge from the previous vertex
        if (this.polyPoints.length > 1) {
            const prev = this.polyPoints[this.polyPoints.length - 2];
            const line = new fabric.Line([prev.x, prev.y, pointer.x, pointer.y], {
                stroke: '#ff5c00',
                strokeWidth: 1.5,
                selectable: false,
                evented: false,
                excludeFromExport: true
            });
            this.canvas.add(line);
            this.polyLines.push(line);
        }

        // Remove preview line so it gets recreated from the new last point
        if (this.previewLine) {
            this.canvas.remove(this.previewLine);
            this.previewLine = null;
        }

        const n = this.polyPoints.length;
        this.showDrawingHint(
            n === 1
                ? 'First vertex placed — keep clicking to add more. Double-click or click ● to close.'
                : `${n} vertices — double-click or click the green dot to close the polygon. Esc to cancel.`
        );
        this.canvas.renderAll();
    }

    closePolygon() {
        if (this.polyPoints.length < 3) return;

        // Clean up preview geometry
        this.cancelPolygonPreview();

        // Build Fabric polygon from the collected points (enable bitmap caching while idle)
        const points = this.polyPoints.map(p => ({ x: p.x, y: p.y }));
        const poly = new fabric.Polygon(points, {
            fill: 'rgba(0, 120, 212, 0.3)',
            stroke: '#0078d4',
            strokeWidth: 2,
            selectable: true,
            evented: true,
            objectCaching: true
        });

        const unit = {
            id: this.generateUUID(),
            type: 'unit',
            name: `Unit ${this.units.length + 1}`,
            category: 'room',
            restriction: 'restricted',
            exchangeId: '',
            levelId: this.currentLevel.id,
            fabricObject: poly
        };

        poly.imdfData = unit;
        this.units.push(unit);
        this.canvas.add(poly);
        this.canvas.setActiveObject(poly);
        this.updateCounts();
        this.polyPoints = [];
        this.showDrawingHint('Click to place vertices — double-click or click near start to close the polygon. Esc to cancel.');
        this.pushHistory('add-polygon-unit');
        this.requestRender();
    }

    cancelPolygon() {
        if (this.polyPoints.length === 0) return;
        this.cancelPolygonPreview();
        this.polyPoints = [];
    }

    cancelPolygonPreview() {
        // Remove all temporary preview objects from canvas
        [...this.polyLines, ...this.polyDots].forEach(o => this.canvas.remove(o));
        if (this.previewLine) this.canvas.remove(this.previewLine);
        this.polyLines = [];
        this.polyDots = [];
        this.previewLine = null;
        this.canvas.renderAll();
    }

    // ── Edge snapping (O(1) precomputed nearest-edge lookup field) ────

    _getSnapFieldApi() {
        if (typeof SnapField !== 'undefined' && SnapField) return SnapField;
        if (typeof window !== 'undefined' && window.SnapField) return window.SnapField;
        return null;
    }

    // Build the nearest-edge lookup field ONCE when a floor plan loads.
    // Extracts ImageData a single time (capped at 1600 px max dimension) and
    // computes the exact 2D Euclidean nearest dark pixel table in a Web Worker
    // (or synchronously in headless Node VM tests), eliminating all per-mousemove
    // GPU->CPU getImageData() readbacks.
    async buildSnapCanvasAsync() {
        const bg = this.canvas && this.canvas.backgroundImage;
        if (!bg) {
            this.snapCanvas = null;
            this.snapCtx = null;
            this.snapField = null;
            return null;
        }

        try {
            const el = bg._originalElement || (bg.getElement && bg.getElement());
            if (!el) {
                this.snapField = null;
                return null;
            }

            const natW = el.naturalWidth || el.width || bg.width || 800;
            const natH = el.naturalHeight || el.height || bg.height || 600;
            const maxDim = 1600;
            const ratio = Math.min(1, maxDim / Math.max(natW, natH));
            const w = Math.max(1, Math.round(natW * ratio));
            const h = Math.max(1, Math.round(natH * ratio));

            const tmp = document.createElement('canvas');
            tmp.width = w;
            tmp.height = h;
            const ctx = tmp.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(el, 0, 0, w, h);
            const imgData = ctx.getImageData(0, 0, w, h);

            // Release 2D context reference so mousemove never touches GPU readback
            this.snapCanvas = null;
            this.snapCtx = null;

            const sampleScaleX = w / natW;
            const sampleScaleY = h / natH;
            const maxRadiusPx = Math.ceil(64 * Math.max(sampleScaleX, sampleScaleY));

            if (typeof Worker !== 'undefined') {
                if (!this._snapWorker) {
                    this._snapWorker = new Worker('/js/snap-worker.js');
                }
                const jobId = ++this._snapJobSeq;
                const copyBuf = imgData.data.slice().buffer;
                const field = await new Promise((resolve) => {
                    const onMsg = (ev) => {
                        if (!ev.data || ev.data.jobId !== jobId) return;
                        this._snapWorker.removeEventListener('message', onMsg);
                        resolve({
                            width: ev.data.width,
                            height: ev.data.height,
                            sampleScaleX,
                            sampleScaleY,
                            nearestX: new Int16Array(ev.data.nearestXBuffer),
                            nearestY: new Int16Array(ev.data.nearestYBuffer)
                        });
                    };
                    this._snapWorker.addEventListener('message', onMsg);
                    this._snapWorker.postMessage(
                        { type: 'build', jobId, width: w, height: h, maxRadiusPx, rgbaBuffer: copyBuf },
                        [copyBuf]
                    );
                });
                this.snapField = field;
                return field;
            }

            const api = this._getSnapFieldApi();
            if (api && typeof api.computeNearestEdgeField === 'function') {
                const raw = api.computeNearestEdgeField(imgData.data, w, h, maxRadiusPx, 0.45);
                this.snapField = {
                    width: raw.width,
                    height: raw.height,
                    sampleScaleX,
                    sampleScaleY,
                    nearestX: raw.nearestX,
                    nearestY: raw.nearestY
                };
                return this.snapField;
            }
        } catch {
            this.snapCanvas = null;
            this.snapCtx = null;
            this.snapField = null;
        }
        return null;
    }

    // Synchronous entry point preserved for unit tests and legacy callers
    buildSnapCanvas() {
        const bg = this.canvas && this.canvas.backgroundImage;
        if (!bg) {
            this.snapCanvas = null;
            this.snapCtx = null;
            this.snapField = null;
            return;
        }
        if (typeof Worker === 'undefined') {
            try {
                const el = bg._originalElement || (bg.getElement && bg.getElement()) || bg;
                const natW = el.naturalWidth || el.width || bg.width || 800;
                const natH = el.naturalHeight || el.height || bg.height || 600;
                const tmp = document.createElement('canvas');
                tmp.width = natW;
                tmp.height = natH;
                const ctx = tmp.getContext('2d', { willReadFrequently: true });
                if (ctx && typeof ctx.getImageData === 'function') {
                    ctx.drawImage(el, 0, 0, natW, natH);
                    const imgData = ctx.getImageData(0, 0, natW, natH);
                    const api = this._getSnapFieldApi();
                    if (api) {
                        const raw = api.computeNearestEdgeField(imgData.data, natW, natH, 64, 0.45);
                        this.snapField = {
                            width: raw.width,
                            height: raw.height,
                            sampleScaleX: 1,
                            sampleScaleY: 1,
                            nearestX: raw.nearestX,
                            nearestY: raw.nearestY
                        };
                    }
                }
                this.snapCanvas = null;
                this.snapCtx = null;
            } catch {
                this.snapField = null;
            }
            return;
        }
        this.buildSnapCanvasAsync();
    }

    // O(1) lookup in the precomputed nearest-edge typed array (zero getImageData calls).
    snapToEdge(pt) {
        if (!this.snapEnabled || !this.snapField || !this.canvas.backgroundImage) return pt;

        const bg = this.canvas.backgroundImage;
        const bgScaleX = bg.scaleX || 1;
        const bgScaleY = bg.scaleY || 1;
        const bgLeft = bg.left || 0;
        const bgTop = bg.top || 0;
        const bgW = (bg._originalElement ? (bg._originalElement.naturalWidth || bg.width) : bg.width) || 1;
        const bgH = (bg._originalElement ? (bg._originalElement.naturalHeight || bg.height) : bg.height) || 1;
        const bgOriginX = bg.originX === 'center' ? bgLeft - (bgW * bgScaleX) / 2 : bgLeft;
        const bgOriginY = bg.originY === 'center' ? bgTop - (bgH * bgScaleY) / 2 : bgTop;

        const field = this.snapField;
        const fx = ((pt.x - bgOriginX) / bgScaleX) * field.sampleScaleX;
        const fy = ((pt.y - bgOriginY) / bgScaleY) * field.sampleScaleY;
        const ix = Math.round(fx);
        const iy = Math.round(fy);

        if (ix < 0 || iy < 0 || ix >= field.width || iy >= field.height) return pt;

        const idx = iy * field.width + ix;
        const nx = field.nearestX[idx];
        const ny = field.nearestY[idx];
        if (nx < 0 || ny < 0) return pt;

        const worldX = bgOriginX + (nx / field.sampleScaleX) * bgScaleX;
        const worldY = bgOriginY + (ny / field.sampleScaleY) * bgScaleY;

        const zoom = (this.canvas && typeof this.canvas.getZoom === 'function' ? this.canvas.getZoom() : 1) || 1;
        const worldRadius = this.snapRadius / zoom;
        const dx = worldX - pt.x;
        const dy = worldY - pt.y;
        if (dx * dx + dy * dy > worldRadius * worldRadius) return pt;

        return { x: worldX, y: worldY };
    }

    // Snap first to existing active-level room vertices and wall edges (preventing
    // sliver gaps and overlapping units), then fall back to O(1) raster edge snap.
    snapToTopology(pt, excludeObj = null) {
        if (!this.snapEnabled) return null;
        const zoom = (this.canvas && typeof this.canvas.getZoom === 'function' ? this.canvas.getZoom() : 1) || 1;
        const vertTol = 10 / zoom;
        const edgeTol = 8 / zoom;
        const vertTolSq = vertTol * vertTol;
        const edgeTolSq = edgeTol * edgeTol;

        const levelId = this.currentLevel && this.currentLevel.id;
        let bestVert = null;
        let bestVertDistSq = vertTolSq;
        let bestEdgePt = null;
        let bestEdgeDistSq = edgeTolSq;

        for (const u of this.units) {
            if (!u.fabricObject || u.fabricObject === excludeObj) continue;
            if (levelId && u.levelId && u.levelId !== levelId) continue;
            const pts = u.fabricObject.type === 'polygon'
                ? this.polygonCanvasPoints(u.fabricObject)
                : this.rectCanvasPoints(u.fabricObject);
            if (!pts || pts.length < 3) continue;

            for (let i = 0; i < pts.length; i++) {
                const v = pts[i];
                const d2 = (v.x - pt.x) ** 2 + (v.y - pt.y) ** 2;
                if (d2 <= bestVertDistSq) {
                    bestVertDistSq = d2;
                    bestVert = { x: v.x, y: v.y };
                }

                const next = pts[(i + 1) % pts.length];
                const vx = next.x - v.x;
                const vy = next.y - v.y;
                const lenSq = vx * vx + vy * vy;
                if (lenSq < 1e-9) continue;
                let t = ((pt.x - v.x) * vx + (pt.y - v.y) * vy) / lenSq;
                t = Math.max(0, Math.min(1, t));
                const projX = v.x + t * vx;
                const projY = v.y + t * vy;
                const ed2 = (projX - pt.x) ** 2 + (projY - pt.y) ** 2;
                if (ed2 <= bestEdgeDistSq) {
                    bestEdgeDistSq = ed2;
                    bestEdgePt = { x: projX, y: projY };
                }
            }
        }

        return bestVert || bestEdgePt;
    }

    resolveDrawPoint(rawPt, anchorPt = null, shiftKey = false, excludeObj = null) {
        let candidate = rawPt;
        if (shiftKey && anchorPt) {
            const dx = rawPt.x - anchorPt.x;
            const dy = rawPt.y - anchorPt.y;
            const dist = Math.hypot(dx, dy);
            if (dist > 1e-6) {
                const step = Math.PI / 4; // 45-degree increments
                const snappedAngle = Math.round(Math.atan2(dy, dx) / step) * step;
                candidate = {
                    x: anchorPt.x + dist * Math.cos(snappedAngle),
                    y: anchorPt.y + dist * Math.sin(snappedAngle)
                };
            }
        }
        if (!this.snapEnabled) return candidate;
        const topo = this.snapToTopology(candidate, excludeObj);
        if (topo) return topo;
        return this.snapToEdge(candidate);
    }

    computeUnitMetrics(obj) {
        if (!obj || !this.geo) return null;
        const pts = obj.type === 'polygon'
            ? this.polygonCanvasPoints(obj)
            : this.rectCanvasPoints(obj);
        if (!pts || pts.length < 3) return null;

        const local = pts.map((p) => this.geo.toLocalMetres(p.x, p.y));
        let area2 = 0;
        let perimeterM = 0;
        for (let i = 0; i < local.length; i++) {
            const a = local[i];
            const b = local[(i + 1) % local.length];
            area2 += a.east * b.north - b.east * a.north;
            perimeterM += Math.hypot(b.east - a.east, b.north - a.north);
        }
        const areaSqM = Math.abs(area2) / 2;
        return {
            areaSqM,
            areaSqFt: areaSqM * 10.7639104,
            perimeterM
        };
    }

    // ── Rectangle unit (legacy quick-place) ──────────────────────
    placeRectUnit(pointer) {
        const rect = new fabric.Rect({
            left: pointer.x,
            top: pointer.y,
            width: 100,
            height: 100,
            fill: 'rgba(0, 120, 212, 0.3)',
            stroke: '#0078d4',
            strokeWidth: 2
        });

        const unit = {
            id: this.generateUUID(),
            type: 'unit',
            name: `Unit ${this.units.length + 1}`,
            category: 'room',
            restriction: 'restricted',
            exchangeId: '',
            levelId: this.currentLevel.id,
            fabricObject: rect
        };

        rect.imdfData = unit;
        this.units.push(unit);
        this.canvas.add(rect);
        this.updateCounts();
        this.pushHistory('add-rect-unit');
    }

    placeAmenity(pointer) {
        const circle = new fabric.Circle({
            left: pointer.x,
            top: pointer.y,
            originX: 'center',
            originY: 'center',
            radius: Math.max(2, 12 / this.canvas.getZoom()),
            fill: 'rgba(40, 167, 69, 0.5)',
            stroke: '#28a745',
            strokeWidth: 2
        });

        const amenity = {
            id: this.generateUUID(),
            type: 'amenity',
            name: `Amenity ${this.amenities.length + 1}`,
            category: 'seating',
            levelId: this.currentLevel.id,
            fabricObject: circle
        };

        circle.imdfData = amenity;
        this.amenities.push(amenity);
        this.canvas.add(circle);
        this.updateCounts();
        this.pushHistory('add-amenity');
    }

    placeFixture(pointer) {
        const line = new fabric.Line([pointer.x, pointer.y, pointer.x + 50, pointer.y], {
            stroke: '#6c757d',
            strokeWidth: 3
        });

        const fixture = {
            id: this.generateUUID(),
            type: 'fixture',
            category: 'wall',
            levelId: this.currentLevel.id,
            fabricObject: line
        };

        line.imdfData = fixture;
        this.fixtures.push(fixture);
        this.canvas.add(line);
        this.updateCounts();
        this.pushHistory('add-fixture');
    }

    placeOpening(pointer) {
        const line = new fabric.Line([pointer.x, pointer.y, pointer.x + 30, pointer.y], {
            stroke: '#dc3545',
            strokeWidth: 4
        });

        const opening = {
            id: this.generateUUID(),
            type: 'opening',
            category: 'door',
            levelId: this.currentLevel.id,
            fabricObject: line
        };

        line.imdfData = opening;
        this.openings.push(opening);
        this.canvas.add(line);
        this.updateCounts();
        this.pushHistory('add-opening');
    }

    handleSelection(event) {
        const obj = event.selected[0];
        if (obj && (obj._vertexHandle || obj._photoHeadingHandle)) return;
        if (obj && obj.imdfData) {
            this.selectedObject = obj;
            this.showProperties(obj.imdfData);
        }
        // Show vertex handles when a polygon is selected in select mode
        if (obj && obj.type === 'polygon' && this.currentTool === 'select') {
            this.showVertexHandles(obj);
        } else {
            this.removeVertexHandles();
        }
        // Show on-canvas camera cone heading handle when a photo pin is selected
        if (this.photoManager) {
            if (obj && obj.imdfData && obj.imdfData.type === 'photo' && this.currentTool === 'select') {
                this.photoManager.showHeadingHandle(obj.imdfData);
            } else {
                this.photoManager.removeHeadingHandle();
            }
        }
    }

    clearSelection() {
        this.selectedObject = null;
        this.removeVertexHandles();
        if (this.photoManager) this.photoManager.removeHeadingHandle();
        const panel = document.getElementById('propertiesPanel');
        if (panel) panel.innerHTML = '<p class="hint">Select an item to edit its properties</p>';
    }

    showProperties(data) {
        const panel = document.getElementById('propertiesPanel');

        // Determine the item type label
        const typeMap = {
            unit: 'Unit / Room',
            amenity: 'Amenity',
            fixture: 'Fixture',
            opening: 'Opening / Door',
            photo: 'Photo Viewpoint'
        };
        const typeLabel = typeMap[data.type] || (data.levelId ? 'Item' : 'Unknown');

        let html = `<span class="prop-type-badge">${typeLabel}</span>`;

        if (data.type === 'photo') {
            const levelUnits = this.units.filter(u => !data.levelId || u.levelId === data.levelId);
            const unitOptions = ['<option value="">(Unassigned)</option>']
                .concat(levelUnits.map(u => `<option value="${u.id}" ${data.unitId === u.id ? 'selected' : ''}>${u.name || u.id}</option>`))
                .join('');
            html += `
                <div class="property-field">
                    <label>ID:</label>
                    <input type="text" value="${data.id || ''}" readonly />
                </div>
                <div class="property-field">
                    <label>Linked Unit (unit_id):</label>
                    <select id="prop-photo-unit">${unitOptions}</select>
                </div>
                <div class="property-field">
                    <label>Caption:</label>
                    <input type="text" id="prop-photo-caption" value="${(data.caption || '').replace(/"/g, '&quot;')}" />
                </div>
                <div class="property-field">
                    <label>Heading (° clockwise from North):</label>
                    <input type="number" id="prop-photo-heading" min="0" max="359" step="5" value="${data.heading_deg ?? 0}" />
                </div>
                <div class="property-field">
                    <label>Field of View (°):</label>
                    <input type="number" id="prop-photo-fov" min="20" max="140" step="5" value="${data.fov_deg ?? 70}" />
                </div>
                <button id="openPhotoLightboxBtn" type="button" class="btn btn-primary" style="width: 100%; margin-top: 8px;">
                    View Full Photo
                </button>
            `;
            panel.innerHTML = html;
            const applyPhotoChanges = () => {
                const unitSel = document.getElementById('prop-photo-unit');
                const capIn = document.getElementById('prop-photo-caption');
                const headIn = document.getElementById('prop-photo-heading');
                const fovIn = document.getElementById('prop-photo-fov');
                if (unitSel) {
                    data.unitId = unitSel.value || null;
                    const u = this.units.find(x => x.id === data.unitId);
                    data.unitName = u ? u.name : 'Unassigned';
                }
                if (capIn) data.caption = capIn.value;
                if (headIn) data.heading_deg = ((parseFloat(headIn.value) || 0) % 360 + 360) % 360;
                if (fovIn) data.fov_deg = Math.min(140, Math.max(20, parseFloat(fovIn.value) || 70));
                if (this.photoManager) {
                    this.photoManager.refreshPinGraphic(data, false);
                    this.photoManager.renderGallery();
                }
            };
            panel.querySelectorAll('input:not([readonly]), select').forEach(el => {
                el.addEventListener('change', applyPhotoChanges);
            });
            const viewBtn = document.getElementById('openPhotoLightboxBtn');
            if (viewBtn && this.photoManager) {
                viewBtn.addEventListener('click', () => this.photoManager.openLightboxById(data.id));
            }
            return;
        }

        // Vertex-edit tip & calibrated metric area/perimeter readout for units
        if (data.type === 'unit' && this.selectedObject && this.selectedObject.type === 'polygon') {
            html += `<p class="hint" style="margin-bottom:8px">🔴 Drag the orange dots to reshape the room (hold Shift for 45°).</p>`;
        }
        if (data.type === 'unit' && (this.selectedObject || data.fabricObject)) {
            const metrics = this.computeUnitMetrics(data.fabricObject || this.selectedObject);
            if (metrics) {
                html += `
                    <div class="unit-metrics-badge">
                        <span>Area: ${metrics.areaSqM.toFixed(2)} m² (${metrics.areaSqFt.toFixed(0)} ft²)</span>
                        <span>Perim: ${metrics.perimeterM.toFixed(2)} m</span>
                    </div>
                `;
            }
        }

        // Read-only ID
        html += `
            <div class="property-field">
                <label>ID:</label>
                <input type="text" value="${data.id || ''}" readonly />
            </div>
        `;

        if (data.name !== undefined) {
            html += `
                <div class="property-field">
                    <label>Name:</label>
                    <input type="text" id="prop-name" value="${data.name || ''}" />
                </div>
            `;
        }

        if (data.category !== undefined) {
            const catalog = IMDFBuilder.CATEGORIES_BY_TYPE[data.type] || IMDFBuilder.CATEGORIES_BY_TYPE.unit;
            const entries = catalog.some((c) => c.value === data.category) || !data.category
                ? catalog
                : [{ value: data.category, label: `${data.category} (Custom IMDF)` }, ...catalog];
            const optionsHtml = entries
                .map((c) => `<option value="${c.value}" ${data.category === c.value ? 'selected' : ''}>${c.label}</option>`)
                .join('');
            html += `
                <div class="property-field">
                    <label>Category:</label>
                    <select id="prop-category">${optionsHtml}</select>
                </div>
            `;
        }

        // Exchange ID field — only for units (which have a restriction property)
        if (data.exchangeId !== undefined) {
            html += `
                <div class="property-field">
                    <label>Exchange Room ID:</label>
                    <input type="text" id="prop-exchangeId" value="${data.exchangeId || ''}"
                           placeholder="e.g. room.building@contoso.com" />
                </div>
            `;
        }

        html += `
            <button id="updatePropertiesBtn" class="btn btn-primary" style="width: 100%; margin-top: 10px;">
                Update Properties
            </button>
        `;

        // Room-linked DESIGN.md finish schedule & 60-30-10 swatches when viewing a concept collection
        if (
            data.type === 'unit' &&
            this.photoManager &&
            this.photoManager.activeDesignSystem &&
            this.photoManager.activeDesignSystem.available
        ) {
            const ds = this.photoManager.activeDesignSystem;
            const roomSpec = ds.roomsByUnitId && ds.roomsByUnitId[data.id];
            if (roomSpec) {
                const finishRows = (roomSpec.shellFinishes || [])
                    .map((f) => {
                        const chipStyle = f.hex ? `background:${f.hex};` : 'background:transparent;';
                        const codeTag = f.code ? ` <code>${f.code}</code>` : '';
                        return `<div class="design-swatch-row">
                            <span class="design-swatch-chip" style="${chipStyle}" title="${f.hex || ''}"></span>
                            <span class="design-swatch-surface">${f.surface}:</span>
                            <span>${f.label}${codeTag}</span>
                        </div>`;
                    })
                    .join('');
                html += `
                    <div class="design-finishes-card">
                        <h3>${ds.name || 'Concept Finishes'}</h3>
                        ${roomSpec.signatureNotes ? `<p class="design-finishes-notes">${roomSpec.signatureNotes}</p>` : ''}
                        <div class="design-swatch-list">${finishRows}</div>
                    </div>
                `;
            }
        }

        panel.innerHTML = html;

        // Auto-apply on blur for text inputs
        panel.querySelectorAll('input:not([readonly]), select').forEach(el => {
            el.addEventListener('change', () => this.updateSelectedProperties(data));
        });

        const updateBtn = document.getElementById('updatePropertiesBtn');
        if (updateBtn) {
            updateBtn.addEventListener('click', () => this.updateSelectedProperties(data));
        }
    }

    updateSelectedProperties(data) {
        const nameInput = document.getElementById('prop-name');
        const categoryInput = document.getElementById('prop-category');

        if (nameInput) data.name = nameInput.value;
        if (categoryInput) data.category = categoryInput.value;
        const exchangeInput = document.getElementById('prop-exchangeId');
        if (exchangeInput !== null) data.exchangeId = exchangeInput.value;

        this.pushHistory('edit-properties');
        this.showToast('Properties updated', 'success');
    }

    deleteSelected() {
        if (!this.selectedObject) {
            this.showToast('No object selected', 'info');
            return;
        }

        const data = this.selectedObject.imdfData;

        // Remove vertex handles before deleting
        this.removeVertexHandles();

        // Remove from canvas
        this.canvas.remove(this.selectedObject);

        // Remove from data arrays
        this.units = this.units.filter(u => u.id !== data.id);
        this.amenities = this.amenities.filter(a => a.id !== data.id);
        this.fixtures = this.fixtures.filter(f => f.id !== data.id);
        this.openings = this.openings.filter(o => o.id !== data.id);
        if (this.photos) this.photos = this.photos.filter(p => p.id !== data.id);

        this.selectedObject = null;
        this.clearSelection();
        this.updateCounts();
        if (this.photoManager) this.photoManager.renderGallery();
        this.pushHistory('delete-item');
    }

    addLevel(options) {
        const opts = options || {};
        const nameInput = document.getElementById('levelName');
        const ordinalInput = document.getElementById('levelOrdinal');

        const name = opts.name || nameInput.value || `Level ${this.levels.length}`;
        const ordinal = Number.isFinite(opts.ordinal)
            ? opts.ordinal
            : (parseInt(ordinalInput.value, 10) || this.levels.length);

        const level = {
            id: this.generateUUID(),
            name: name,
            ordinal: ordinal,
            short_name: String(ordinal),
            outdoor: false,
            // Levels remember which page of the uploaded plan they were traced
            // from, so a multi-page PDF can carry a whole building (issue #13).
            floorplan: opts.floorplan || (this.activePlan ? { ...this.activePlan } : null)
        };

        this.levels.push(level);
        this.renderLevelsList();
        this.updateCounts();

        if (!opts.deferSelect) {
            this.selectLevel(level);
        }

        nameInput.value = '';
        ordinalInput.value = this.levels.length;
        return level;
    }

    renderLevelsList() {
        const list = document.getElementById('levelsList');
        list.innerHTML = '';

        this.levels.forEach(level => {
            const item = document.createElement('div');
            item.className = 'level-item';
            if (this.currentLevel && this.currentLevel.id === level.id) {
                item.classList.add('active');
            }
            item.innerHTML = `
                <span>${level.name} (${level.ordinal})</span>
                <button class="btn btn-danger btn-sm" onclick="app.removeLevel('${level.id}')">Remove</button>
            `;
            item.addEventListener('click', (e) => {
                if (!e.target.classList.contains('btn')) {
                    this.selectLevel(level);
                }
            });
            list.appendChild(item);
        });
    }

    async selectLevel(level) {
        this.currentLevel = level;
        this.renderLevelsList();
        this.updateCanvasInfo(`Current Level: ${level.name}`);

        // Each level can be traced from its own page of a multi-page PDF.
        const plan = level.floorplan;
        if (plan && plan.path) {
            const same = this.activePlan &&
                this.activePlan.path === plan.path &&
                this.activePlan.page === plan.page;
            if (!same) {
                try {
                    await this.loadFloorplanToCanvas(plan.path, plan.page);
                    this.activePlan = { path: plan.path, page: plan.page };
                } catch (err) {
                    this.showToast('Could not load this level\'s floor plan: ' + err.message, 'error');
                }
            }
        }

        this.applyLevelVisibility();
    }

    // Show only the items belonging to the current level. With one level (or
    // none) everything stays visible, so single-floor projects are unaffected.
    applyLevelVisibility() {
        const showAll = this.levels.length <= 1 || !this.currentLevel;
        const currentId = this.currentLevel && this.currentLevel.id;
        const photosVisible = this.photoManager ? this.photoManager.visible : true;

        this.canvas.getObjects().forEach(obj => {
            if (!obj.imdfData) return;
            const onLevel = showAll || obj.imdfData.levelId === currentId;
            const visible = obj.imdfData.type === 'photo' ? (onLevel && photosVisible) : onLevel;
            obj.set({ visible, evented: visible, selectable: visible });
        });

        if (this.selectedObject && !this.selectedObject.visible) {
            this.canvas.discardActiveObject();
            this.clearSelection();
        }
        this.canvas.renderAll();
        if (this.photoManager) this.photoManager.renderGallery();
    }

    removeLevel(levelId) {
        // Remove level
        this.levels = this.levels.filter(l => l.id !== levelId);

        // Remove associated items from canvas
        const itemsToRemove = [];
        this.canvas.getObjects().forEach(obj => {
            if (obj.imdfData && obj.imdfData.levelId === levelId) {
                itemsToRemove.push(obj);
            }
        });
        itemsToRemove.forEach(obj => this.canvas.remove(obj));

        // Remove from data arrays
        this.units = this.units.filter(u => u.levelId !== levelId);
        this.amenities = this.amenities.filter(a => a.levelId !== levelId);
        this.fixtures = this.fixtures.filter(f => f.levelId !== levelId);
        this.openings = this.openings.filter(o => o.levelId !== levelId);
        if (this.photos) this.photos = this.photos.filter(p => p.levelId !== levelId);

        if (this.currentLevel && this.currentLevel.id === levelId) {
            this.currentLevel = null;
        }

        this.renderLevelsList();
        this.updateCounts();
        this.applyLevelVisibility();
    }

    async uploadFloorplan() {
        const fileInput = document.getElementById('floorplanUpload');
        const file = fileInput.files[0];

        if (!file) {
            this.showToast('Please select a file first', 'error');
            return;
        }

        const formData = new FormData();
        formData.append('floorplan', file);

        try {
            const response = await fetch('/api/upload', {
                method: 'POST',
                body: formData
            });

            const result = await this.parseJsonResponse(response);

            if (!response.ok || !result.success) {
                this.showToast('Upload failed: ' + (result.error || `HTTP ${response.status}`), 'error');
                return;
            }

            this.floorplanImage = result.path;

            const pageCount = await this.getPdfPageCount(result.path);
            this.pdfSource = pageCount > 0 ? { path: result.path, pageCount } : null;

            if (pageCount > 1) {
                // A multi-page PDF is usually one page per floor.
                await this.showPdfPageModal();
            } else {
                await this.loadFloorplanToCanvas(result.path, 1);
                this.activePlan = { path: result.path, page: 1 };
                if (this.currentLevel) this.currentLevel.floorplan = { ...this.activePlan };
                this.showToast('Floor plan uploaded successfully!', 'success');
            }
        } catch (error) {
            this.showToast('Upload error: ' + error.message, 'error');
        }
    }

    // Parse a fetch response as JSON, tolerating a non-JSON body (e.g. an HTML
    // error page from a proxy or a crashed server) instead of throwing the
    // confusing "JSON.parse: unexpected character" error reported in issue #4.
    async parseJsonResponse(response) {
        const text = await response.text();
        try {
            return text ? JSON.parse(text) : {};
        } catch {
            return { error: `Server returned a non-JSON response (HTTP ${response.status})` };
        }
    }

    // ── Multi-page PDF floor plans (issue #13) ────────────────────

    async getPdfDocument(pdfUrl) {
        if (this.pdfDocCache.has(pdfUrl)) {
            return this.pdfDocCache.get(pdfUrl);
        }
        const pdfjs = await this.ensurePdfJs();
        const pdf = await pdfjs.getDocument(pdfUrl).promise;
        this.pdfDocCache.set(pdfUrl, pdf);
        return pdf;
    }

    async getPdfPageCount(url) {
        if (!/\.pdf($|\?)/i.test(url)) return 0;
        try {
            const pdf = await this.getPdfDocument(url);
            return pdf.numPages;
        } catch {
            return 0;
        }
    }

    async showPdfPageModal() {
        const modal = document.getElementById('pdfPageModal');
        const grid = document.getElementById('pdfPageGrid');
        const summary = document.getElementById('pdfPageSummary');
        if (!modal || !grid) {
            // No modal in the DOM — fall back to page 1 rather than failing.
            await this.loadFloorplanToCanvas(this.pdfSource.path, 1);
            this.activePlan = { path: this.pdfSource.path, page: 1 };
            return;
        }

        const { path, pageCount } = this.pdfSource;
        summary.textContent = `This PDF has ${pageCount} pages. Pick the page for the current level, or create one level per page.`;
        grid.innerHTML = '<p class="hint">Rendering previews…</p>';
        modal.style.display = 'block';

        const thumbs = [];
        for (let page = 1; page <= pageCount; page++) {
            thumbs.push(await this.renderPdfToDataUrl(path, page, 0.35));
        }

        grid.innerHTML = '';
        thumbs.forEach((src, i) => {
            const page = i + 1;
            const card = document.createElement('div');
            card.className = 'pdf-page-card';
            const img = document.createElement('img');
            img.src = src;
            img.alt = `Page ${page}`;
            const label = document.createElement('span');
            label.textContent = `Page ${page}`;
            card.appendChild(img);
            card.appendChild(label);
            card.addEventListener('click', async () => {
                await this.usePdfPage(page);
                modal.style.display = 'none';
            });
            grid.appendChild(card);
        });

        const bulkBtn = document.getElementById('pdfCreateLevelsBtn');
        if (bulkBtn) {
            bulkBtn.onclick = async () => {
                await this.createLevelPerPdfPage();
                modal.style.display = 'none';
            };
        }
    }

    async usePdfPage(page) {
        const { path } = this.pdfSource;
        await this.loadFloorplanToCanvas(path, page);
        this.activePlan = { path, page };
        if (this.currentLevel) {
            this.currentLevel.floorplan = { ...this.activePlan };
        }
        this.showToast(`Using page ${page} of the PDF`, 'success');
    }

    async createLevelPerPdfPage() {
        const { path, pageCount } = this.pdfSource;
        const base = this.levels.length;

        for (let page = 1; page <= pageCount; page++) {
            const ordinal = base + page - 1;
            this.addLevel({
                name: `Level ${ordinal}`,
                ordinal,
                floorplan: { path, page },
                deferSelect: true
            });
        }

        this.renderLevelsList();
        await this.selectLevel(this.levels[base]);
        this.updateCounts();
        this.showToast(`Created ${pageCount} levels, one per PDF page`, 'success');
    }

    _cacheFloorplanAsset(key, entry) {
        if (this.floorplanAssetCache.has(key)) {
            this.floorplanAssetCache.delete(key);
        } else if (this.floorplanAssetCache.size >= 8) {
            const oldestKey = this.floorplanAssetCache.keys().next().value;
            this.floorplanAssetCache.delete(oldestKey);
        }
        this.floorplanAssetCache.set(key, entry);
    }

    async loadFloorplanToCanvas(imageUrl, page) {
        const pageNum = page || 1;
        const cacheKey = `${imageUrl}#${pageNum}`;
        const cached = this.floorplanAssetCache.get(cacheKey);
        if (cached && cached.img) {
            this.canvas.backgroundImage = cached.img;
            this.snapField = cached.snapField || null;
            this.fitFloorplanViewport();
            this.requestRender();
            return;
        }

        const isPdf = /\.pdf($|\?)/i.test(imageUrl);
        const isSvg = /\.svg($|\?)/i.test(imageUrl);

        if (isSvg) {
            await this.loadSvgToCanvas(imageUrl, cacheKey);
            return;
        }

        let img;
        if (isPdf) {
            // Pass rendered <canvas> directly to fabric.Image — eliminates PNG toDataURL base64 encode/decode!
            const pdfCanvas = await this.renderPdfToCanvas(imageUrl, pageNum, 2);
            img = new fabric.Image(pdfCanvas);
        } else {
            img = await fabric.Image.fromURL(imageUrl);
        }
        if (!img) {
            throw new Error('Failed to load floor plan image');
        }

        img.set({
            left: 0,
            top: 0,
            originX: 'left',
            originY: 'top',
            scaleX: 1,
            scaleY: 1,
            selectable: false,
            evented: false
        });

        this.canvas.backgroundImage = img;
        this.fitFloorplanViewport();
        const snapField = await this.buildSnapCanvasAsync();
        this._cacheFloorplanAsset(cacheKey, { img, snapField });
        this.requestRender();
    }

    async renderPdfToCanvas(pdfUrl, pageNumber, scale) {
        const pdf = await this.getPdfDocument(pdfUrl);
        const page = Math.min(Math.max(parseInt(pageNumber, 10) || 1, 1), pdf.numPages);
        const pdfPage = await pdf.getPage(page);
        const viewport = pdfPage.getViewport({ scale: scale || 2 });
        const tmpCanvas = document.createElement('canvas');
        tmpCanvas.width = viewport.width;
        tmpCanvas.height = viewport.height;
        await pdfPage.render({ canvasContext: tmpCanvas.getContext('2d'), viewport }).promise;
        return tmpCanvas;
    }

    async renderPdfToDataUrl(pdfUrl, pageNumber, scale) {
        const tmpCanvas = await this.renderPdfToCanvas(pdfUrl, pageNumber, scale);
        return tmpCanvas.toDataURL('image/png');
    }

    // Fit the camera (viewportTransform) around the world-space 1:1 floor plan
    // without mutating any IMDF feature geometry or georeference calibration.
    fitFloorplanViewport() {
        const bg = this.canvas && this.canvas.backgroundImage;
        if (!bg) return;

        const naturalW = bg._originalElement ? bg._originalElement.naturalWidth || bg.width : bg.width;
        const naturalH = bg._originalElement ? bg._originalElement.naturalHeight || bg.height : bg.height;
        const srcW = naturalW || bg.width || 1;
        const srcH = naturalH || bg.height || 1;
        const cw = this.canvas.width || 800;
        const ch = this.canvas.height || 600;

        const scale = Math.min(cw / srcW, ch / srcH) * 0.9;
        const panX = (cw - srcW * scale) / 2;
        const panY = (ch - srcH * scale) / 2;
        const vpt = [scale, 0, 0, scale, panX, panY];

        if (typeof this.canvas.setViewportTransform === 'function') {
            this.canvas.setViewportTransform(vpt);
        } else {
            this.canvas.viewportTransform = vpt;
        }
    }

    async loadSvgToCanvas(svgUrl, cacheKey) {
        // Fabric v6 exposes loadSVGFromURL on the util namespace.
        const loadFn = (fabric.util && fabric.util.loadSVGFromURL)
            ? fabric.util.loadSVGFromURL
            : fabric.loadSVGFromURL;

        if (!loadFn) {
            throw new Error('SVG loading not supported by this version of Fabric.js');
        }

        const { objects, options } = await new Promise((resolve, reject) => {
            loadFn(svgUrl, (objects, options) => {
                if (!objects) reject(new Error('Failed to parse SVG'));
                else resolve({ objects, options });
            });
        });

        const group = fabric.util.groupSVGElements(objects, options);
        group.set({
            left: 0,
            top: 0,
            originX: 'left',
            originY: 'top',
            scaleX: 1,
            scaleY: 1,
            selectable: false,
            evented: false
        });

        this.canvas.backgroundImage = group;
        this.fitFloorplanViewport();
        const snapField = await this.buildSnapCanvasAsync();
        if (cacheKey) this._cacheFloorplanAsset(cacheKey, { img: group, snapField });
        this.requestRender();
    }

    zoomIn() {
        const zoom = this.canvas.getZoom();
        this.canvas.setZoom(zoom * 1.1);
    }

    zoomOut() {
        const zoom = this.canvas.getZoom();
        this.canvas.setZoom(zoom * 0.9);
    }

    resetView() {
        if (this.canvas.backgroundImage) {
            this.fitFloorplanViewport();
        } else {
            this.canvas.setZoom(1);
            this.canvas.viewportTransform = [1, 0, 0, 1, 0, 0];
        }
        this.canvas.renderAll();
    }

    // Schema v3: IMDF WGS84 coordinates + native-image-space georeferencing are
    // the sole canonical geometry source of truth.
    collectProjectData() {
        this.syncGeoFromInputs();
        const projectNameEl = document.getElementById('projectName');
        const buildingNameEl = document.getElementById('buildingName');
        const projectName = (projectNameEl && projectNameEl.value) || this.venueName || 'Untitled Project';
        const buildingName = (buildingNameEl && buildingNameEl.value) || 'Building';

        if (!this.venueId) this.venueId = this.generateUUID();
        if (!this.buildingId) this.buildingId = this.generateUUID();

        return {
            schemaVersion: IMDFBuilder.SCHEMA_VERSION,
            projectName: projectName,
            georeference: this.geo.toJSON(),
            venue: {
                id: this.venueId,
                name: this.venueName || projectName,
                category: this.venueCategory || 'businesscampus',
                coordinates: [this.geo.lon, this.geo.lat]
            },
            building: {
                id: this.buildingId,
                name: buildingName,
                category: this.buildingCategory || 'unspecified'
            },
            address: this.collectAddress(),
            levels: this.levels.map(l => ({
                id: l.id,
                name: l.name,
                ordinal: l.ordinal,
                short_name: l.short_name,
                category: l.category || 'unspecified',
                outdoor: !!l.outdoor,
                floorplan: l.floorplan || null
            })),
            units: this.units.map(u => ({
                id: u.id,
                type: 'unit',
                name: u.name,
                category: u.category,
                restriction: u.restriction,
                ...(u.accessibility ? { accessibility: u.accessibility } : {}),
                exchangeId: u.exchangeId || '',
                levelId: u.levelId,
                coordinates: this.getObjectCoordinates(u.fabricObject),
                display_point: this.getDisplayPoint(u.fabricObject)
            })),
            amenities: this.amenities.map(a => ({
                id: a.id,
                type: 'amenity',
                name: a.name,
                category: a.category,
                ...(a.unitIds ? { unitIds: a.unitIds } : {}),
                levelId: a.levelId,
                coordinates: this.getPointCoordinates(a.fabricObject)
            })),
            fixtures: this.fixtures.map(f => ({
                id: f.id,
                type: 'fixture',
                ...(f.name ? { name: f.name } : {}),
                category: f.category,
                ...(f.widthMetres ? { widthMetres: f.widthMetres } : {}),
                levelId: f.levelId,
                coordinates: f.fabricObject && f.fabricObject.type === 'polygon'
                    ? this.getObjectCoordinates(f.fabricObject)
                    : this.getLineCoordinates(f.fabricObject)
            })),
            openings: this.openings.map(o => ({
                id: o.id,
                type: 'opening',
                ...(o.name ? { name: o.name } : {}),
                category: o.category,
                door: o.door !== undefined ? o.door : 'yes',
                levelId: o.levelId,
                coordinates: this.getLineCoordinates(o.fabricObject)
            })),
            floorplanImage: this.floorplanImage,
            createdAt: this.createdAt || new Date().toISOString()
        };
    }

    collectAddress() {
        const val = id => {
            const el = document.getElementById(id);
            return el && el.value.trim() ? el.value.trim() : null;
        };
        const fields = {
            address: val('addrStreet'),
            unit: this.addressUnit || null,
            locality: val('addrLocality'),
            province: val('addrProvince'),
            country: val('addrCountry'),
            postal_code: val('addrPostcode')
        };
        if (!Object.values(fields).some(Boolean)) return null;
        if (!this.addressId) this.addressId = this.generateUUID();
        return { id: this.addressId, ...fields };
    }

    applyAddress(address) {
        const set = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.value = value || '';
        };
        const a = address || {};
        this.addressId = a.id || null;
        this.addressUnit = a.unit || null;
        set('addrStreet', a.address);
        set('addrLocality', a.locality);
        set('addrProvince', a.province);
        set('addrCountry', a.country);
        set('addrPostcode', a.postal_code);
    }

    async saveProject() {
        const projectData = this.collectProjectData();

        try {
            const response = await fetch('/api/projects/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    projectId: this.projectId,
                    projectName: projectData.projectName,
                    projectData: projectData
                })
            });

            const result = await this.parseJsonResponse(response);

            if (response.ok && result.success) {
                this.projectId = result.projectId;
                if (this.photoManager) {
                    await this.photoManager.saveSidecar(this.projectId);
                }
                this.showToast('Project saved successfully!', 'success');
            } else {
                this.showToast('Save failed: ' + (result.error || `HTTP ${response.status}`), 'error');
            }
        } catch (error) {
            this.showToast('Save error: ' + error.message, 'error');
        }
    }

    async showLoadProjectModal() {
        try {
            const response = await fetch('/api/projects');
            const projects = await response.json();

            const list = document.getElementById('projectsList');
            list.innerHTML = '';

            if (projects.length === 0) {
                list.innerHTML = '<p>No saved projects found.</p>';
            } else {
                projects.forEach(project => {
                    const item = document.createElement('div');
                    item.className = 'project-item';
                    item.innerHTML = `
                        <h3></h3>
                        <p>Updated: </p>
                    `;
                    item.querySelector('h3').textContent = project.name || 'Untitled Project';
                    item.querySelector('p').textContent =
                        'Updated: ' + new Date(project.updatedAt).toLocaleString();
                    item.addEventListener('click', () => this.loadProject(project.id));
                    list.appendChild(item);
                });
            }

            document.getElementById('loadProjectModal').style.display = 'block';
        } catch (error) {
            this.showToast('Error loading projects: ' + error.message, 'error');
        }
    }

    // Schema v3: Rebuild every Fabric object deterministically from its canonical
    // IMDF WGS84 GeoJSON coordinates projected into 1:1 native floorplan pixels.
    rebuildFabricObject(item, kind) {
        const styles = {
            unit: { fill: 'rgba(0, 120, 212, 0.3)', stroke: '#0078d4', strokeWidth: 2 },
            amenity: { fill: 'rgba(40, 167, 69, 0.5)', stroke: '#28a745', strokeWidth: 2 },
            fixture: { fill: 'rgba(108, 117, 125, 0.25)', stroke: '#6c757d', strokeWidth: 3 },
            opening: { stroke: '#dc3545', strokeWidth: 4 }
        };
        const style = styles[kind] || styles.unit;

        if (kind === 'unit') {
            const ring = item.coordinates && item.coordinates[0];
            if (Array.isArray(ring) && ring.length >= 3) {
                const closed = ring.length > 3 &&
                    ring[0][0] === ring[ring.length - 1][0] &&
                    ring[0][1] === ring[ring.length - 1][1];
                const verts = (closed ? ring.slice(0, -1) : ring).map(([lon, lat]) => this.geo.toCanvas(lon, lat));
                if (verts.length >= 3) {
                    return new fabric.Polygon(verts, { ...style, objectCaching: true });
                }
            }
            return new fabric.Rect({ ...style, left: 100, top: 100, width: 100, height: 100 });
        }

        if (kind === 'amenity') {
            const radius = 12;
            const c = Array.isArray(item.coordinates) && item.coordinates.length >= 2
                ? this.geo.toCanvas(item.coordinates[0], item.coordinates[1])
                : { x: 200, y: 200 };
            return new fabric.Circle({
                ...style,
                left: c.x,
                top: c.y,
                originX: 'center',
                originY: 'center',
                radius
            });
        }

        // Fixtures imported from exported IMDF archives may carry polygonal rings
        if (kind === 'fixture' && Array.isArray(item.coordinates) && Array.isArray(item.coordinates[0]) && Array.isArray(item.coordinates[0][0])) {
            const ring = item.coordinates[0];
            const closed = ring.length > 3 &&
                ring[0][0] === ring[ring.length - 1][0] &&
                ring[0][1] === ring[ring.length - 1][1];
            const verts = (closed ? ring.slice(0, -1) : ring).map(([lon, lat]) => this.geo.toCanvas(lon, lat));
            if (verts.length >= 3) {
                return new fabric.Polygon(verts, { ...style, objectCaching: true });
            }
        }

        // Linear fixtures and openings
        let x1 = 100, y1 = 100, x2 = 150, y2 = 100;
        if (Array.isArray(item.coordinates) && item.coordinates.length >= 2 && typeof item.coordinates[0][0] === 'number') {
            const a = this.geo.toCanvas(item.coordinates[0][0], item.coordinates[0][1]);
            const b = this.geo.toCanvas(item.coordinates[item.coordinates.length - 1][0], item.coordinates[item.coordinates.length - 1][1]);
            x1 = a.x; y1 = a.y; x2 = b.x; y2 = b.y;
        }
        return new fabric.Line([x1, y1, x2, y2], { stroke: style.stroke, strokeWidth: style.strokeWidth });
    }

    restoreCollection(items, kind, target) {
        (items || []).forEach(item => {
            const obj = this.rebuildFabricObject(item, kind);
            const record = { ...item, type: kind, fabricObject: obj };
            delete record.canvas;
            obj.imdfData = record;
            target.push(record);
            this.canvas.add(obj);
        });
    }

    async applyProjectPayload(projectId, projectName, data, options = {}) {
        const d = data || {};

        this.removeVertexHandles();
        this.canvas.clear();
        this.canvas.backgroundImage = null;
        this.levels = [];
        this.units = [];
        this.amenities = [];
        this.fixtures = [];
        this.openings = [];
        this.photos = [];
        this.venueId = (d.venue && d.venue.id) || this.generateUUID();
        this.venueName = (d.venue && d.venue.name) || projectName || '';
        this.venueCategory = (d.venue && d.venue.category) || 'businesscampus';
        this.buildingId = (d.building && d.building.id) || this.generateUUID();
        this.buildingCategory = (d.building && d.building.category) || 'unspecified';
        this.createdAt = d.createdAt || null;
        this.currentLevel = null;

        this.projectId = projectId || null;
        const projNameEl = document.getElementById('projectName');
        if (projNameEl) projNameEl.value = projectName || d.projectName || '';
        const bldNameEl = document.getElementById('buildingName');
        if (bldNameEl) bldNameEl.value = (d.building && d.building.name) || 'Building';

        if (d.georeference) {
            this.geo = new Georeference(d.georeference);
        } else if (d.venue && Array.isArray(d.venue.coordinates)) {
            this.geo = new Georeference({
                lon: d.venue.coordinates[0],
                lat: d.venue.coordinates[1]
            });
        } else {
            this.geo = new Georeference({});
        }
        this.applyGeoToInputs();
        this.applyAddress(d.address);

        const firstLevelPlan = d.levels && d.levels[0] && d.levels[0].floorplan;
        this.floorplanImage = d.floorplanImage || (firstLevelPlan && firstLevelPlan.path) || null;
        this.activePlan = null;
        if (this.floorplanImage) {
            const initialPage = (firstLevelPlan && firstLevelPlan.path === this.floorplanImage)
                ? (firstLevelPlan.page || 1)
                : 1;
            try {
                await this.loadFloorplanToCanvas(this.floorplanImage, initialPage);
                this.activePlan = { path: this.floorplanImage, page: initialPage };
            } catch (err) {
                this.showToast('Floor plan could not be reloaded: ' + err.message, 'error');
            }
        }

        this.levels = (d.levels || []).map(l => ({ ...l }));

        this.restoreCollection(d.units, 'unit', this.units);
        this.restoreCollection(d.amenities, 'amenity', this.amenities);
        this.restoreCollection(d.fixtures, 'fixture', this.fixtures);
        this.restoreCollection(d.openings, 'opening', this.openings);

        if (this.photoManager && this.projectId && options.loadPhotos !== false) {
            await this.photoManager.loadSidecar(this.projectId, 'default', true);
        } else if (this.photoManager) {
            this.photoManager.clearPhotos();
        }

        this.renderLevelsList();
        if (this.levels.length > 0) {
            await this.selectLevel(this.levels[0]);
        } else {
            this.applyLevelVisibility();
        }

        this.updateCounts();
        this.resetHistory();
        this.requestRender();
    }

    async loadProject(projectId) {
        try {
            const response = await fetch(`/api/projects/${projectId}`);
            const project = await this.parseJsonResponse(response);
            if (!response.ok) {
                throw new Error(project.error || `HTTP ${response.status}`);
            }

            await this.applyProjectPayload(project.id, project.name, project.data || {});
            const modal = document.getElementById('loadProjectModal');
            if (modal) modal.style.display = 'none';

            const restored = this.units.length + this.amenities.length +
                this.fixtures.length + this.openings.length;
            this.showToast(`Project loaded — ${restored} item${restored === 1 ? '' : 's'} restored`, 'success');
        } catch (error) {
            this.showToast('Error loading project: ' + error.message, 'error');
        }
    }

    async handleImportImdfFile(event) {
        const file = event.target.files && event.target.files[0];
        if (!file) return;
        const formData = new FormData();
        formData.append('archive', file);
        try {
            const res = await fetch('/api/import-imdf', { method: 'POST', body: formData });
            const body = await this.parseJsonResponse(res);
            if (!res.ok || !body.success || !body.projectData) {
                throw new Error(body.error || `HTTP ${res.status}`);
            }
            await this.applyProjectPayload(null, body.projectData.projectName, body.projectData, { loadPhotos: false });
            const total = this.units.length + this.amenities.length + this.fixtures.length + this.openings.length;
            this.showToast(`Imported IMDF archive — ${this.levels.length} level(s), ${total} feature(s)`, 'success');
        } catch (err) {
            this.showToast('IMDF import failed: ' + err.message, 'error');
        } finally {
            event.target.value = '';
        }
    }

    newProject() {
        if (confirm('Start a new project? Any unsaved changes will be lost.')) {
            this.removeVertexHandles();
            this.canvas.clear();
            this.canvas.backgroundImage = null;
            this.levels = [];
            this.units = [];
            this.amenities = [];
            this.fixtures = [];
            this.openings = [];
            this.photos = [];
            this.venueId = this.generateUUID();
            this.venueName = '';
            this.venueCategory = 'businesscampus';
            this.buildingId = this.generateUUID();
            this.buildingCategory = 'unspecified';
            this.addressId = null;
            this.addressUnit = null;
            this.createdAt = null;
            this.currentLevel = null;
            this.projectId = null;
            this.floorplanImage = null;
            this.pdfSource = null;
            this.geo = new Georeference({});

            document.getElementById('projectName').value = '';
            document.getElementById('buildingName').value = '';
            this.applyGeoToInputs();
            this.applyAddress(null);

            this.renderLevelsList();
            this.updateCounts();
            if (this.photoManager) {
                this.photoManager.activeCollection = 'default';
                this.photoManager.collections = [{ id: 'default', label: 'As-Built (Default)', count: 0 }];
                this.photoManager.renderCollectionSelect();
                this.photoManager.renderGallery();
            }
            this.clearSelection();
            this.resetHistory();
            this.requestRender();
            this.showToast('New project started', 'info');
        }
    }

    // ── Undo / Redo Command History ──────────────────────────────

    captureSnapshot() {
        return {
            projectData: JSON.parse(JSON.stringify(this.collectProjectData())),
            photosSidecar: this.photoManager
                ? JSON.parse(JSON.stringify(this.photoManager.toSidecarGeoJSON()))
                : null,
            currentLevelId: this.currentLevel ? this.currentLevel.id : null
        };
    }

    resetHistory() {
        this.historyStack = [this.captureSnapshot()];
        this.redoStack = [];
        this.updateHistoryButtons();
    }

    pushHistory() {
        if (this._restoringHistory) return;
        this.historyStack.push(this.captureSnapshot());
        if (this.historyStack.length > 50) {
            this.historyStack.shift();
        }
        this.redoStack = [];
        this.updateHistoryButtons();
    }

    updateHistoryButtons() {
        if (typeof document === 'undefined') return;
        const undoBtn = document.getElementById('undoBtn');
        const redoBtn = document.getElementById('redoBtn');
        if (undoBtn) undoBtn.disabled = this.historyStack.length <= 1;
        if (redoBtn) redoBtn.disabled = this.redoStack.length === 0;
    }

    async restoreSnapshot(snap) {
        if (!snap || !snap.projectData) return;
        this._restoringHistory = true;
        try {
            const d = snap.projectData;
            this.removeVertexHandles();
            if (this.photoManager) this.photoManager.removeHeadingHandle();

            // Remove only IMDF & photo objects while keeping floorplan background intact
            this.canvas.getObjects().slice().forEach((obj) => {
                if (obj.imdfData || obj._vertexHandle || obj._photoHeadingHandle) {
                    this.canvas.remove(obj);
                }
            });

            this.units = [];
            this.amenities = [];
            this.fixtures = [];
            this.openings = [];
            this.photos = [];
            this.levels = (d.levels || []).map((l) => ({ ...l }));
            this.geo = new Georeference(d.georeference || {});
            this.applyGeoToInputs();

            this.restoreCollection(d.units, 'unit', this.units);
            this.restoreCollection(d.amenities, 'amenity', this.amenities);
            this.restoreCollection(d.fixtures, 'fixture', this.fixtures);
            this.restoreCollection(d.openings, 'opening', this.openings);

            if (this.photoManager && snap.photosSidecar) {
                this.photoManager.importSidecarGeoJSON(snap.photosSidecar);
            }

            const targetLevel = this.levels.find((l) => l.id === snap.currentLevelId) || this.levels[0] || null;
            this.renderLevelsList();
            if (targetLevel) {
                await this.selectLevel(targetLevel);
            } else {
                this.currentLevel = null;
                this.applyLevelVisibility();
            }
            this.clearSelection();
            this.updateCounts();
            this.requestRender();
        } finally {
            this._restoringHistory = false;
            this.updateHistoryButtons();
        }
    }

    async undo() {
        if (this.historyStack.length <= 1) return false;
        const current = this.historyStack.pop();
        this.redoStack.push(current);
        const prev = this.historyStack[this.historyStack.length - 1];
        await this.restoreSnapshot(prev);
        return true;
    }

    async redo() {
        if (this.redoStack.length === 0) return false;
        const next = this.redoStack.pop();
        this.historyStack.push(next);
        await this.restoreSnapshot(next);
        return true;
    }

    ringSelfIntersects(pts) {
        if (!pts || pts.length < 4) return false;
        const ccw = (A, B, C) => (C.y - A.y) * (B.x - A.x) > (B.y - A.y) * (C.x - A.x);
        const segIntersect = (A, B, C, D) =>
            ccw(A, C, D) !== ccw(B, C, D) && ccw(A, B, C) !== ccw(A, B, D);
        const n = pts.length;
        for (let i = 0; i < n; i++) {
            const a1 = pts[i];
            const a2 = pts[(i + 1) % n];
            for (let j = i + 2; j < n; j++) {
                if (i === 0 && j === n - 1) continue; // adjacent wraparound edges share pts[0]
                const b1 = pts[j];
                const b2 = pts[(j + 1) % n];
                if (segIntersect(a1, a2, b1, b2)) return true;
            }
        }
        return false;
    }

    // Warn about anything that would make Microsoft Places reject the upload.
    exportWarnings() {
        const warnings = [];
        if (!this.geo.calibrated) {
            warnings.push('the plan scale has not been calibrated, so room sizes will be wrong');
        }
        if (this.geo.lat === 0 && this.geo.lon === 0) {
            warnings.push('the venue anchor is still 0, 0');
        }
        if (this.levels.length === 0) {
            warnings.push('there are no levels');
        }
        if (this.units.length === 0) {
            warnings.push('there are no units/rooms');
        }
        const orphans = this.units.filter(u => !this.levels.some(l => l.id === u.levelId)).length;
        if (orphans > 0) {
            warnings.push(`${orphans} unit${orphans === 1 ? '' : 's'} reference a level that no longer exists`);
        }
        const selfIntersecting = this.units.filter((u) => {
            if (!u.fabricObject || u.fabricObject.type !== 'polygon') return false;
            return this.ringSelfIntersects(this.polygonCanvasPoints(u.fabricObject));
        }).length;
        if (selfIntersecting > 0) {
            warnings.push(`${selfIntersecting} unit polygon${selfIntersecting === 1 ? '' : 's'} have self-intersecting walls`);
        }
        return warnings;
    }

    async exportIMDF() {
        const warnings = this.exportWarnings();
        if (warnings.length > 0) {
            const proceed = confirm(
                'This export may be rejected by Microsoft Places because:\n\n  • ' +
                warnings.join('\n  • ') +
                '\n\nExport anyway?'
            );
            if (!proceed) return;
        }

        const saved = this.collectProjectData();

        const projectData = {
            language: 'en',
            venue: saved.venue,
            building: saved.building,
            address: saved.address,
            levels: saved.levels,
            units: saved.units.filter(u => u.coordinates),
            amenities: saved.amenities.filter(a => a.coordinates),
            fixtures: saved.fixtures.filter(f => f.coordinates),
            openings: saved.openings.filter(o => o.coordinates),
            anchors: []
        };

        try {
            const response = await fetch('/api/generate-imdf', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectData })
            });

            if (response.ok) {
                const blob = await response.blob();
                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'imdf-export.zip';
                document.body.appendChild(a);
                a.click();
                window.URL.revokeObjectURL(url);
                document.body.removeChild(a);
                this.showToast('IMDF files exported successfully!', 'success');
            } else {
                const result = await this.parseJsonResponse(response);
                this.showToast('Export failed: ' + (result.error || `HTTP ${response.status}`), 'error');
            }
        } catch (error) {
            this.showToast('Export error: ' + error.message, 'error');
        }
    }

    // ── Polygon vertex editing ────────────────────────────────────

    showVertexHandles(polygon) {
        this.removeVertexHandles();

        // Disable the polygon's own transform controls and bitmap cache while actively editing vertices
        polygon.set({
            hasControls: false,
            hasBorders: false,
            lockMovementX: true,
            lockMovementY: true,
            objectCaching: false
        });
        this.requestRender();

        const worldPoints = this.polygonCanvasPoints(polygon);
        if (!worldPoints.length) return;

        const zoom = this.canvas.getZoom() || 1;
        this.vertexHandles = worldPoints.map((pt, i) => {
            const handle = new fabric.Circle({
                left: pt.x,
                top: pt.y,
                radius: Math.max(2, 6 / zoom),
                fill: '#ff5c00',
                stroke: '#ffffff',
                strokeWidth: Math.max(1, 2 / zoom),
                originX: 'center',
                originY: 'center',
                hasControls: false,
                hasBorders: false,
                selectable: true,
                evented: true,
                _vertexHandle: true,
                _polygon: polygon,
                _vertexIndex: i
            });
            this.canvas.add(handle);
            return handle;
        });

        this.requestRender();
    }

    removeVertexHandles() {
        if (!this.vertexHandles) return;
        this.vertexHandles.forEach(h => this.canvas.remove(h));
        this.vertexHandles = null;

        // Re-enable transform controls and bitmap cache on the previously-edited polygon
        if (this.selectedObject && this.selectedObject.type === 'polygon') {
            this.selectedObject.set({
                hasControls: true,
                hasBorders: true,
                lockMovementX: false,
                lockMovementY: false,
                objectCaching: true,
                dirty: true
            });
            this.requestRender();
        }
    }

    updatePolygonVertex(handle, shiftKey = false) {
        const polygon = handle._polygon;
        const i = handle._vertexIndex;
        if (!polygon || i === undefined) return;

        const worldPoints = this.polygonCanvasPoints(polygon);
        const prevIdx = (i - 1 + worldPoints.length) % worldPoints.length;
        const anchorPt = worldPoints[prevIdx] || null;

        // Topological + Shift-45° + O(1) edge snap, excluding the polygon being reshaped
        const raw = { x: handle.left, y: handle.top };
        const snapped = this.resolveDrawPoint(raw, anchorPt, shiftKey, polygon);

        // Move handle to snapped position
        handle.set({ left: snapped.x, top: snapped.y });

        // Map world-space snapped point back into polygon-local vertex space
        const ox = polygon.pathOffset ? polygon.pathOffset.x : 0;
        const oy = polygon.pathOffset ? polygon.pathOffset.y : 0;
        if (typeof polygon.calcTransformMatrix === 'function' && fabric.util && typeof fabric.util.invertTransform === 'function') {
            const inv = fabric.util.invertTransform(polygon.calcTransformMatrix());
            const local = fabric.util.transformPoint(new fabric.Point(snapped.x, snapped.y), inv);
            polygon.points[i] = { x: local.x + ox, y: local.y + oy };
        } else {
            polygon.points[i] = {
                x: snapped.x - polygon.left + ox,
                y: snapped.y - polygon.top + oy
            };
        }

        // Force Fabric to recompute the polygon geometry
        polygon.set({ dirty: true });
        this.requestRender();
    }

    // ── Toast notification helper ────────────────────────────────
    showToast(message, type = 'info') {
        const container = document.getElementById('toast-container');
        if (!container) return;

        const icons = { success: '✓', error: '✕', info: 'ℹ' };
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.innerHTML = `<span class="toast-icon">${icons[type] || icons.info}</span><span>${message}</span>`;
        container.appendChild(toast);

        const dismiss = () => {
            toast.classList.add('removing');
            toast.addEventListener('animationend', () => toast.remove(), { once: true });
        };
        setTimeout(dismiss, 4000);
        toast.addEventListener('click', dismiss);
    }

    // ── Georeferencing controls ───────────────────────────────────

    initGeoControls() {
        this.applyGeoToInputs();
    }

    applyGeoToInputs() {
        const set = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.value = value;
        };
        set('venueCoords', `${this.geo.lat}, ${this.geo.lon}`);
        set('geoScale', this.geo.metresPerPixel.toFixed(4));
        set('geoRotation', this.geo.rotation);
        this.updateGeoReadout();
    }

    syncGeoFromInputs() {
        const coordsEl = document.getElementById('venueCoords');
        if (coordsEl) {
            const parsed = this.parseCoordinates(coordsEl.value);
            if (parsed) {
                this.geo.lat = parsed.lat;
                this.geo.lon = parsed.lon;
            }
        }

        const scaleEl = document.getElementById('geoScale');
        if (scaleEl) {
            const scale = parseFloat(scaleEl.value);
            if (isFinite(scale) && scale > 0) this.geo.metresPerPixel = scale;
        }

        const rotEl = document.getElementById('geoRotation');
        if (rotEl) {
            const rot = parseFloat(rotEl.value);
            if (isFinite(rot)) this.geo.rotation = rot;
        }

        // The anchor defaults to the centre of the floor plan, which is where
        // the venue coordinate is assumed to sit until the user picks a point.
        if (!this.geo.anchorX && !this.geo.anchorY) {
            this.geo.anchorX = this.canvas.width / 2;
            this.geo.anchorY = this.canvas.height / 2;
        }
    }

    updateGeoReadout() {
        const el = document.getElementById('geoReadout');
        if (!el) return;
        const scale = this.geo.metresPerPixel;
        el.textContent = this.geo.calibrated
            ? `● Calibrated — 1 px = ${scale.toFixed(4)} m`
            : `○ Not calibrated — assuming 1 px = ${scale.toFixed(4)} m`;
        el.classList.toggle('geo-ok', this.geo.calibrated);
    }

    startCalibration() {
        this.calibrationPoints = [];
        this.clearCalibrationMarkers();
        this.setTool('calibrate');
        this.showDrawingHint('Calibrate scale: click two points a known distance apart on the plan.');
        this.showToast('Click the first of two points whose real distance you know', 'info');
    }

    handleCalibrationClick(pointer) {
        this.calibrationPoints.push({ x: pointer.x, y: pointer.y });
        this.addCalibrationMarker(pointer);

        if (this.calibrationPoints.length < 2) {
            this.showDrawingHint('Now click the second point.');
            return;
        }

        const [p1, p2] = this.calibrationPoints;
        const answer = prompt('How far apart are those two points, in metres?', '10');
        this.calibrationPoints = [];
        this.clearCalibrationMarkers();
        this.setTool('select');

        const metres = parseFloat(answer);
        if (!isFinite(metres) || metres <= 0) {
            this.showToast('Calibration cancelled', 'info');
            return;
        }

        try {
            this.geo.calibrateFromPoints(p1, p2, metres);
            this.applyGeoToInputs();
            this.showToast(`Scale set: 1 px = ${this.geo.metresPerPixel.toFixed(4)} m`, 'success');
        } catch (error) {
            this.showToast(error.message, 'error');
        }
    }

    startAnchorPick() {
        this.setTool('anchor');
        this.showDrawingHint('Click the point on the plan that matches the venue latitude/longitude.');
        this.showToast('Click the point matching your venue coordinates', 'info');
    }

    handleAnchorClick(pointer) {
        this.syncGeoFromInputs();
        this.geo.anchorX = pointer.x;
        this.geo.anchorY = pointer.y;
        this.setTool('select');
        this.clearCalibrationMarkers();
        this.addCalibrationMarker(pointer, '#0078d4', true);
        this.showToast(`Anchor set to ${this.geo.lat}, ${this.geo.lon}`, 'success');
        this.updateGeoReadout();
    }

    addCalibrationMarker(pointer, colour, persist) {
        const marker = new fabric.Circle({
            left: pointer.x,
            top: pointer.y,
            radius: Math.max(3, 7 / this.canvas.getZoom()),
            fill: colour || '#ff5c00',
            stroke: '#fff',
            strokeWidth: 1.5,
            originX: 'center',
            originY: 'center',
            selectable: false,
            evented: false,
            excludeFromExport: true
        });
        marker._calibrationMarker = true;
        marker._persistentMarker = !!persist;
        this.canvas.add(marker);
        this.canvas.renderAll();
    }

    clearCalibrationMarkers(includePersistent) {
        this.canvas.getObjects()
            .filter(o => o._calibrationMarker && (includePersistent || !o._persistentMarker))
            .forEach(o => this.canvas.remove(o));
        this.canvas.renderAll();
    }

    // ── UUID generator ───────────────────────────────────────────
    generateUUID() {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }

    parseCoordinates(str) {
        // The field is typed "lat, lon" (the order people read off a map), but
        // GeoJSON wants [lon, lat].
        const parts = String(str || '').split(',').map(v => parseFloat(v.trim()));
        if (parts.length !== 2 || !isFinite(parts[0]) || !isFinite(parts[1])) return null;
        return { lat: parts[0], lon: parts[1] };
    }

    // ── Canvas geometry -> WGS84 ──────────────────────────────────
    // Every exported coordinate goes through this.geo, so the output lands on
    // the real site instead of near [0, 0] off the coast of Africa.

    // Absolute canvas-space vertices of a Fabric polygon, honouring any move,
    // scale or rotation applied after it was drawn.
    polygonCanvasPoints(obj) {
        if (!obj || !obj.points) return [];
        const matrix = obj.calcTransformMatrix();
        const ox = obj.pathOffset ? obj.pathOffset.x : 0;
        const oy = obj.pathOffset ? obj.pathOffset.y : 0;
        return obj.points.map(p => {
            const t = fabric.util.transformPoint(
                new fabric.Point(p.x - ox, p.y - oy),
                matrix
            );
            return { x: t.x, y: t.y };
        });
    }

    // Absolute canvas-space corners of a Fabric rectangle.
    rectCanvasPoints(obj) {
        const c = obj.aCoords || obj.calcACoords();
        return [c.tl, c.tr, c.br, c.bl].map(p => ({ x: p.x, y: p.y }));
    }

    // Absolute canvas-space endpoints of a Fabric line. obj.x1/y1 are local and
    // stale once the line has been dragged, so go through the transform matrix.
    lineCanvasPoints(obj) {
        if (!obj) return [];
        if (typeof obj.calcLinePoints === 'function') {
            const local = obj.calcLinePoints();
            const matrix = obj.calcTransformMatrix();
            const a = fabric.util.transformPoint(new fabric.Point(local.x1, local.y1), matrix);
            const b = fabric.util.transformPoint(new fabric.Point(local.x2, local.y2), matrix);
            return [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
        }
        return [{ x: obj.x1, y: obj.y1 }, { x: obj.x2, y: obj.y2 }];
    }

    centreCanvasPoint(obj) {
        if (!obj) return { x: 0, y: 0 };
        const c = obj.getCenterPoint ? obj.getCenterPoint() : { x: obj.left, y: obj.top };
        return { x: c.x, y: c.y };
    }

    canvasPointsToRing(points) {
        if (!points || points.length < 3) return null;
        const ring = points.map(p => this.geo.toLonLat(p.x, p.y));
        return window.geoUtils.toCounterClockwise(ring);
    }

    // Outer ring of a unit, as [[lon, lat], ...]. Returns null when the object
    // has no usable geometry rather than inventing a placeholder square.
    getObjectCoordinates(obj) {
        if (!obj) return null;
        const points = obj.type === 'polygon'
            ? this.polygonCanvasPoints(obj)
            : this.rectCanvasPoints(obj);
        const ring = this.canvasPointsToRing(points);
        return ring ? [ring] : null;
    }

    getDisplayPoint(obj) {
        if (!obj) return null;
        const c = this.centreCanvasPoint(obj);
        return { type: 'Point', coordinates: this.geo.toLonLat(c.x, c.y) };
    }

    getPointCoordinates(obj) {
        if (!obj) return null;
        const c = this.centreCanvasPoint(obj);
        return this.geo.toLonLat(c.x, c.y);
    }

    getLineCoordinates(obj) {
        const points = this.lineCanvasPoints(obj);
        if (points.length < 2) return null;
        return points.map(p => this.geo.toLonLat(p.x, p.y));
    }

    updateCounts() {
        const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
        set('levelCount', this.levels.length);
        set('unitCount', this.units.length);
        set('amenityCount', this.amenities.length);
        set('fixtureCount', this.fixtures.length);
        set('openingCount', this.openings.length);
        set('photoCount', (this.photos || []).length);
    }

    updateCanvasInfo(text) {
        const el = document.getElementById('canvasInfo');
        if (el) el.textContent = text;
    }
}

// Schema v3: IMDF WGS84 coordinates + native floorplan pixel georeferencing are
// the canonical persisted truth; viewport camera fits the 1:1 world-space plan.
IMDFBuilder.SCHEMA_VERSION = 3;

IMDFBuilder.CATEGORIES_BY_TYPE = {
    unit: [
        { value: 'room', label: 'Room' },
        { value: 'office', label: 'Office' },
        { value: 'conferenceroom', label: 'Conference Room' },
        { value: 'terrace', label: 'Terrace / Balcony' },
        { value: 'patio', label: 'Patio' },
        { value: 'lounge', label: 'Lounge / Living' },
        { value: 'kitchen', label: 'Kitchen' },
        { value: 'bedroom', label: 'Bedroom' },
        { value: 'walkway', label: 'Walkway / Corridor' },
        { value: 'hallway', label: 'Hallway' },
        { value: 'lobby', label: 'Lobby / Foyer' },
        { value: 'restroom', label: 'Restroom / Bath' },
        { value: 'restroom.unisex', label: 'Restroom (Unisex)' },
        { value: 'stairs', label: 'Stairs' },
        { value: 'elevator', label: 'Elevator' },
        { value: 'storage', label: 'Storage / Closet' },
        { value: 'nonpublic', label: 'Non-Public' },
        { value: 'unspecified', label: 'Unspecified' }
    ],
    amenity: [
        { value: 'seating', label: 'Seating / Desk' },
        { value: 'eatingdrinking', label: 'Dining / Refreshments' },
        { value: 'restroom', label: 'Restroom' },
        { value: 'elevator', label: 'Elevator' },
        { value: 'stairs', label: 'Stairs' },
        { value: 'reception.desk', label: 'Reception Desk' },
        { value: 'wifi', label: 'Wi-Fi' },
        { value: 'parking', label: 'Parking' },
        { value: 'unspecified', label: 'Unspecified' }
    ],
    fixture: [
        { value: 'wall', label: 'Wall / Partition' },
        { value: 'furniture', label: 'Furniture' },
        { value: 'desk', label: 'Desk / Counter' },
        { value: 'stairs', label: 'Staircase' },
        { value: 'vegetation', label: 'Planter / Vegetation' },
        { value: 'water', label: 'Water Feature / Plumbing' },
        { value: 'unspecified', label: 'Unspecified' }
    ],
    opening: [
        { value: 'pedestrian', label: 'Pedestrian Door' },
        { value: 'pedestrian.principal', label: 'Main Entrance Door' },
        { value: 'emergencyexit', label: 'Emergency Exit' },
        { value: 'service', label: 'Service Opening' },
        { value: 'door', label: 'Door (Generic)' },
        { value: 'unspecified', label: 'Unspecified' }
    ]
};

// Initialize the application
let app;
document.addEventListener('DOMContentLoaded', () => {
    app = new IMDFBuilder();
});

