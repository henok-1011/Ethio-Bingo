import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

// The free Render plan includes 5 GB of outbound bandwidth per month, so every
// text response is sent compressed and static files are cached hard.

const COMPRESSIBLE = /\.(?:css|js|mjs|json|map|svg|txt|webmanifest)$/i;
const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
const CACHE_WEEK = 'public, max-age=604800';
const JSON_MIN_BYTES = 1024;
const MAX_CACHED_FILES = 40;

/** Cache-Control for one file in the web build. */
export function assetCacheControl(filePath) {
  const p = filePath.replace(/\\/g, '/');
  // Vite puts a content hash in the file name, so these never change.
  if (p.includes('/assets/')) return CACHE_IMMUTABLE;
  // The call clips carry ?v=CLIP_VERSION in their URL.
  if (p.includes('/audio/calls/')) return CACHE_IMMUTABLE;
  if (p.includes('/sounds/')) return CACHE_WEEK;
  if (p.endsWith('index.html')) return 'no-cache';
  return CACHE_WEEK;
}

/**
 * Serves pre-gzipped copies of the build's text files. Express static alone
 * sends the 350 KB JS bundle as-is on every Telegram app open.
 */
export function gzipBuildAssets(root) {
  const rootDir = path.resolve(root);
  const cache = new Map();

  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();
    if (!COMPRESSIBLE.test(req.path)) return next();

    let rel;
    try {
      rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    } catch {
      return next();
    }
    if (!rel) return next();

    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir + path.sep)) return next();

    const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()];
    if (!type) return next();

    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile() || !stat.size) return next();

      const key = `${filePath}:${stat.mtimeMs}:${stat.size}`;
      let body = cache.get(key);
      if (!body) {
        try {
          body = gzipSync(fs.readFileSync(filePath), { level: 9 });
        } catch {
          return next();
        }
        if (cache.size >= MAX_CACHED_FILES) cache.clear();
        cache.set(key, body);
      }

      res.setHeader('Content-Type', type);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', assetCacheControl(filePath));
      res.setHeader('Content-Length', body.length);
      res.setHeader('Last-Modified', stat.mtime.toUTCString());
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    });
  };
}

/** Gzips JSON API responses above 1 KB. Game state is polled by the admin panel. */
export function gzipJson() {
  return (req, res, next) => {
    if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();

    const sendJson = res.json.bind(res);
    res.json = (body) => {
      if (res.headersSent) return sendJson(body);
      let text;
      try {
        text = JSON.stringify(body);
      } catch {
        return sendJson(body);
      }
      if (typeof text !== 'string' || Buffer.byteLength(text) < JSON_MIN_BYTES) {
        return sendJson(body);
      }
      const gzipped = gzipSync(Buffer.from(text), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', gzipped.length);
      return res.end(gzipped);
    };
    next();
  };
}
