// Minimal ZIP writer/reader (stored, uncompressed) for JunkSort backups.
// Photos are already JPEG-compressed, so "stored" entries keep backups fast.
(function () {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = table[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  const te = new TextEncoder();

  function dosTime(d) {
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    };
  }

  // Writer: add(name, Blob|string) then finish() -> Blob
  function ZipWriter() {
    const parts = [], central = [];
    let offset = 0, count = 0;
    const t = dosTime(new Date());
    this.add = async function (name, data) {
      const blob = typeof data === 'string' ? new Blob([te.encode(data)]) : data;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const crc = crc32(bytes);
      const nameB = te.encode(name);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, t.time, true); h.setUint16(12, t.date, true); h.setUint32(14, crc, true);
      h.setUint32(18, bytes.length, true); h.setUint32(22, bytes.length, true); h.setUint16(26, nameB.length, true); h.setUint16(28, 0, true);
      parts.push(h.buffer, nameB, blob);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, t.time, true); c.setUint16(14, t.date, true); c.setUint32(16, crc, true);
      c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true); c.setUint16(28, nameB.length, true);
      c.setUint32(42, offset, true);
      central.push(c.buffer, nameB);
      offset += 30 + nameB.length + bytes.length;
      count++;
      if (offset > 0xfff00000) throw new Error('Backup larger than 4 GB: export in parts.');
    };
    this.finish = function () {
      let size = 0;
      for (const p of central) size += p.byteLength;
      const e = new DataView(new ArrayBuffer(22));
      e.setUint32(0, 0x06054b50, true); e.setUint16(8, count, true); e.setUint16(10, count, true);
      e.setUint32(12, size, true); e.setUint32(16, offset, true);
      return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
    };
  }

  // Reader: returns [{name, blob()}] without loading the whole file into memory.
  async function readZip(file) {
    const tailLen = Math.min(file.size, 65557);
    const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a ZIP file');
    const count = tail.getUint16(eocd + 10, true);
    const cdSize = tail.getUint32(eocd + 12, true);
    const cdOff = tail.getUint32(eocd + 16, true);
    const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const td = new TextDecoder();
    const out = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged ZIP file');
      const method = cd.getUint16(p + 10, true);
      const csize = cd.getUint32(p + 20, true);
      const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      const lho = cd.getUint32(p + 42, true);
      const name = td.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
      p += 46 + nlen + xlen + clen;
      out.push({
        name, method,
        blob: async () => {
          const lh = new DataView(await file.slice(lho, lho + 30).arrayBuffer());
          const start = lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
          const raw = file.slice(start, start + csize);
          if (method === 0) return raw;
          if (method === 8 && typeof DecompressionStream !== 'undefined') {
            return new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
          }
          throw new Error('Unsupported ZIP compression for ' + name);
        }
      });
    }
    return out;
  }

  window.JSZipLite = { ZipWriter, readZip, crc32 };
})();
