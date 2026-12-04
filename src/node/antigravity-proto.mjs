// A small protobuf wire reader for Antigravity's blobs. It reads fields by number and never needs a schema,
// so there is no protobuf dependency.

// `[{ field, wire, value }]` for a message. Varints (wire 0) carry their number, length-delimited fields
// (wire 2) carry a subarray of `buf`, fixed fields carry their raw bytes. Throws on a malformed message, so
// a format change shows up as an error instead of as zeros.
export function readFields(buf) {
  const out = [];
  let at = 0;
  const varint = () => {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (at >= buf.length) throw new Error('protobuf: truncated varint');
      const byte = buf[at++];
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return result;
      scale *= 128;
    }
    throw new Error('protobuf: varint too long');
  };
  while (at < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 0) throw new Error('protobuf: field number 0');
    if (wire === 0) out.push({ field, wire, value: varint() });
    else if (wire === 2) {
      const size = varint();
      if (at + size > buf.length) throw new Error('protobuf: truncated field');
      out.push({ field, wire, value: buf.subarray(at, at + size) });
      at += size;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > buf.length) throw new Error('protobuf: truncated field');
      out.push({ field, wire, value: buf.subarray(at, at + size) });
      at += size;
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
  }
  return out;
}

// The first length-delimited field with this number, or undefined.
export function bytesField(fields, field) {
  return fields.find((f) => f.field === field && f.wire === 2)?.value;
}

// A varint field's number, or 0 when it is absent (proto3 leaves zero out).
export function numberField(fields, field) {
  return fields.find((f) => f.field === field && f.wire === 0)?.value ?? 0;
}

export function stringField(fields, field) {
  const bytes = bytesField(fields, field);
  return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
}
