import { writeFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';

export function writeZip(destination, files) {
  const records = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;

  for (const path of [...files.keys()].sort()) {
    const name = Buffer.from(path, 'utf8');
    // Info-ZIP readers may otherwise recode a DOS filename using the local code page.
    const extra = Buffer.alloc(name.length === path.length ? 0 : 9 + name.length);
    if (extra.length) {
      extra.writeUInt16LE(0x7075, 0);
      extra.writeUInt16LE(extra.length - 4, 2);
      extra[4] = 1;
      extra.writeUInt32LE(crc32(name), 5);
      name.copy(extra, 9);
    }
    const data = files.get(path);
    const compressed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // DEFLATE
    local.writeUInt16LE(0x0021, 12); // 1980-01-01 00:00:00
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    records.push(local, name, extra, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix host, ZIP 2.0
    local.copy(central, 6, 4); // Shared fields through extra field length
    central.writeUInt32LE(0o100644 * 65536, 38); // Regular file, readable after Unix extraction
    central.writeUInt32LE(offset, 42);
    directory.push(central, name, extra);
    directorySize += central.length + name.length + extra.length;
    offset += local.length + name.length + extra.length + compressed.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(destination, Buffer.concat([...records, ...directory, end]));
}
