// O(W*H) Exact 2D Euclidean Nearest-Edge Distance Field (Felzenszwalb & Huttenlocher)
// Runs inside a Web Worker on floor-plan load (with synchronous fallback for Node VM tests)
// so mouse:move edge snapping is an O(1) Int16Array lookup with 0 getImageData() calls.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SnapField = api;
    // Web Worker message handler when loaded via `new Worker('/js/snap-worker.js')`
    if (
      typeof WorkerGlobalScope !== 'undefined' &&
      root instanceof WorkerGlobalScope &&
      typeof root.postMessage === 'function'
    ) {
      root.onmessage = function (e) {
        const msg = e.data || {};
        if (msg.type === 'build' && msg.rgbaBuffer) {
          const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
          const field = api.computeNearestEdgeField(
            rgba,
            msg.width,
            msg.height,
            msg.maxRadiusPx || 64,
            msg.darknessThreshold || 0.45
          );
          root.postMessage(
            {
              type: 'ready',
              jobId: msg.jobId,
              width: field.width,
              height: field.height,
              nearestXBuffer: field.nearestX.buffer,
              nearestYBuffer: field.nearestY.buffer
            },
            [field.nearestX.buffer, field.nearestY.buffer]
          );
        }
      };
    }
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const INF = 1e9;

  /**
   * Precomputes the exact nearest dark wall/edge pixel (x, y) within maxRadiusPx
   * for every pixel in an RGBA buffer in O(width * height) time.
   */
  function computeNearestEdgeField(rgba, width, height, maxRadiusPx = 64, darknessThreshold = 0.45) {
    const W = width | 0;
    const H = height | 0;
    const total = W * H;
    const nearestX = new Int16Array(total);
    const nearestY = new Int16Array(total);
    nearestX.fill(-1);
    nearestY.fill(-1);

    if (W <= 0 || H <= 0 || !rgba || rgba.length < total * 4) {
      return { width: W, height: H, nearestX, nearestY };
    }

    // brightness cutoff: (255 - brightness) / 255 > darknessThreshold
    // <=> r + g + b < 3 * 255 * (1 - darknessThreshold)
    const maxRgbSum = Math.floor(765 * (1 - darknessThreshold));

    // Pass 1: 1D horizontal squared distance & nearest X seed per row
    const rowDistSq = new Int32Array(total);
    const rowSeedX = new Int16Array(total);

    for (let y = 0; y < H; y++) {
      const rowOff = y * W;
      let lastDarkX = -1;

      for (let x = 0; x < W; x++) {
        const p4 = (rowOff + x) * 4;
        const a = rgba[p4 + 3];
        const rgbSum = rgba[p4] + rgba[p4 + 1] + rgba[p4 + 2];
        if (a > 64 && rgbSum < maxRgbSum) {
          lastDarkX = x;
          rowDistSq[rowOff + x] = 0;
          rowSeedX[rowOff + x] = x;
        } else if (lastDarkX >= 0) {
          const dx = x - lastDarkX;
          rowDistSq[rowOff + x] = dx * dx;
          rowSeedX[rowOff + x] = lastDarkX;
        } else {
          rowDistSq[rowOff + x] = INF;
          rowSeedX[rowOff + x] = -1;
        }
      }

      lastDarkX = -1;
      for (let x = W - 1; x >= 0; x--) {
        const idx = rowOff + x;
        if (rowDistSq[idx] === 0) {
          lastDarkX = x;
        } else if (lastDarkX >= 0) {
          const dx = lastDarkX - x;
          const d2 = dx * dx;
          if (d2 < rowDistSq[idx]) {
            rowDistSq[idx] = d2;
            rowSeedX[idx] = lastDarkX;
          }
        }
      }
    }

    // Pass 2: 1D vertical lower-envelope parabola transform per column
    const v = new Int32Array(H);
    const z = new Float32Array(H + 1);
    const g = new Int32Array(H);
    const sx = new Int16Array(H);
    const maxDistSq = maxRadiusPx * maxRadiusPx;

    for (let x = 0; x < W; x++) {
      let hasAny = false;
      for (let y = 0; y < H; y++) {
        const idx = y * W + x;
        const d2 = rowDistSq[idx];
        g[y] = d2;
        sx[y] = rowSeedX[idx];
        if (d2 < INF) hasAny = true;
      }
      if (!hasAny) continue;

      let k = 0;
      v[0] = 0;
      z[0] = -INF;
      z[1] = INF;

      for (let q = 1; q < H; q++) {
        if (g[q] >= INF) continue;
        while (k >= 0) {
          const vk = v[k];
          if (g[vk] >= INF) {
            k--;
            continue;
          }
          const s = ((g[q] + q * q) - (g[vk] + vk * vk)) / (2 * (q - vk));
          if (s <= z[k]) {
            k--;
          } else {
            k++;
            v[k] = q;
            z[k] = s;
            z[k + 1] = INF;
            break;
          }
        }
        if (k < 0) {
          k = 0;
          v[0] = q;
          z[0] = -INF;
          z[1] = INF;
        }
      }

      let envIdx = 0;
      for (let y = 0; y < H; y++) {
        while (z[envIdx + 1] < y) envIdx++;
        const bestY = v[envIdx];
        const gBest = g[bestY];
        if (gBest >= INF) continue;
        const dy = y - bestY;
        const distSq = dy * dy + gBest;
        if (distSq <= maxDistSq) {
          const outIdx = y * W + x;
          nearestX[outIdx] = sx[bestY];
          nearestY[outIdx] = bestY;
        }
      }
    }

    return { width: W, height: H, nearestX, nearestY };
  }

  return { computeNearestEdgeField };
});
