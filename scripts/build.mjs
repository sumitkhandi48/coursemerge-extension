import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { build as viteBuild } from "vite";
import esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");

function writeBundleLicenseNotices(bundles) {
  // Tailwind contributes CSS and Vite contributes its preload helper.
  const packageRoots = new Set([
    path.join(ROOT, "node_modules", "tailwindcss"),
    path.join(ROOT, "node_modules", "vite"),
  ]);
  for (const bundle of bundles) {
    for (const input of Object.keys(bundle.metafile.inputs)) {
      const file = input.replaceAll("\\", "/");
      const pkg = [...file.matchAll(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+/g)].at(-1);
      if (pkg) packageRoots.add(path.resolve(ROOT, file.slice(0, pkg.index + pkg[0].length)));
    }
  }

  const notices = [...packageRoots].sort().map((directory) => {
    const pkg = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    const files = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(?:licen[cs]e|copying|notice|copyright)/i.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const text = files.map((file) => readFileSync(path.join(directory, file), "utf8").trim());
    return [`${pkg.name} ${pkg.version} (${pkg.license ?? "see package notices"})`, ...text].join("\n\n");
  });
  writeFileSync(path.join(DIST, "THIRD_PARTY_BUNDLE_LICENSES.txt"), notices.join("\n\n---\n\n") + "\n");
}

/**
 * Generates minimal crisp Cobalt-branded PNG icons into public/icons so Chrome
 * Load unpacked always has valid 16/48/128 icons without external image tooling.
 */
function writeIconPng(outPath, size) {
  const width = size;
  const height = size;
  const raw = Buffer.alloc((width * 4 + 1) * height);

  const rBg = 49; // #3155F5
  const gBg = 85;
  const bBg = 245;

  const corner = Math.max(2, Math.round(size * 0.18));
  const pad = Math.max(2, Math.round(size * 0.22));
  const gap = Math.max(1, Math.round(size * 0.12));

  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      // Rounded-square alpha mask
      const dx = Math.max(0, corner - Math.min(x, width - 1 - x));
      const dy = Math.max(0, corner - Math.min(y, height - 1 - y));
      const inRounded = dx * dx + dy * dy <= corner * corner;

      if (!inRounded) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Draw crisp stacked document mark in near-white
      const inBackSheet =
        x >= pad &&
        x <= width - pad - gap &&
        y >= pad &&
        y <= height - pad - gap;
      const inFrontSheet =
        x >= pad + gap &&
        x <= width - pad &&
        y >= pad + gap &&
        y <= height - pad;
      const inFrontBorder =
        inFrontSheet &&
        (x === pad + gap ||
          x === width - pad ||
          y === pad + gap ||
          y === height - pad);

      if (inFrontSheet && !inFrontBorder) {
        raw[px] = 247;
        raw[px + 1] = 249;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else if (inFrontBorder) {
        raw[px] = 30;
        raw[px + 1] = 54;
        raw[px + 2] = 175;
        raw[px + 3] = 255;
      } else if (inBackSheet) {
        raw[px] = 186;
        raw[px + 1] = 203;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        raw[px] = rBg;
        raw[px + 1] = gBg;
        raw[px + 2] = bBg;
        raw[px + 3] = 255;
      }
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(crcBuf), 0);
    return Buffer.concat([len, t, data, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, png);
}

async function run() {
  const iconsDir = path.join(ROOT, "public", "icons");
  for (const sz of [16, 48, 128]) {
    const iconPath = path.join(iconsDir, `icon-${sz}.png`);
    if (!existsSync(iconPath)) {
      writeIconPng(iconPath, sz);
    }
  }

  // 1. Build popup.html and offscreen.html with Vite + Tailwind v4
  await viteBuild({
    configFile: path.join(ROOT, "vite.config.ts"),
  });

  // 2. Bundle background service worker as a single self-contained ESM file
  const background = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, "src/background/serviceWorker.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    outfile: path.join(DIST, "background.js"),
    metafile: true,
    alias: { "@": path.join(ROOT, "src") },
  });

  // 3. Bundle content script as a single self-contained IIFE (required for MV3 content scripts)
  const content = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, "src/content/contentScript.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    outfile: path.join(DIST, "content.js"),
    metafile: true,
    alias: { "@": path.join(ROOT, "src") },
  });

  // 4. Include extension metadata and distribution notices.
  cpSync(path.join(ROOT, "public/manifest.json"), path.join(DIST, "manifest.json"));
  cpSync(iconsDir, path.join(DIST, "icons"), { recursive: true });
  cpSync(path.join(ROOT, "LICENSE"), path.join(DIST, "LICENSE"));
  writeBundleLicenseNotices([background, content]);

  console.log("Built CourseMerge Chrome MV3 extension into", DIST);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
