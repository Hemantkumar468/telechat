import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.resolve(__dirname, '..', 'public');

const logoSvgPath = path.join(publicDir, 'logo.svg');
const faviconSvgPath = path.join(publicDir, 'favicon.svg');

const logoSvgBuffer = fs.readFileSync(logoSvgPath);
const faviconSvgBuffer = fs.readFileSync(faviconSvgPath);

async function renderTransparentIcon(svgBuffer, size, innerScale, outFile) {
  const innerSize = Math.round(size * innerScale);
  const offset = Math.round((size - innerSize) / 2);

  const renderedInner = await sharp(svgBuffer, { density: 384 })
    .resize(innerSize, innerSize, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  await sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: renderedInner, top: offset, left: offset }])
    .png()
    .toFile(path.join(publicDir, outFile));
}

async function renderSolidBackedIcon(svgBuffer, size, innerScale, outFile) {
  const innerSize = Math.round(size * innerScale);
  const offset = Math.round((size - innerSize) / 2);

  const backdropSvg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="${size}" y2="${size}" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#17273A" />
          <stop offset="100%" stop-color="#0E1621" />
        </linearGradient>
      </defs>
      <rect width="${size}" height="${size}" fill="url(#bg)" />
    </svg>
  `);

  const renderedInner = await sharp(svgBuffer, { density: 384 })
    .resize(innerSize, innerSize, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  await sharp(backdropSvg)
    .composite([{ input: renderedInner, top: offset, left: offset }])
    .png()
    .toFile(path.join(publicDir, outFile));
}

async function renderOpenGraphBanner(svgBuffer, outFile) {
  const width = 1200;
  const height = 630;

  const bgAndTextSvg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <defs>
        <radialGradient id="glow" cx="50%" cy="28%" r="68%">
          <stop offset="0%" stop-color="#1D354F" />
          <stop offset="100%" stop-color="#0E1621" />
        </radialGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="url(#glow)" />
      <rect x="44" y="44" width="1112" height="542" rx="32" fill="#17212B" stroke="#243547" stroke-width="2" />
      <text
        x="600"
        y="402"
        text-anchor="middle"
        font-family="Inter, Segoe UI, Arial, sans-serif"
        font-size="68"
        font-weight="700"
        fill="#F5F5F5"
        letter-spacing="-1"
      >TeleChat</text>
      <text
        x="600"
        y="462"
        text-anchor="middle"
        font-family="Inter, Segoe UI, Arial, sans-serif"
        font-size="30"
        font-weight="400"
        fill="#8FA3B8"
      >Fast, real-time messaging with Google Sign-In</text>
    </svg>
  `);

  const iconBuffer = await sharp(svgBuffer, { density: 384 })
    .resize(190, 190, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  await sharp(bgAndTextSvg)
    .composite([{ input: iconBuffer, top: 122, left: Math.round((width - 190) / 2) }])
    .png()
    .toFile(path.join(publicDir, outFile));
}

async function main() {
  // 32px PNG favicon generated from simplified 16px-friendly SVG
  await renderTransparentIcon(faviconSvgBuffer, 32, 0.94, 'favicon-32.png');

  // Home screen & PWA icons generated from full-colour logo SVG
  await renderSolidBackedIcon(logoSvgBuffer, 180, 0.68, 'apple-touch-icon.png');
  await renderTransparentIcon(logoSvgBuffer, 192, 0.86, 'icon-192.png');
  await renderTransparentIcon(logoSvgBuffer, 512, 0.86, 'icon-512.png');
  await renderSolidBackedIcon(logoSvgBuffer, 512, 0.64, 'icon-maskable.png');

  // 1200x630 Open Graph share image for WhatsApp / social links
  await renderOpenGraphBanner(logoSvgBuffer, 'og-image.png');

  console.log('Generated TeleChat branding PNG assets in client/public/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
