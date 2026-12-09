// Packs PNG images into a Windows .ico file (PNG-compressed entries, supported since Windows Vista).
"use strict";

/** ``entries``: [{ size, png: Buffer }] (square, 1-256 px). Returns the .ico bytes. */
function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = header.length + dir.length;
  entries.forEach(({ size, png }, i) => {
    if (!(size >= 1 && size <= 256)) throw new Error(`Bad icon size ${size}`);
    const at = i * 16;
    dir.writeUInt8(size === 256 ? 0 : size, at); // width (0 = 256)
    dir.writeUInt8(size === 256 ? 0 : size, at + 1); // height
    dir.writeUInt8(0, at + 2); // palette colors
    dir.writeUInt8(0, at + 3); // reserved
    dir.writeUInt16LE(1, at + 4); // color planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(png.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

/** Reads an .ico directory: [{ size, bytes, offset }] (tests). */
function readIco(buf) {
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error("Not an .ico file");
  const n = buf.readUInt16LE(4);
  return Array.from({ length: n }, (_, i) => {
    const at = 6 + i * 16;
    return { size: buf.readUInt8(at) || 256, bytes: buf.readUInt32LE(at + 8), offset: buf.readUInt32LE(at + 12) };
  });
}

module.exports = { buildIco, readIco };
