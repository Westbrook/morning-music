#!/usr/bin/env node
/**
 * Morning Music — Zero-dependency validation & publication script.
 *
 * Single source of truth: suggestions.json + src/index.html + src/sw.js
 * Outputs:
 *   - index.html          (SSR hero + OG/Twitter tags + minified HTML/CSS/JS)
 *   - sw.js               (content-hashed shell cache + bounded art cache)
 *   - data/index.json     (compact switcher/archive/search index)
 *   - data/chunks/*.json  (minified lazy-loaded full entry chunks)
 *
 * Usage:
 *   node scripts/build.mjs                  # validate + build
 *   node scripts/build.mjs --validate-only  # validate suggestions.json only
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CHUNK_SIZE = 30;
const BG_HEX = "#0a0908";
const MIN_CONTRAST = 4.5;
const EXCLUDED_LINK_STATUSES = new Set(["rotten", "expired", "dead", "broken", "inactive"]);

const validateOnly = process.argv.includes("--validate-only");

// ── WCAG Contrast Helpers ──────────────────────────────────
function srgbToLin(c) {
  const n = c / 255;
  return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
}

function parseHexColor(hex) {
  if (typeof hex !== "string") return null;
  const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16)
  ];
}

function contrastRatio(hexA, hexB) {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return 0;
  const lum = ([r, g, bl]) =>
    0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(bl);
  const l1 = lum(a);
  const l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// ── Escaping & URL Helpers ─────────────────────────────────
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function resolveActiveUrl(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (value.active === false) return null;
    if (typeof value.status === "string" && EXCLUDED_LINK_STATUSES.has(value.status.toLowerCase())) {
      return null;
    }
    return typeof value.url === "string" ? value.url : null;
  }
  return null;
}

function resolveDesktopFocalPoint(entry) {
  const fp = entry && entry.artworkFocalPoint;
  if (!fp) return "50% 50%";
  if (typeof fp === "string") return fp;
  if (typeof fp === "object") {
    if (typeof fp.desktop === "string") return fp.desktop;
    if (typeof fp.x === "string" && typeof fp.y === "string") return `${fp.x} ${fp.y}`;
  }
  return "50% 50%";
}

function getPrimaryLink(entry) {
  const urls = entry.listenUrls || {};
  const bandcamp = resolveActiveUrl(urls.bandcamp);
  if (bandcamp) return { href: bandcamp, label: "Bandcamp" };
  const appleMusic = resolveActiveUrl(urls.appleMusic);
  if (appleMusic) return { href: appleMusic, label: "Apple Music" };
  return null;
}

function getSecondaryLink(entry) {
  const urls = entry.listenUrls || {};
  const candidates = [
    { key: "artistSite", label: "Artist Site" },
    { key: "physicalEdition", label: "Edition" },
    { key: "labelSite", label: "Label" },
    { key: "collaboratorSite", label: "Collaborator" }
  ];
  for (const { key, label } of candidates) {
    const href = resolveActiveUrl(urls[key]);
    if (href) return { href, label };
  }
  return null;
}

// ── Validation ─────────────────────────────────────────────
function validateEntries(entries) {
  const errors = [];
  const warnings = [];
  const seenIds = new Set();

  if (!Array.isArray(entries) || entries.length === 0) {
    errors.push("suggestions.json must be a non-empty JSON array.");
    return { errors, warnings };
  }

  entries.forEach((entry, i) => {
    const tag = `[#${i} ${entry?.id || "(no id)"}]`;
    for (const field of ["id", "dateSuggested", "track", "artist", "album", "intro", "artworkUrl"]) {
      if (!entry || typeof entry[field] !== "string" || !entry[field].trim()) {
        errors.push(`${tag} Missing required string field "${field}".`);
      }
    }

    if (entry?.id) {
      if (seenIds.has(entry.id)) errors.push(`${tag} Duplicate id "${entry.id}".`);
      seenIds.add(entry.id);
    }

    if (entry?.dateSuggested && !/^\d{4}-\d{2}-\d{2}$/.test(entry.dateSuggested)) {
      warnings.push(`${tag} dateSuggested "${entry.dateSuggested}" is not YYYY-MM-DD.`);
    }

    const artUrl = resolveActiveUrl(entry?.artworkUrl);
    if (artUrl) {
      try {
        new URL(artUrl);
      } catch {
        errors.push(`${tag} Invalid artworkUrl "${artUrl}".`);
      }
    }

    if (entry?.accent) {
      const ratio = contrastRatio(entry.accent, BG_HEX);
      if (ratio === 0) {
        errors.push(`${tag} Invalid hex accent "${entry.accent}".`);
      } else if (ratio < MIN_CONTRAST) {
        errors.push(
          `${tag} Accent ${entry.accent} has ${ratio.toFixed(2)}:1 contrast against ${BG_HEX} (minimum ${MIN_CONTRAST}:1 for WCAG AA).`
        );
      }
    } else {
      warnings.push(`${tag} Missing "accent" color; will fall back to default.`);
    }

    const embed = entry?.embed || {};
    if (!resolveActiveUrl(embed.iframeSrc) && !resolveActiveUrl(embed.previewUrl)) {
      warnings.push(`${tag} Has neither embed.iframeSrc nor embed.previewUrl.`);
    }
  });

  return { errors, warnings };
}

// ── Safe Zero-Dependency Minifiers ─────────────────────────
function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,>~])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

/**
 * Conservative, syntax-safe JS minifier: strips single-line comments (outside
 * strings/templates/regexes), strips block comments, and trims leading/trailing
 * whitespace per line while preserving newlines (so ASI never breaks).
 */
function minifyJs(js) {
  let out = "";
  let i = 0;
  const len = js.length;
  let state = "code"; // code | single | double | template | lineComment | blockComment | regex
  let escaped = false;
  let prevNonWs = "";

  const canPrecedeRegex = (ch) =>
    !ch || "(=,[!&|?:;{}\n+-*%^~<>".includes(ch);

  while (i < len) {
    const ch = js[i];
    const next = js[i + 1];

    if (state === "lineComment") {
      if (ch === "\n") {
        out += "\n";
        state = "code";
      }
      i++;
      continue;
    }

    if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (state === "single" || state === "double") {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if ((state === "single" && ch === "'") || (state === "double" && ch === '"')) {
        state = "code";
        prevNonWs = ch;
      }
      i++;
      continue;
    }

    if (state === "template") {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "`") {
        state = "code";
        prevNonWs = "`";
      }
      i++;
      continue;
    }

    if (state === "regex") {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "/") {
        state = "code";
        prevNonWs = "/";
      }
      i++;
      continue;
    }

    // state === "code"
    if (ch === "/" && next === "/") {
      state = "lineComment";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      state = "double";
      out += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      state = "template";
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && canPrecedeRegex(prevNonWs)) {
      state = "regex";
      out += ch;
      i++;
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) prevNonWs = ch;
    else if (ch === "\n") prevNonWs = "\n";
    i++;
  }

  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function minifyHtml(html) {
  const styles = [];
  const scripts = [];

  let work = html.replace(/<style>([\s\S]*?)<\/style>/g, (_, css) => {
    const idx = styles.push(minifyCss(css)) - 1;
    return `<style>__STYLE_${idx}__</style>`;
  });

  work = work.replace(/<script>([\s\S]*?)<\/script>/g, (_, js) => {
    const min = minifyJs(js);
    // Syntax-check every inline script via V8 before emitting
    new vm.Script(min);
    const idx = scripts.push(min) - 1;
    return `<script>__SCRIPT_${idx}__</script>`;
  });

  // Strip HTML comments and collapse inter-tag whitespace
  work = work
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n\s+/g, "\n")
    .replace(/>\n+</g, "><")
    .trim();

  work = work.replace(/__STYLE_(\d+)__/g, (_, idx) => styles[Number(idx)]);
  work = work.replace(/__SCRIPT_(\d+)__/g, (_, idx) => scripts[Number(idx)]);
  return work + "\n";
}

// ── Search Index & Chunking ────────────────────────────────
function buildSearchText(entry) {
  return [
    entry.track,
    entry.artist,
    entry.album,
    entry.label,
    entry.hometown,
    entry.recordingLocation,
    entry.recordingDate,
    entry.releaseYear,
    entry.dateSuggested,
    entry.intro,
    ...(Array.isArray(entry.members) ? entry.members.map((m) => m && m.name) : []),
    ...(Array.isArray(entry.genres) ? entry.genres : []),
    ...(Array.isArray(entry.instruments) ? entry.instruments : []),
    ...(Array.isArray(entry.sonicTags) ? entry.sonicTags : [])
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function computeShellHash(files) {
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full)) {
      hash.update(rel);
      hash.update(fs.readFileSync(full));
    }
  }
  return hash.digest("hex").slice(0, 8);
}

// ── Main ───────────────────────────────────────────────────
const suggestionsPath = path.join(ROOT, "suggestions.json");
const entries = JSON.parse(fs.readFileSync(suggestionsPath, "utf8"));

const { errors, warnings } = validateEntries(entries);
for (const w of warnings) console.warn(`⚠  ${w}`);
if (errors.length > 0) {
  for (const e of errors) console.error(`✖  ${e}`);
  process.exit(1);
}

console.log(`✓  Validated ${entries.length} entries in suggestions.json`);
if (validateOnly) process.exit(0);

// 1. Emit compact data/index.json and lazy data/chunks/*.json
const dataDir = path.join(ROOT, "data");
const chunksDir = path.join(dataDir, "chunks");
fs.mkdirSync(chunksDir, { recursive: true });

function isHolidayEntry(entry) {
  if (!entry) return false;
  if (entry.effect === "snow") return true;
  const genres = Array.isArray(entry.genres) ? entry.genres : [];
  const tags = Array.isArray(entry.sonicTags) ? entry.sonicTags : [];
  return (
    genres.some((g) => /holiday|christmas/i.test(g)) ||
    tags.some((t) => /holiday|christmas/i.test(t))
  );
}

const indexEntries = entries.map((entry, i) => ({
  id: entry.id,
  dateSuggested: entry.dateSuggested,
  track: entry.track,
  artist: entry.artist,
  album: entry.album,
  duration: entry.duration,
  releaseYear: entry.releaseYear,
  memberCount: Array.isArray(entry.members) ? entry.members.length : 0,
  artworkUrl: entry.artworkUrl,
  artworkFocalPoint: entry.artworkFocalPoint,
  accent: entry.accent,
  ...(isHolidayEntry(entry) ? { snow: true } : {}),
  chunk: Math.floor(i / CHUNK_SIZE),
  search: buildSearchText(entry)
}));

fs.writeFileSync(path.join(dataDir, "index.json"), JSON.stringify(indexEntries));

const totalChunks = Math.ceil(entries.length / CHUNK_SIZE);
for (let c = 0; c < totalChunks; c++) {
  const slice = entries.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
  fs.writeFileSync(path.join(chunksDir, `${c}.json`), JSON.stringify(slice));
}

// Remove any stale chunks from previous builds
for (const file of fs.readdirSync(chunksDir)) {
  const match = file.match(/^(\d+)\.json$/);
  if (match && Number(match[1]) >= totalChunks) {
    fs.unlinkSync(path.join(chunksDir, file));
  }
}

// 2. Render & minify index.html from src/index.html + entries[0]
const hero = entries[0];
const heroArtUrl = resolveActiveUrl(hero.artworkUrl) || "";
const heroOrigin = heroArtUrl ? new URL(heroArtUrl).origin : "";
const primaryLink = getPrimaryLink(hero);
const secondaryLink = getSecondaryLink(hero);

const preconnectOrigins = [];
if (heroOrigin) preconnectOrigins.push(heroOrigin);
const preconnectLinks = preconnectOrigins
  .map((origin) => `<link rel="preconnect" href="${escapeHtml(origin)}" crossorigin>`)
  .join("\n  ");

const ogTitle = `Morning Music — ${hero.artist}: ${hero.track}`;
const ogDescription = `Daily selections of trombone, electronics, and improvisation. Featuring ${hero.artist} — “${hero.track}” from ${hero.album}${hero.releaseYear ? ` (${hero.releaseYear})` : ""}.`;
const ogImageAlt = `Album artwork for ${hero.album} by ${hero.artist}`;
const heroArtistHtml = `${escapeHtml(hero.artist)} — <em>${escapeHtml(hero.album)}</em>${hero.releaseYear ? ` (${escapeHtml(hero.releaseYear)})` : ""}`;
const archiveCountLabel = `${entries.length} ${entries.length === 1 ? "record" : "records"}`;

const template = fs.readFileSync(path.join(ROOT, "src", "index.html"), "utf8");
const replacements = {
  "{{OG_TITLE}}": escapeHtml(ogTitle),
  "{{OG_DESCRIPTION}}": escapeHtml(ogDescription),
  "{{OG_IMAGE}}": escapeHtml(heroArtUrl),
  "{{OG_IMAGE_ALT}}": escapeHtml(ogImageAlt),
  "{{PRECONNECT_LINKS}}": preconnectLinks,
  "{{INITIAL_ACCENT}}": escapeHtml(hero.accent || "#d95b5b"),
  "{{HERO_BG_SRC}}": escapeHtml(heroArtUrl),
  "{{HERO_BG_FOCAL}}": escapeHtml(resolveDesktopFocalPoint(hero)),
  "{{HERO_TITLE}}": escapeHtml(hero.track),
  "{{HERO_ARTIST_HTML}}": heroArtistHtml,
  "{{HERO_NOTE}}": escapeHtml(hero.intro),
  "{{PRIMARY_LINK_HREF}}": escapeHtml(primaryLink ? primaryLink.href : "#"),
  "{{PRIMARY_LINK_LABEL}}": escapeHtml(primaryLink ? primaryLink.label : "Bandcamp"),
  "{{PRIMARY_LINK_HIDDEN}}": primaryLink ? "" : " hidden",
  "{{SECONDARY_LINK_HREF}}": escapeHtml(secondaryLink ? secondaryLink.href : "#"),
  "{{SECONDARY_LINK_LABEL}}": escapeHtml(secondaryLink ? secondaryLink.label : "Artist Site"),
  "{{SECONDARY_LINK_HIDDEN}}": secondaryLink ? "" : " hidden",
  "{{ARCHIVE_COUNT}}": escapeHtml(archiveCountLabel),
  "{{INITIAL_ENTRY_JSON}}": safeInlineJson(
    isHolidayEntry(hero) ? { ...hero, snow: true } : hero
  )
};

let renderedHtml = template;
for (const [token, value] of Object.entries(replacements)) {
  renderedHtml = renderedHtml.split(token).join(value);
}

const minifiedHtml = minifyHtml(renderedHtml);
fs.writeFileSync(path.join(ROOT, "index.html"), minifiedHtml);

// 3. Render & minify sw.js with content-hashed shell cache version
const shellFiles = [
  "src/index.html",
  "src/sw.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "fonts/dm-mono-400-latin-ext.woff2",
  "fonts/dm-mono-400-latin.woff2",
  "fonts/dm-sans-latin-ext.woff2",
  "fonts/dm-sans-latin.woff2",
  "fonts/instrument-serif-italic-latin-ext.woff2",
  "fonts/instrument-serif-italic-latin.woff2",
  "fonts/instrument-serif-latin-ext.woff2",
  "fonts/instrument-serif-latin.woff2"
];
const cacheVersion = computeShellHash(shellFiles);
const swTemplate = fs.readFileSync(path.join(ROOT, "src", "sw.js"), "utf8");
const swRendered = swTemplate.replace("{{CACHE_VERSION}}", cacheVersion);
const swMinified = minifyJs(swRendered) + "\n";
new vm.Script(swMinified);
fs.writeFileSync(path.join(ROOT, "sw.js"), swMinified);

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

// 4. Minify optional lazy vendor modules (not precached in sw.js)
const vendorSrc = path.join(ROOT, "src", "vendor", "snow-fall.js");
if (fs.existsSync(vendorSrc)) {
  const vendorOutDir = path.join(ROOT, "vendor");
  fs.mkdirSync(vendorOutDir, { recursive: true });
  const snowMin = minifyJs(fs.readFileSync(vendorSrc, "utf8")) + "\n";
  new vm.Script(snowMin);
  fs.writeFileSync(path.join(vendorOutDir, "snow-fall.js"), snowMin);
  console.log(`✓  Built vendor/snow-fall.js (${kb(Buffer.byteLength(snowMin))}) — lazy-loaded for holiday entries`);
}

// Report sizes
const indexHtmlSize = fs.statSync(path.join(ROOT, "index.html")).size;
const dataIndexSize = fs.statSync(path.join(dataDir, "index.json")).size;
const chunk0Size = fs.statSync(path.join(chunksDir, "0.json")).size;
const swSize = fs.statSync(path.join(ROOT, "sw.js")).size;

console.log(`✓  Built index.html (${kb(indexHtmlSize)}) — hero: "${hero.track}" by ${hero.artist}`);
console.log(`✓  Built data/index.json (${kb(dataIndexSize)}) + ${totalChunks} chunk(s) (chunk 0: ${kb(chunk0Size)})`);
console.log(`✓  Built sw.js (${kb(swSize)}) — shell cache: morning-music-shell-${cacheVersion}`);
