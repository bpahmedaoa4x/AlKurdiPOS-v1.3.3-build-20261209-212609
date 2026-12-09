const fs = require('fs');
const path = require('path');

const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });

// v1.2.7 ships the branded multi-resolution icon generated from the supplied Stitch asset.
const suppliedIcon = path.join(outDir, 'icon.ico');
if (fs.existsSync(suppliedIcon) && fs.statSync(suppliedIcon).size > 4096) {
  console.log('Using supplied AlKurdiPOS branded multi-resolution icon.');
  process.exit(0);
}

const size = 256;
const pixelDataSize = size * size * 4;
const maskRowBytes = Math.ceil(size / 32) * 4;
const maskSize = maskRowBytes * size;
const bmpHeaderSize = 40;
const imageBytes = bmpHeaderSize + pixelDataSize + maskSize;

const buf = Buffer.alloc(6 + 16 + imageBytes, 0);

// ICO Header
buf.writeUInt16LE(0, 0);
buf.writeUInt16LE(1, 2);
buf.writeUInt16LE(1, 4);

// Directory Entry (0 means 256px in ICO format)
buf.writeUInt8(0, 6);
buf.writeUInt8(0, 7);
buf.writeUInt8(0, 8);
buf.writeUInt8(0, 9);
buf.writeUInt16LE(1, 10);
buf.writeUInt16LE(32, 12);
buf.writeUInt32LE(imageBytes, 14);
buf.writeUInt32LE(22, 18);

// BITMAPINFOHEADER
const dibOffset = 22;
buf.writeUInt32LE(bmpHeaderSize, dibOffset);
buf.writeInt32LE(size, dibOffset + 4);
buf.writeInt32LE(size * 2, dibOffset + 8);
buf.writeUInt16LE(1, dibOffset + 12);
buf.writeUInt16LE(32, dibOffset + 14);
buf.writeUInt32LE(0, dibOffset + 16);
buf.writeUInt32LE(pixelDataSize + maskSize, dibOffset + 20);

const pixelOffset = dibOffset + bmpHeaderSize;
const center = (size - 1) / 2;

for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const idx = pixelOffset + (y * size + x) * 4;
    const dx = Math.abs(x - center);
    const dy = Math.abs(y - center);
    const dist = Math.sqrt(dx * dx + dy * dy);

    // Royal Burgundy (#5B1B22) & Warm Gold (#C8A97E)
    let r = 0x5B, g = 0x1B, b = 0x22, a = 0xFF;

    if (dist > 122) {
      a = 0x00; r = 0; g = 0; b = 0;
    } else if (dist > 110) {
      r = 0xC8; g = 0xA9; b = 0x7E;
    } else if ((dx < 22 && dy < 72) || (dy < 22 && dx < 72)) {
      r = 0xF5; g = 0xEC; b = 0xDC;
    }

    buf[idx] = b;
    buf[idx + 1] = g;
    buf[idx + 2] = r;
    buf[idx + 3] = a;
  }
}

fs.writeFileSync(path.join(outDir, 'icon.ico'), buf);
console.log('Generated 256x256 icon at build/icon.ico');
