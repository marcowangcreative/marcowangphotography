#!/usr/bin/env node
// Build responsive AVIF/WebP/JPEG derivatives for gallery pages and
// rewrite <img> tags to <picture> with srcset, dimensions, and lazy loading.
// Originals stay in place. Derivatives live in a sibling mw-src/ folder.
// Idempotent: images already marked data-orig are left as authored.

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join, basename, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const WIDTHS = [640, 960, 1280, 1920, 2560, 3200];
const RASTER = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.tif', '.tiff']);

const SIZE_RULES = [
  ['scattered-photo', '(max-width: 768px) 56vw, 36vw', 1],
  ['ds-asym-sub', '(max-width: 768px) 100vw, 28vw', 2],
  ['ds-asym-main', '(max-width: 768px) 100vw, 55vw', 2],
  ['ds-slider-framed', '(max-width: 768px) 92vw, 42vw', 3],
  ['ds-grid-three-across', '(max-width: 768px) 100vw, 33vw', 2],
  ['ds-grid-lv-trio', '(max-width: 768px) 100vw, 33vw', 2],
  ['ds-grid-lv-pair', '(max-width: 768px) 100vw, 50vw', 2],
  ['ds-grid-trio', '(max-width: 768px) 100vw, 34vw', 2],
  ['ds-masonry-2', '(max-width: 768px) 100vw, 48vw', 2],
  ['ds-grid-offset', '(max-width: 768px) 100vw, 46vw', 1],
  ['related-weddings', '(max-width: 768px) 80vw, 300px', 2],
  ['ds-full-img', '100vw', 1],
];

const cache = new Map();

function toUrl(rel) {
  return rel.split('/').map((seg) => seg.replace(/ /g, '%20')).join('/');
}

function parseAttrs(tag) {
  const body = tag.replace(/^<img\b\s*/i, '').replace(/\s*\/?>$/, '');
  const attrs = [];
  const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(body))) {
    const hasValue = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    attrs.push({ name: m[1], value: hasValue ? (m[2] ?? m[3] ?? m[4]) : null });
  }
  return attrs;
}

function attrMap(attrs) {
  const map = new Map();
  for (const a of attrs) map.set(a.name.toLowerCase(), a);
  return map;
}

function escAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// Attribute values copied from the source are already escaped. Re-escaping
// turns "&aacute;" into "&amp;aacute;".
function rawAttr(v) {
  return String(v).replace(/"/g, '&quot;');
}

function sizesFor(before) {
  const re = /class\s*=\s*"([^"]*)"/g;
  let bestIdx = -1;
  let bestSpec = -1;
  let sizes = '100vw';
  let token = '';
  let m;
  while ((m = re.exec(before))) {
    const tokens = m[1].split(/\s+/);
    for (const [name, value, spec] of SIZE_RULES) {
      if (!tokens.includes(name)) continue;
      if (m.index > bestIdx || (m.index === bestIdx && spec > bestSpec)) {
        bestIdx = m.index;
        bestSpec = spec;
        sizes = value;
        token = name;
      }
    }
  }
  return { sizes, token };
}

function targetWidths(originalWidth) {
  const widths = WIDTHS.filter((w) => w < originalWidth - 8);
  if (!widths.length || widths[widths.length - 1] !== originalWidth) {
    if (originalWidth > 0 && (widths.length === 0 || originalWidth - widths[widths.length - 1] > 80)) {
      widths.push(originalWidth);
    }
  }
  return [...new Set(widths)].sort((a, b) => a - b);
}

async function ensureDerivatives(absPath) {
  if (cache.has(absPath)) return cache.get(absPath);
  const job = (async () => {
    const input = await readFile(absPath);
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    let width = meta.width || 0;
    let height = meta.height || 0;
    if ((meta.orientation || 1) >= 5) [width, height] = [height, width];
    const widths = targetWidths(width);
    const dir = dirname(absPath);
    const outDir = join(dir, 'mw-src');
    await mkdir(outDir, { recursive: true });
    const stem = basename(absPath, extname(absPath));
    const variants = [];
    for (const w of widths) {
      const base = join(outDir, `${stem}.w${w}`);
      const files = {
        avif: `${base}.avif`,
        webp: `${base}.webp`,
        jpeg: `${base}.jpg`,
      };
      const need = [];
      for (const file of Object.values(files)) {
        try {
          const st = await stat(file);
          if (st.size < 32) need.push(file);
        } catch {
          need.push(file);
        }
      }
      if (need.length) {
        const resized = sharp(input, { failOn: 'none' }).rotate().resize({
          width: w,
          withoutEnlargement: true,
        });
        const tasks = [];
        if (need.includes(files.avif)) {
          tasks.push(resized.clone().avif({ quality: 62, effort: 2 }).toFile(files.avif));
        }
        if (need.includes(files.webp)) {
          tasks.push(resized.clone().webp({ quality: 84, effort: 4 }).toFile(files.webp));
        }
        if (need.includes(files.jpeg)) {
          tasks.push(resized.clone().jpeg({ quality: 82, mozjpeg: true }).toFile(files.jpeg));
        }
        await Promise.all(tasks);
      }
      variants.push({ width: w, ...files });
    }
    return { width, height, variants };
  })();
  cache.set(absPath, job);
  return job;
}

function relFromRoot(abs) {
  return relative(ROOT, abs).split('\\').join('/');
}

function srcsetFor(variants, key) {
  return variants
    .map((v) => `${toUrl(relFromRoot(v[key]))} ${v.width}w`)
    .join(', ');
}

function rewriteTag(tag, before, derived, absPath) {
  const attrs = parseAttrs(tag);
  const map = attrMap(attrs);
  const { sizes } = sizesFor(before);
  const { width, height, variants } = derived;
  if (!variants.length) return tag;

  const classAttr = map.get('class');
  const classTokens = classAttr && classAttr.value ? classAttr.value.split(/\s+/).filter(Boolean) : [];
  const pictureTokens = classTokens.filter((t) => t === 'framed-slide' || t === 'active');
  const imgTokens = classTokens.filter((t) => t !== 'framed-slide' && t !== 'active');

  const drop = new Set(['src', 'srcset', 'sizes', 'width', 'height', 'class', 'data-orig', 'data-full']);
  const kept = attrs.filter((a) => !drop.has(a.name.toLowerCase()));

  const largest = variants[variants.length - 1];
  const fallback = variants.find((v) => v.width >= 1600) || largest;
  const loading = map.get('loading');
  const hasLoading = kept.some((a) => a.name.toLowerCase() === 'loading') || loading;
  if (!hasLoading) kept.push({ name: 'loading', value: 'lazy' });
  if (!kept.some((a) => a.name.toLowerCase() === 'decoding')) {
    kept.push({ name: 'decoding', value: 'async' });
  }

  const parts = [
    `src="${escAttr(toUrl(relFromRoot(fallback.jpeg)))}"`,
    `srcset="${escAttr(srcsetFor(variants, 'jpeg'))}"`,
    `sizes="${escAttr(sizes)}"`,
    `width="${width}"`,
    `height="${height}"`,
    `data-orig="${escAttr(toUrl(relFromRoot(absPath)))}"`,
    `data-full="${escAttr(toUrl(relFromRoot(largest.webp)))}"`,
  ];
  if (imgTokens.length) parts.push(`class="${escAttr(imgTokens.join(' '))}"`);
  for (const a of kept) {
    if (a.value === null) parts.push(a.name);
    else parts.push(`${a.name}="${rawAttr(a.value)}"`);
  }

  const img = `<img ${parts.join(' ')}>`;
  const pictureClass = pictureTokens.length ? ` class="${escAttr(pictureTokens.join(' '))}"` : '';
  return `<picture${pictureClass}><source type="image/avif" srcset="${escAttr(srcsetFor(variants, 'avif'))}" sizes="${escAttr(sizes)}"><source type="image/webp" srcset="${escAttr(srcsetFor(variants, 'webp'))}" sizes="${escAttr(sizes)}">${img}</picture>`;
}

function shouldSkip(tag, map) {
  const src = map.get('src')?.value || '';
  if (!src || src.startsWith('data:') || src.startsWith('http://') || src.startsWith('https://')) return true;
  if (src.includes('.svg') || src.includes('facebook.com')) return true;
  if (map.get('data-orig')) return true;
  if ((map.get('id')?.value || '') === 'lbImg') return true;
  return false;
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function processHtml(file) {
  const html = await readFile(file, 'utf8');
  const re = /<img\b[^>]*>/gi;
  const matches = [...html.matchAll(re)];
  const jobs = [];
  for (const m of matches) {
    const tag = m[0];
    const attrs = parseAttrs(tag);
    const map = attrMap(attrs);
    if (shouldSkip(tag, map)) continue;
    const src = decodeURIComponent(map.get('src').value.split('?')[0]);
    const abs = join(dirname(file), src);
    let st;
    try { st = await stat(abs); } catch { st = null; }
    const ext = extname(abs).toLowerCase();
    if (!st || !st.isFile() || !RASTER.has(ext)) continue;
    jobs.push(abs);
  }
  await mapPool([...new Set(jobs)], 4, async (abs) => {
    try {
      await ensureDerivatives(abs);
    } catch (err) {
      console.error(`  ! ${relative(ROOT, abs)}: ${err.message}`);
    }
  });

  let cursor = 0;
  let out = '';
  let changed = 0;
  let skipped = 0;
  const used = [];
  for (const m of matches) {
    const tag = m[0];
    const start = m.index;
    const before = html.slice(0, start);
    out += html.slice(cursor, start);
    const attrs = parseAttrs(tag);
    const map = attrMap(attrs);
    if (shouldSkip(tag, map)) {
      out += tag;
      skipped++;
      cursor = start + tag.length;
      continue;
    }
    const src = decodeURIComponent(map.get('src').value.split('?')[0]);
    const abs = join(dirname(file), src);
    let st;
    try { st = await stat(abs); } catch { st = null; }
    const ext = extname(abs).toLowerCase();
    if (!st || !st.isFile() || !RASTER.has(ext)) {
      out += tag;
      skipped++;
      cursor = start + tag.length;
      continue;
    }
    try {
      const derived = await ensureDerivatives(abs);
      out += rewriteTag(tag, before, derived, abs);
      const { sizes } = sizesFor(before);
      used.push({ abs, sizes, loading: map.get('loading')?.value || 'lazy', derived });
      changed++;
    } catch (err) {
      console.error(`  ! ${relative(ROOT, abs)}: ${err.message}`);
      out += tag;
      skipped++;
    }
    cursor = start + tag.length;
  }
  out += html.slice(cursor);
  if (changed) {
    // Promote the first eager full-bleed image to high fetch priority (LCP hero).
    let promoted = false;
    out = out.replace(/<img\b[^>]*>/gi, (tag) => {
      if (promoted) return tag;
      if (!/loading="eager"/i.test(tag)) return tag;
      if (!/sizes="100vw"/i.test(tag)) return tag;
      if (/fetchpriority=/i.test(tag)) { promoted = true; return tag; }
      promoted = true;
      return tag.replace(/<img\b/i, '<img fetchpriority="high"');
    });
    await writeFile(file, out);
  }
  return { changed, skipped, used, htmlBytes: Buffer.byteLength(out) };
}

function pickVariant(variants, target) {
  return variants.find((v) => v.width >= target) || variants[variants.length - 1];
}

function cssPx(sizes, viewport) {
  const parts = sizes.split(',').map((s) => s.trim());
  for (const part of parts) {
    const mq = part.match(/\(max-width:\s*(\d+)px\)\s+(\d+)(vw|px)/);
    if (mq) {
      const max = Number(mq[1]);
      const n = Number(mq[2]);
      if (viewport <= max) return mq[3] === 'px' ? n : (viewport * n) / 100;
      continue;
    }
    const plain = part.match(/^(\d+)(vw|px)$/);
    if (plain) return plain[2] === 'px' ? Number(plain[1]) : (viewport * Number(plain[1])) / 100;
  }
  return viewport;
}

async function fileSize(p) {
  try { return (await stat(p)).size; } catch { return 0; }
}

async function reportPage(file, info) {
  const groups = new Map();
  for (const item of info.used) {
    const key = item.abs;
    if (!groups.has(key)) groups.set(key, item);
    else {
      // Keep the larger requested slot if the same master is used twice.
      const prev = groups.get(key);
      if (cssPx(item.sizes, 1440) > cssPx(prev.sizes, 1440)) groups.set(key, item);
    }
  }
  let before = 0;
  let desktop = 0;
  let mobile = 0;
  let largest = 0;
  let eagerDesktop = 0;
  for (const item of groups.values()) {
    before += await fileSize(item.abs);
    const dTarget = Math.round(cssPx(item.sizes, 1440) * 2);
    const mTarget = Math.round(cssPx(item.sizes, 390) * 2);
    const dVar = pickVariant(item.derived.variants, dTarget);
    const mVar = pickVariant(item.derived.variants, mTarget);
    const dSize = await fileSize(dVar.avif);
    const mSize = await fileSize(mVar.avif);
    desktop += dSize;
    mobile += mSize;
    if ((item.loading || '') === 'eager') eagerDesktop += dSize;
    const big = item.derived.variants[item.derived.variants.length - 1];
    largest += await fileSize(big.avif);
  }
  // Originals referenced twice still download once; count unique masters.
  return { before, desktop, mobile, largest, eagerDesktop, images: groups.size };
}

async function main() {
  const files = ['gallery-cj.html', 'gallery-kc.html', 'gallery-kr.html', 'gallery-rd.html', 'gallery-mc.html', 'gallery-nyc.html']
    .map((f) => join(ROOT, f));
  console.log(`[optimize-galleries] ${files.length} pages`);
  const summary = {};
  for (const file of files) {
    const t0 = Date.now();
    const info = await processHtml(file);
    const weights = await reportPage(file, info);
    summary[basename(file)] = {
      ...weights,
      tags: info.changed,
      ms: Date.now() - t0,
    };
    const mb = (n) => (n / 1024 / 1024).toFixed(2);
    console.log(`  ${basename(file)}: ${info.changed} images, before ${mb(weights.before)} MB, desktop@2x avif ${mb(weights.desktop)} MB, mobile@2x avif ${mb(weights.mobile)} MB, largest-each ${mb(weights.largest)} MB (${Date.now() - t0}ms)`);
  }
  await writeFile('/tmp/gallery-weight-report.json', JSON.stringify(summary, null, 2));
  console.log('[optimize-galleries] done');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
