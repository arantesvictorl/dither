// Gera icons/icon{16,32,48,128}.png (default) e icon-rec*.png (gravando,
// com dot vermelho) a partir de icons/source.png.
import sharp from "sharp";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const SOURCE = "icons/source.png";

if (!existsSync(SOURCE)) {
  console.error(`Source not found at ${SOURCE}`);
  process.exit(1);
}

await mkdir("icons", { recursive: true });

// Auto-trim a transparência do source e usa o conteúdo real,
// senão o logo fica minúsculo dentro do quadrado.
const trimmed = await sharp(SOURCE).trim().toBuffer();

const sizes = [16, 32, 48, 128];

for (const size of sizes) {
  const logo = await sharp(trimmed)
    .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();

  await sharp(logo).png().toFile(`icons/icon${size}.png`);
  console.log(`generated icons/icon${size}.png`);

  // Variante "gravando": dot vermelho no canto superior direito, com pequeno
  // halo branco pra garantir contraste em qualquer cor de fundo.
  const dotSize = Math.max(4, Math.round(size * 0.42));
  const haloSize = dotSize + Math.max(1, Math.round(size * 0.05));
  const overlay = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
      <circle cx="${size - haloSize / 2}" cy="${haloSize / 2}" r="${haloSize / 2}" fill="#fff"/>
      <circle cx="${size - haloSize / 2}" cy="${haloSize / 2}" r="${dotSize / 2}" fill="#ea4335"/>
    </svg>
  `.trim();

  await sharp(logo)
    .composite([{ input: Buffer.from(overlay) }])
    .png()
    .toFile(`icons/icon-rec${size}.png`);
  console.log(`generated icons/icon-rec${size}.png`);
}
