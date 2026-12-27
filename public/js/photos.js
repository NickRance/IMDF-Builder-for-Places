// Companion photo viewpoints manager for IMDF Builder for Places.
// Follows the Microsoft Places / Apple Maps pattern: core 16-file IMDF exports
// stay pure vector GeoJSON, while room-linked photo viewpoints live in a
// companion *.photos.geojson sidecar joined by immutable level_id & unit_id UUIDs.

class PhotoViewpointManager {
    constructor(app) {
        this.app = app;
        this.visible = true;
        this.activeUnitFilter = 'all';
        this.pendingUpload = null;
        this.currentFiltered = [];
        this.currentModalIndex = 0;
        this.hoveredId = null;
    }

    initUI() {
        const toggle = document.getElementById('togglePhotosVis');
        if (toggle) {
            toggle.addEventListener('change', (e) => {
                this.visible = !!e.target.checked;
                this.app.applyLevelVisibility();
            });
        }

        const uploadBtn = document.getElementById('uploadPhotoBtn');
        if (uploadBtn) {
            uploadBtn.addEventListener('click', () => this.uploadAndActivateTool());
        }

        const importBtn = document.getElementById('importPhotosBtn');
        const importInput = document.getElementById('importPhotosInput');
        if (importBtn && importInput) {
            importBtn.addEventListener('click', () => importInput.click());
            importInput.addEventListener('change', (e) => this.handleSidecarFileImport(e));
        }

        const exportBtn = document.getElementById('exportPhotosBtn');
        if (exportBtn) {
            exportBtn.addEventListener('click', () => this.exportSidecarGeoJSON());
        }

        this.initLightbox();
    }

    initLightbox() {
        const dialog = document.getElementById('photoLightbox');
        if (!dialog) return;

        // Safari fallback for <dialog closedby="any"> (Modern Web Guidance)
        if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
            const outside = (e) => {
                const r = dialog.getBoundingClientRect();
                return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            };
            let pressedOutside = false;
            dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
            dialog.addEventListener('pointerup', (e) => {
                if (pressedOutside && outside(e)) dialog.close();
            });
        }

        const prevBtn = document.getElementById('photoDlgPrev');
        const nextBtn = document.getElementById('photoDlgNext');
        if (prevBtn) prevBtn.addEventListener('click', () => this.openLightboxByIndex(this.currentModalIndex - 1));
        if (nextBtn) nextBtn.addEventListener('click', () => this.openLightboxByIndex(this.currentModalIndex + 1));

        dialog.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowLeft') this.openLightboxByIndex(this.currentModalIndex - 1);
            if (e.key === 'ArrowRight') this.openLightboxByIndex(this.currentModalIndex + 1);
        });
        dialog.addEventListener('close', () => { dialog.returnValue = ''; });
    }

    async uploadAndActivateTool() {
        const input = document.getElementById('photoUploadInput');
        const file = input && input.files && input.files[0];
        if (!file) {
            this.app.showToast('Select a photo file first', 'error');
            return;
        }
        const formData = new FormData();
        formData.append('photo', file);
        try {
            const res = await fetch('/api/upload-photo', { method: 'POST', body: formData });
            const result = await this.app.parseJsonResponse(res);
            if (!res.ok || !result.success) {
                this.app.showToast('Photo upload failed: ' + (result.error || `HTTP ${res.status}`), 'error');
                return;
            }
            this.pendingUpload = {
                uri: result.path,
                sha256: result.sha256,
                size_bytes: result.size_bytes,
                media_type: result.media_type,
                caption: file.name.replace(/\.[^.]+$/, '')
            };
            this.app.setTool('photo');
            this.app.showToast(
                result.deduplicated
                    ? 'Photo matched existing file — click on the floor plan to place pin'
                    : 'Photo uploaded — click on the floor plan to place pin',
                'success'
            );
        } catch (err) {
            this.app.showToast('Photo upload error: ' + err.message, 'error');
        }
    }

    // Build a symmetric camera-cone + circle pin so group.getCenterPoint()
    // always equals the exact standing point (x, y) regardless of heading.
    createFabricPin(x, y, headingDeg = 0, fovDeg = 70, indexLabel = '', active = false) {
        const rCone = 36;
        const rDot = 10;
        const pinColor = active ? '#d95d39' : '#0f6cbd';
        const coneFill = active ? 'rgba(217, 93, 57, 0.34)' : 'rgba(15, 108, 189, 0.24)';

        if (fabric.Path && fabric.Group) {
            const start = ((headingDeg - fovDeg / 2) - 90) * Math.PI / 180;
            const end = ((headingDeg + fovDeg / 2) - 90) * Math.PI / 180;
            const x1 = rCone * Math.cos(start);
            const y1 = rCone * Math.sin(start);
            const x2 = rCone * Math.cos(end);
            const y2 = rCone * Math.sin(end);
            const d = `M 0 0 L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rCone} ${rCone} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;

            const bounds = new fabric.Circle({
                left: 0, top: 0, radius: rCone,
                originX: 'center', originY: 'center',
                fill: 'rgba(0,0,0,0)', stroke: 'rgba(0,0,0,0)', strokeWidth: 0
            });
            const cone = new fabric.Path(d, {
                fill: coneFill,
                stroke: pinColor,
                strokeWidth: 1.2,
                originX: 'left',
                originY: 'top'
            });
            // Offset cone so its apex (0,0) aligns with the group center
            cone.set({
                left: Math.min(0, x1, x2),
                top: Math.min(0, y1, y2)
            });
            const dot = new fabric.Circle({
                left: 0, top: 0, radius: rDot,
                originX: 'center', originY: 'center',
                fill: pinColor, stroke: '#ffffff', strokeWidth: 2
            });
            const children = [bounds, cone, dot];
            if (indexLabel && fabric.Text) {
                const txt = new fabric.Text(String(indexLabel), {
                    left: 0, top: 0,
                    originX: 'center', originY: 'center',
                    fontSize: 10, fontWeight: 'bold',
                    fill: '#ffffff',
                    fontFamily: 'sans-serif'
                });
                children.push(txt);
            }
            return new fabric.Group(children, {
                left: x,
                top: y,
                originX: 'center',
                originY: 'center',
                hasControls: false,
                lockScalingX: true,
                lockScalingY: true,
                lockRotation: true,
                subTargetCheck: false
            });
        }

        // Minimal stub fallback for headless Node unit tests
        return new fabric.Circle({
            left: x,
            top: y,
            radius: rDot,
            originX: 'center',
            originY: 'center',
            fill: pinColor,
            stroke: '#ffffff',
            strokeWidth: 2
        });
    }

    // Ray-casting point-in-polygon to auto-associate a placed photo pin with an IMDF unit
    findContainingUnit(canvasX, canvasY, levelId) {
        const candidates = this.app.units.filter(u => !levelId || u.levelId === levelId);
        for (const u of candidates) {
            const obj = u.fabricObject;
            if (!obj) continue;
            const pts = obj.type === 'polygon'
                ? this.app.polygonCanvasPoints(obj)
                : this.app.rectCanvasPoints(obj);
            if (this.pointInPoly(canvasX, canvasY, pts)) {
                return u;
            }
        }
        return null;
    }

    pointInPoly(x, y, pts) {
        if (!pts || pts.length < 3) return false;
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
            const xi = pts[i].x, yi = pts[i].y;
            const xj = pts[j].x, yj = pts[j].y;
            const intersect = ((yi > y) !== (yj > y)) &&
                (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-12) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    addPhotoPin(opts) {
        const levelId = opts.levelId || (this.app.currentLevel && this.app.currentLevel.id) || null;
        const unit = opts.unitId
            ? this.app.units.find(u => u.id === opts.unitId)
            : this.findContainingUnit(opts.x, opts.y, levelId);

        const levelPhotosCount = this.app.photos.filter(p => p.levelId === levelId).length;
        const heading_deg = Number.isFinite(Number(opts.heading_deg)) ? Number(opts.heading_deg) : 0;
        const fov_deg = Number.isFinite(Number(opts.fov_deg)) ? Number(opts.fov_deg) : 70;

        const fabricObject = this.createFabricPin(
            opts.x, opts.y, heading_deg, fov_deg, String(levelPhotosCount + 1)
        );

        const record = {
            id: opts.id || this.app.generateUUID(),
            type: 'photo',
            levelId,
            unitId: unit ? unit.id : (opts.unitId || null),
            unitName: unit ? unit.name : (opts.unitName || 'Unassigned'),
            uri: opts.uri || '',
            media_type: opts.media_type || 'image/jpeg',
            size_bytes: opts.size_bytes || 0,
            sha256: opts.sha256 || null,
            duplicate_files: opts.duplicate_files || [],
            heading_deg,
            fov_deg,
            caption: opts.caption || '',
            fabricObject
        };
        fabricObject.imdfData = record;

        this.app.photos.push(record);
        this.app.canvas.add(fabricObject);
        return record;
    }

    refreshPinGraphic(record, active = false) {
        if (!record || !record.fabricObject) return;
        const oldObj = record.fabricObject;
        const center = this.app.centreCanvasPoint(oldObj);
        const levelPhotos = this.app.photos.filter(p => p.levelId === record.levelId);
        const idx = Math.max(0, levelPhotos.indexOf(record)) + 1;
        const wasSelected = this.app.selectedObject === oldObj;

        const nextObj = this.createFabricPin(
            center.x, center.y, record.heading_deg, record.fov_deg, String(idx), active
        );
        nextObj.imdfData = record;
        nextObj.set({
            visible: oldObj.visible,
            evented: oldObj.evented,
            selectable: oldObj.selectable
        });

        this.app.canvas.remove(oldObj);
        record.fabricObject = nextObj;
        this.app.canvas.add(nextObj);
        if (wasSelected) {
            this.app.selectedObject = nextObj;
            if (typeof this.app.canvas.setActiveObject === 'function') {
                this.app.canvas.setActiveObject(nextObj);
            }
        }
        this.app.canvas.renderAll();
    }

    placePhotoAtCanvasPoint(x, y) {
        if (!this.app.currentLevel) {
            this.app.showToast('Please select or add a level first', 'error');
            return;
        }
        const pending = this.pendingUpload;
        if (!pending || !pending.uri) {
            this.app.showToast('Upload a photo in the Photos panel first, then click on the floor plan', 'info');
            return;
        }
        const record = this.addPhotoPin({
            x, y,
            levelId: this.app.currentLevel.id,
            uri: pending.uri,
            sha256: pending.sha256,
            size_bytes: pending.size_bytes,
            media_type: pending.media_type,
            caption: pending.caption
        });
        this.pendingUpload = null;
        this.app.applyLevelVisibility();
        this.app.updateCounts();
        this.renderGallery();
        this.app.setTool('select');
        this.app.showToast(`Photo pin placed in ${record.unitName}`, 'success');
    }

    toSidecarGeoJSON() {
        const venueId = (this.app.venueId) || null;
        const buildingId = (this.app.buildingId) || null;
        const levelById = new Map(this.app.levels.map(l => [l.id, l]));
        const unitById = new Map(this.app.units.map(u => [u.id, u]));

        const features = this.app.photos.map(p => {
            const center = this.app.centreCanvasPoint(p.fabricObject);
            const coords = this.app.geo.toLonLat(center.x, center.y);
            const level = levelById.get(p.levelId);
            const unit = unitById.get(p.unitId);

            return {
                type: 'Feature',
                id: p.id,
                feature_type: 'media_viewpoint',
                geometry: {
                    type: 'Point',
                    coordinates: coords
                },
                properties: {
                    uri: p.uri,
                    media_type: p.media_type || 'image/jpeg',
                    size_bytes: p.size_bytes || 0,
                    sha256: p.sha256 || null,
                    duplicate_files: p.duplicate_files || [],
                    venue_id: venueId,
                    building_id: buildingId,
                    level_id: p.levelId || null,
                    level_ordinal: level ? level.ordinal : 0,
                    level_name: level ? level.name : '',
                    unit_id: unit ? unit.id : (p.unitId || null),
                    unit_name: unit ? unit.name : (p.unitName || 'Unassigned'),
                    unit_category: unit ? unit.category : null,
                    heading_deg: p.heading_deg,
                    fov_deg: p.fov_deg,
                    caption: { en: p.caption || '' }
                }
            };
        });

        return {
            type: 'FeatureCollection',
            imdf_sidecar_version: '1.0.0',
            extension: 'imdf:sidecar:imdf_builder:media_viewpoint#1.0.0',
            generated: new Date().toISOString(),
            venue_id: venueId,
            building_id: buildingId,
            features
        };
    }

    clearPhotos() {
        this.app.photos.forEach(p => {
            if (p.fabricObject) this.app.canvas.remove(p.fabricObject);
        });
        this.app.photos = [];
        this.activeUnitFilter = 'all';
        this.renderGallery();
    }

    importSidecarGeoJSON(fc) {
        if (!fc || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) {
            throw new Error('Invalid GeoJSON FeatureCollection');
        }
        this.clearPhotos();
        fc.features.forEach(f => {
            if (!f.geometry || f.geometry.type !== 'Point' || !Array.isArray(f.geometry.coordinates)) return;
            const [lon, lat] = f.geometry.coordinates;
            const pt = this.app.geo.toCanvas(lon, lat);
            const props = f.properties || {};
            const caption = typeof props.caption === 'object' && props.caption
                ? (props.caption.en || Object.values(props.caption)[0] || '')
                : (props.caption || '');

            this.addPhotoPin({
                id: f.id,
                x: pt.x,
                y: pt.y,
                levelId: props.level_id || null,
                unitId: props.unit_id || null,
                unitName: props.unit_name || 'Unassigned',
                uri: props.uri || '',
                media_type: props.media_type,
                size_bytes: props.size_bytes,
                sha256: props.sha256,
                duplicate_files: props.duplicate_files,
                heading_deg: props.heading_deg,
                fov_deg: props.fov_deg,
                caption
            });
        });
        this.app.applyLevelVisibility();
        this.app.updateCounts();
        this.renderGallery();
    }

    async handleSidecarFileImport(event) {
        const file = event.target.files && event.target.files[0];
        if (!file) return;
        try {
            const text = await file.text();
            const fc = JSON.parse(text);
            this.importSidecarGeoJSON(fc);
            this.app.showToast(`Imported ${this.app.photos.length} photo viewpoints`, 'success');
        } catch (err) {
            this.app.showToast('Import failed: ' + err.message, 'error');
        } finally {
            event.target.value = '';
        }
    }

    exportSidecarGeoJSON() {
        const fc = this.toSidecarGeoJSON();
        const blob = new Blob([JSON.stringify(fc, null, 2) + '\n'], { type: 'application/geo+json' });
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        const slug = (this.app.projectId || 'imdf-project').replace(/[^a-zA-Z0-9-]+/g, '-');
        a.href = url;
        a.download = `${slug}-photos.geojson`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
        this.app.showToast(`Exported ${fc.features.length} photo viewpoints`, 'success');
    }

    async saveSidecar(projectId) {
        if (!projectId) return;
        const fc = this.toSidecarGeoJSON();
        await fetch(`/api/projects/${projectId}/photos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fc)
        });
    }

    async loadSidecar(projectId) {
        if (!projectId) return;
        try {
            const res = await fetch(`/api/projects/${projectId}/photos`);
            if (!res.ok) return;
            const fc = await this.app.parseJsonResponse(res);
            if (fc && fc.type === 'FeatureCollection' && Array.isArray(fc.features) && fc.features.length > 0) {
                this.importSidecarGeoJSON(fc);
            } else {
                this.clearPhotos();
            }
        } catch {
            // Non-fatal if sidecar doesn't exist
        }
    }

    setHover(photoId, on) {
        const nextId = on ? photoId : null;
        if (this.hoveredId === nextId) return;
        const prev = this.hoveredId ? this.app.photos.find(p => p.id === this.hoveredId) : null;
        this.hoveredId = nextId;
        if (prev) this.refreshPinGraphic(prev, false);
        const curr = nextId ? this.app.photos.find(p => p.id === nextId) : null;
        if (curr) this.refreshPinGraphic(curr, true);

        const list = document.getElementById('photosGalleryList');
        if (list) {
            list.querySelectorAll('.photo-card').forEach(el => {
                el.classList.toggle('is-active', el.dataset.id === nextId);
            });
        }
    }

    openLightboxById(photoId) {
        const idx = this.currentFiltered.findIndex(p => p.id === photoId);
        if (idx >= 0) {
            this.openLightboxByIndex(idx);
        } else {
            const allIdx = this.app.photos.findIndex(p => p.id === photoId);
            if (allIdx >= 0) {
                this.currentFiltered = this.app.photos.slice();
                this.openLightboxByIndex(allIdx);
            }
        }
    }

    openLightboxByIndex(index) {
        const dialog = document.getElementById('photoLightbox');
        if (!dialog || !this.currentFiltered.length) return;

        this.currentModalIndex = (index + this.currentFiltered.length) % this.currentFiltered.length;
        const p = this.currentFiltered[this.currentModalIndex];
        const level = this.app.levels.find(l => l.id === p.levelId);
        const unit = this.app.units.find(u => u.id === p.unitId);
        const center = this.app.centreCanvasPoint(p.fabricObject);
        const [lon, lat] = this.app.geo.toLonLat(center.x, center.y);

        const titleEl = document.getElementById('photoDlgTitle');
        const imgEl = document.getElementById('photoDlgImg');
        const capEl = document.getElementById('photoDlgCaption');
        const metaEl = document.getElementById('photoDlgMeta');

        const unitName = unit ? unit.name : (p.unitName || 'Unassigned');
        const levelName = level ? level.name : '';
        if (titleEl) titleEl.textContent = `${unitName}${levelName ? ' — ' + levelName : ''} (${this.currentModalIndex + 1}/${this.currentFiltered.length})`;
        if (imgEl) {
            imgEl.src = p.uri;
            imgEl.alt = p.caption || unitName;
        }
        if (capEl) capEl.textContent = p.caption || '(No caption)';
        if (metaEl) {
            metaEl.textContent = `unit_id: ${p.unitId || 'none'}  |  level_id: ${p.levelId || 'none'}  |  coords: [${lon}, ${lat}]  |  heading: ${p.heading_deg}°  |  uri: ${p.uri}`;
        }

        if (!dialog.open && typeof dialog.showModal === 'function') {
            dialog.showModal();
        }
    }

    renderGallery() {
        const filtersEl = document.getElementById('photoUnitFilters');
        const listEl = document.getElementById('photosGalleryList');
        if (!filtersEl || !listEl) return;

        const currentLevelId = this.app.currentLevel && this.app.currentLevel.id;
        const showAll = this.app.levels.length <= 1 || !currentLevelId;
        const levelPhotos = showAll
            ? this.app.photos
            : this.app.photos.filter(p => p.levelId === currentLevelId);

        const unitMap = new Map();
        levelPhotos.forEach(p => {
            const unit = this.app.units.find(u => u.id === p.unitId);
            const uid = p.unitId || 'unassigned';
            const name = unit ? unit.name : (p.unitName || 'Unassigned');
            if (!unitMap.has(uid)) unitMap.set(uid, { name, count: 0 });
            unitMap.get(uid).count++;
        });

        if (this.activeUnitFilter !== 'all' && !unitMap.has(this.activeUnitFilter)) {
            this.activeUnitFilter = 'all';
        }

        filtersEl.innerHTML = '';
        if (levelPhotos.length > 0) {
            const allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'photo-chip';
            allBtn.setAttribute('aria-pressed', String(this.activeUnitFilter === 'all'));
            allBtn.textContent = `All (${levelPhotos.length})`;
            allBtn.addEventListener('click', () => { this.activeUnitFilter = 'all'; this.renderGallery(); });
            filtersEl.appendChild(allBtn);

            for (const [uid, info] of unitMap.entries()) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'photo-chip';
                chip.setAttribute('aria-pressed', String(this.activeUnitFilter === uid));
                chip.textContent = `${info.name} (${info.count})`;
                chip.addEventListener('click', () => { this.activeUnitFilter = uid; this.renderGallery(); });
                filtersEl.appendChild(chip);
            }
        }

        this.currentFiltered = this.activeUnitFilter === 'all'
            ? levelPhotos
            : levelPhotos.filter(p => (p.unitId || 'unassigned') === this.activeUnitFilter);

        listEl.innerHTML = '';
        if (this.currentFiltered.length === 0) {
            listEl.innerHTML = '<p class="hint">No photo viewpoints on this level yet.</p>';
            return;
        }

        this.currentFiltered.forEach((p, idx) => {
            const unit = this.app.units.find(u => u.id === p.unitId);
            const unitName = unit ? unit.name : (p.unitName || 'Unassigned');

            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'photo-card';
            card.dataset.id = p.id;

            const thumb = document.createElement('img');
            thumb.src = p.uri;
            thumb.alt = p.caption || unitName;
            thumb.loading = 'lazy';

            const info = document.createElement('div');
            info.className = 'photo-card-info';
            const badge = document.createElement('span');
            badge.className = 'photo-card-badge';
            badge.textContent = `#${idx + 1} · ${unitName}`;
            const cap = document.createElement('div');
            cap.className = 'photo-card-caption';
            cap.textContent = p.caption || p.uri;

            info.append(badge, cap);
            card.append(thumb, info);

            card.addEventListener('mouseenter', () => this.setHover(p.id, true));
            card.addEventListener('mouseleave', () => this.setHover(p.id, false));
            card.addEventListener('click', () => this.openLightboxByIndex(idx));
            listEl.appendChild(card);
        });
    }
}

if (typeof window !== 'undefined') {
    window.PhotoViewpointManager = PhotoViewpointManager;
}
