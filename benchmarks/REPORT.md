# IMDF-Builder-for-Places Performance Benchmark Report

- **Dataset**: `two-story-apartment` (`concept-4-jamaican-beach-hotel`)
- **Baseline Captured**: `2026-12-27T19:10:02.616Z`
- **Optimized Captured**: `2026-12-27T19:20:54.465Z`
- **Photo Cache-Control**: `public, max-age=0` -> `public, max-age=31536000, immutable`

| Metric | Baseline | Optimized | Change |
| --- | ---: | ---: | ---: |
| Initial Concept Gallery Transfer (12 cards) | 7.28 MB | 116.6 KB | **-98.4%** |
| All 6 Collections Unique Thumbnails Transfer | 132.27 MB | 660.4 KB | **-99.5%** |
| Single Lightbox Photo Transfer | 911.4 KB | 213.5 KB | **-76.6%** |
| GET /api/projects (warm p95) | 0.806 ms | 0.543 ms | **-32.6%** |
| GET /api/projects/:id/photo-collections (warm p95) | 0.808 ms | 0.323 ms | **-60.0%** |
| GET /api/projects/two-story-apartment (wire bytes) | 21.0 KB | 2.1 KB | **-90.0%** |
| Eager JS Bundle Transfer on First Load | 803.4 KB | 473.1 KB | **-41.1%** |
| snapToEdge (200 pointer moves total) | 252.300 ms | 0.100 ms | **-100.0%** |
| snapToEdge (per-move p95) | 0.100 ms | 0.000 ms | **-100.0%** |
| snapToEdge GPU->CPU getImageData() calls (200 moves) | 200 | 0 | **-100.0%** |
| Gallery Card Hover (50 enter/leave cycles total) | 19.800 ms | 3.500 ms | **-82.3%** |
| Gallery Card Hover Fabric Group Rebuilds (50 cycles) | 100 | 0 | **-100.0%** |
| Level Switch Ground<->Top (10 round-trips total) | 61.200 ms | 42.300 ms | **-30.9%** |
| Level Switch Image Decodes (fabric.Image.fromURL) | 20 | 1 | **-95.0%** |
| Burst Window Resize (20 events synchronous cost) | 2.400 ms | 0.600 ms | **-75.0%** |
