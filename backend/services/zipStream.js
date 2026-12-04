/* global BigInt */
// Streams a folder as ONE zip archive, keeping its folder structure, without
// ever holding a file (or the archive) in memory: each file is read in chunks,
// deflated in chunks and yielded in chunks, so the HTTP response is written
// as it is produced and backpressure from a slow client slows the reading.
//
// No dependency on purpose: this module has no install step of its own (see
// CLAUDE.md), so it uses only what Node ships with (fs, zlib).
//
// Format notes (PKWARE APPNOTE):
// - Because the archive is written in one pass, every entry uses a "data
//   descriptor" (general-purpose flag bit 3): the CRC and sizes follow the
//   file data instead of preceding it. The central directory at the end has
//   the real values, which is what unzip/Explorer/Finder read.
// - Flag bit 11: file names are UTF-8.
// - Zip64 is used per entry when an entry is large (the sizes are known from
//   stat before the header is written), and for the end-of-archive records
//   when the archive passes the 32-bit/16-bit limits. `zip64Threshold` is a
//   parameter only so tests can exercise that path with small files.
const fsp = require('fs').promises;
const { constants } = require('fs');
const path = require('path');
const zlib = require('zlib');
const { openUnder, openRealDir, inside, MAX_DEPTH, OUTSIDE } = require('./jobFiles');

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const FLAGS = 0x0808; // bit 3 data descriptor, bit 11 UTF-8 names
const DEFAULT_ZIP64_THRESHOLD = 0xf0000000;
const MAX_U32 = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

// Incremental CRC-32: crc32(chunk2, crc32(chunk1)).
function crc32(buf, previous = 0) {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(mtime) {
  const d = mtime instanceof Date && !Number.isNaN(mtime.getTime()) ? mtime : new Date();
  const year = Math.max(1980, d.getFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  };
}

// Every regular file under rootDir (a real path, see realJobDir), as zip
// entries named `<prefix>/<relative/posix/path>`. Links are skipped - symbolic
// ones to a file or a folder, and files with a second name elsewhere - so an
// archive can never carry something from outside the folder it was asked for.
// So are names that could mean a path to whatever unpacks the archive. Sorted,
// so the archive order is stable. What the server is not allowed to read is
// left out and counted in `entries.unreadable`.
const UNSAFE_NAME = /[\\\x00-\x1f]/; // eslint-disable-line no-control-regex

async function listZipEntries(rootDir, prefix, { maxFiles = 100000 } = {}) {
  const root = path.resolve(rootDir);
  const entries = [];
  entries.unreadable = 0;
  const notAllowed = err => err.code === 'EACCES' || err.code === 'EPERM';
  async function walk(handle, relative, depth) {
    const dirents = await fsp.readdir(inside(handle), { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink() || UNSAFE_NAME.test(dirent.name)) continue;
      const rel = relative ? `${relative}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (depth >= MAX_DEPTH) continue;
        let child;
        try {
          child = await openRealDir(inside(handle, dirent.name), path.join(root, rel));
        } catch (err) {
          // gone or swapped for a link since the folder was read
          if (err.code === 'ENOENT' || err.code === OUTSIDE) continue;
          if (!notAllowed(err)) throw err;
          entries.unreadable++;
          continue;
        }
        try {
          await walk(child, rel, depth + 1);
        } finally {
          await child.close();
        }
      } else if (dirent.isFile()) {
        let stat;
        try {
          stat = await fsp.lstat(inside(handle, dirent.name));
          if (!stat.isFile() || stat.nlink > 1) continue;
          // found out now, not half-way through an archive
          await fsp.access(inside(handle, dirent.name), constants.R_OK);
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          if (!notAllowed(err)) throw err;
          entries.unreadable++;
          continue;
        }
        if (entries.length >= maxFiles) throw new Error('This job folder holds too many files to list.');
        entries.push({ name: prefix ? `${prefix}/${rel}` : rel, filePath: path.join(root, rel), root, size: stat.size, mtime: stat.mtime });
      }
    }
  }
  const top = await openRealDir(root);
  try {
    await walk(top, '', 0);
  } finally {
    await top.close();
  }
  return entries;
}

// Async generator of Buffers: the whole archive, in order. Throws if a file
// cannot be read part-way; the caller must then abort the response (a
// half-written archive has no central directory, so it never looks valid).
async function* zipStream(entries, { zip64Threshold = DEFAULT_ZIP64_THRESHOLD, level = 6 } = {}) {
  let offset = 0;
  const central = [];

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const { time, date } = dosDateTime(entry.mtime);
    const big = entry.size >= zip64Threshold;
    const headerOffset = offset;

    const extra = big ? Buffer.alloc(20) : Buffer.alloc(0);
    if (big) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2); // zeros: real sizes are in the data descriptor
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(big ? 45 : 20, 4);
    header.writeUInt16LE(FLAGS, 6);
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(0, 14); // crc: in the descriptor
    header.writeUInt32LE(big ? MAX_U32 : 0, 18);
    header.writeUInt32LE(big ? MAX_U32 : 0, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(extra.length, 28);
    yield header;
    yield nameBuf;
    if (extra.length) yield extra;
    offset += header.length + nameBuf.length + extra.length;

    let crc = 0;
    let usize = 0;
    let csize = 0;
    // Opened with the same checks as any job file: a file swapped for a link
    // since it was listed must not be followed out of the folder.
    const { handle } = await openUnder(entry.root, entry.filePath);
    const source = handle.createReadStream();
    const deflate = zlib.createDeflateRaw({ level });
    source.on('error', err => deflate.destroy(err));
    source.on('data', chunk => {
      crc = crc32(chunk, crc);
      usize += chunk.length;
    });
    source.pipe(deflate);
    try {
      for await (const chunk of deflate) {
        csize += chunk.length;
        yield chunk;
      }
    } finally {
      source.destroy();
      deflate.destroy();
    }
    offset += csize;
    if (!big && (usize > MAX_U32 || csize > MAX_U32)) {
      throw new Error(`${entry.name} grew past 4 GB while being archived`);
    }

    const descriptor = big ? Buffer.alloc(24) : Buffer.alloc(16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc, 4);
    if (big) {
      descriptor.writeBigUInt64LE(BigInt(csize), 8);
      descriptor.writeBigUInt64LE(BigInt(usize), 16);
    } else {
      descriptor.writeUInt32LE(csize, 8);
      descriptor.writeUInt32LE(usize, 12);
    }
    yield descriptor;
    offset += descriptor.length;

    central.push({ nameBuf, time, date, crc, csize, usize, headerOffset, big });
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const e of central) {
    const needsZip64 = e.big || e.headerOffset >= zip64Threshold;
    const extra = needsZip64 ? Buffer.alloc(28) : Buffer.alloc(0);
    if (needsZip64) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(e.usize), 4);
      extra.writeBigUInt64LE(BigInt(e.csize), 12);
      extra.writeBigUInt64LE(BigInt(e.headerOffset), 20);
    }
    const header = Buffer.alloc(46);
    header.writeUInt32LE(SIG_CENTRAL, 0);
    header.writeUInt16LE((3 << 8) | 45, 4); // made by: Unix, spec 4.5
    header.writeUInt16LE(needsZip64 ? 45 : 20, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(e.time, 12);
    header.writeUInt16LE(e.date, 14);
    header.writeUInt32LE(e.crc, 16);
    header.writeUInt32LE(needsZip64 ? MAX_U32 : e.csize, 20);
    header.writeUInt32LE(needsZip64 ? MAX_U32 : e.usize, 24);
    header.writeUInt16LE(e.nameBuf.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attributes
    header.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // regular file, rw-r--r--
    header.writeUInt32LE(needsZip64 ? MAX_U32 : e.headerOffset, 42);
    yield header;
    yield e.nameBuf;
    if (extra.length) yield extra;
    centralSize += header.length + e.nameBuf.length + extra.length;
  }
  offset += centralSize;

  const count = central.length;
  const zip64End = count >= 0xffff || centralStart >= zip64Threshold || centralSize >= zip64Threshold;
  if (zip64End) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(SIG_EOCD64, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeUInt32LE(0, 16);
    record.writeUInt32LE(0, 20);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(BigInt(centralSize), 40);
    record.writeBigUInt64LE(BigInt(centralStart), 48);
    yield record;
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(SIG_EOCD64_LOCATOR, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(offset), 8);
    locator.writeUInt32LE(1, 16);
    yield locator;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIG_EOCD, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(zip64End ? 0xffff : count, 8);
  end.writeUInt16LE(zip64End ? 0xffff : count, 10);
  end.writeUInt32LE(zip64End ? MAX_U32 : centralSize, 12);
  end.writeUInt32LE(zip64End ? MAX_U32 : centralStart, 16);
  end.writeUInt16LE(0, 20);
  yield end;
}

module.exports = { zipStream, listZipEntries, crc32 };
