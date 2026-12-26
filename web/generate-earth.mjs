// Optional asset rebuild: node web/generate-earth.mjs (web and e2e/ownership
// dependencies, local Chromium). The app only needs the two checked-in WebPs.
// Made with Natural Earth, 1:110m Admin 0. Public domain:
// https://www.naturalearthdata.com/about/terms-of-use/
// Use only the combined land silhouette. No labels, ratings or project locations.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { chromium } from "../e2e/ownership/node_modules/playwright/index.mjs";

const source = new URL("./node_modules/three-globe/example/country-polygons/ne_110m_admin_0_countries.geojson", import.meta.url);
const bytes = await readFile(source);
if (createHash("sha256").update(bytes).digest("hex") !== "a4d67eac9c75d5b6f20170d2b07bb53ea791536b0c8e5ebae3ba94df093f76e0") {
  throw new Error("Review Natural Earth source before regenerating");
}
const rings = JSON.parse(bytes).features.flatMap(({ geometry: g }) =>
  g.type === "Polygon" ? g.coordinates : g.coordinates.flat());
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ offline: true });
  const images = await page.evaluate((rings) => {
    const context = (w, h) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      return canvas.getContext("2d");
    };
    const width = 1920, height = width / 2;
    const mask = context(width, height);
    // One fill makes shared country edges disappear, preserving inland holes.
    for (const ring of rings) {
      ring.forEach(([lon, lat], index) => {
        const x = (lon + 180) * width / 360, y = (90 - lat) * height / 180;
        if (index === 0) mask.moveTo(x, y);
        else mask.lineTo(x, y);
      });
      mask.closePath();
    }
    mask.fill();
    const blurred = context(width, height);
    blurred.filter = "blur(4px)";
    blurred.drawImage(mask.canvas, 0, 0);
    const coast = blurred.getImageData(0, 0, width, height).data;
    const pixels = mask.getImageData(0, 0, width, height).data;
    const map = context(width, height);
    const earth = map.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const k = 4 * (y * width + x);
        const land = pixels[k + 3] / 255;
        const edge = Math.abs(land - coast[k + 3] / 255);
        const dot = (x % 8 - 4) ** 2 + (y % 8 - 4) ** 2 < 4 ? 1 : 0;
        const grid = x % 80 === 0 || y % 80 === 0 ? 1 : 0;
        const cool = .5 + .5 * Math.cos(2 * Math.PI * y / height);
        earth.data[k]     =  5 + land * (22 + 16 * cool + 35 * dot) + edge * 100 + grid * 10;
        earth.data[k + 1] = 26 + land * (98 + 40 * cool + 45 * dot) + edge * 108 + grid * 29;
        earth.data[k + 2] = 37 + land * (86 + 38 * cool + 43 * dot) + edge * 104 + grid * 31;
        earth.data[k + 3] = 255;
      }
    }
    map.putImageData(earth, 0, 0);

    // Inverse orthographic projection of the resting pose (25° E, 26° N).
    // Both assets share the same graticule, shading is applied in CSS.
    const size = 768;
    const still = context(size, size);
    const image = still.createImageData(size, size);
    const angle = 26 * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++) {
        const x = (2 * i + 1) / size - 1, y = 1 - (2 * j + 1) / size;
        if (x * x + y * y > 1) continue;
        const z = Math.sqrt(1 - x * x - y * y);
        const u = Math.atan2(x, z * cos - y * sin) / (2 * Math.PI) + 205 / 360;
        const v = .5 - Math.asin(y * cos + z * sin) / Math.PI;
        const k = 4 * (Math.floor(v * height) * width + Math.floor((u + 1) % 1 * width));
        image.data.set(earth.data.subarray(k, k + 4), 4 * (j * size + i));
      }
    }
    still.putImageData(image, 0, 0);
    return [map, still].map(ctx => ctx.canvas.toDataURL("image/webp", .78));
  }, rings);
  for (const [i, name] of ["map", "still"].entries()) {
    if (!images[i].startsWith("data:image/webp;base64,")) throw new Error("WebP encoder unavailable");
    await writeFile(new URL(`./src/features/home/earth-${name}.webp`, import.meta.url),
      Buffer.from(images[i].split(",")[1], "base64"));
  }
} finally {
  await browser.close();
}
