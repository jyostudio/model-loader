import { deflateSync } from 'node:zlib';
export const L = (v) => { const b = Buffer.alloc(9); b[0] = 0x4c; b.writeBigInt64LE(BigInt(v), 1); return b; };
export const I = (v) => { const b = Buffer.alloc(5); b[0] = 0x49; b.writeInt32LE(v, 1); return b; };
export const D = (v) => { const b = Buffer.alloc(9); b[0] = 0x44; b.writeDoubleLE(v, 1); return b; };
export const F = (v) => { const b = Buffer.alloc(5); b[0] = 0x46; b.writeFloatLE(v, 1); return b; };
export const S = (s) => { const d = Buffer.from(String(s), 'utf8'); const b = Buffer.alloc(5 + d.length); b[0] = 0x53; b.writeUInt32LE(d.length, 1); d.copy(b, 5); return b; };
export const R = (buf) => { const d = Buffer.from(buf); const b = Buffer.alloc(5 + d.length); b[0] = 0x52; b.writeUInt32LE(d.length, 1); d.copy(b, 5); return b; };
export function arr(type, values, compressed = false) {
  const width = type === 'd' || type === 'l' ? 8 : type === 'f' || type === 'i' ? 4 : 1;
  const raw = Buffer.alloc(values.length * width);
  values.forEach((v, i) => {
    const o = i * width;
    if (type === 'd') raw.writeDoubleLE(Number(v), o);
    else if (type === 'f') raw.writeFloatLE(Number(v), o);
    else if (type === 'i') raw.writeInt32LE(Number(v), o);
    else if (type === 'l') raw.writeBigInt64LE(BigInt(v), o);
    else raw[o] = Number(v);
  });
  const data = compressed ? deflateSync(raw) : raw;
  const head = Buffer.alloc(13);
  head[0] = type.charCodeAt(0);
  head.writeUInt32LE(values.length, 1);
  head.writeUInt32LE(compressed ? 1 : 0, 5);
  head.writeUInt32LE(data.length, 9);
  return Buffer.concat([head, data]);
}
export const arrD = (v, c=false) => arr('d', v, c);
export const arrF = (v, c=false) => arr('f', v, c);
export const arrI = (v, c=false) => arr('i', v, c);
export const arrL = (v, c=false) => arr('l', v, c);

/** child specs: [name, propsBuffers, children] */
export function buildNode(base, name, props, children = []) {
  const nameBuf = Buffer.from(name, 'ascii');
  const propBuf = Buffer.concat(props);
  let offset = base + 13 + nameBuf.length + propBuf.length;
  const childBufs = [];
  for (const child of children) {
    const built = buildNode(offset, child[0], child[1] || [], child[2] || []);
    childBufs.push(built.buf);
    offset = built.next;
  }
  if (children.length > 0) { childBufs.push(Buffer.alloc(13)); offset += 13; }
  const header = Buffer.alloc(13);
  header.writeUInt32LE(offset, 0);
  header.writeUInt32LE(props.length, 4);
  header.writeUInt32LE(propBuf.length, 8);
  header.writeUInt8(nameBuf.length, 12);
  return { buf: Buffer.concat([header, nameBuf, propBuf, ...childBufs]), next: offset };
}
export function makeFBX(rootChildren, version = 7400) {
  const magic = Buffer.from('Kaydara FBX Binary  \x00', 'latin1');
  const ver = Buffer.alloc(4); ver.writeUInt32LE(version);
  const header = Buffer.concat([magic, Buffer.from([0x1a, 0x00]), ver]);
  const bufs = [];
  let pos = header.length;
  for (const child of rootChildren) {
    const built = buildNode(pos, child[0], child[1] || [], child[2] || []);
    bufs.push(built.buf);
    pos = built.next;
  }
  bufs.push(Buffer.alloc(13));
  const buf = Buffer.concat([header, ...bufs]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}
export function pNode(name, type = 'KString', label = '', flags = '', value = '') {
  return ['P', [S(name), S(type), S(label), S(flags), typeof value === 'number' ? D(value) : S(value)], []];
}
