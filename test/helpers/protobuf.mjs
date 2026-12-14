/**
 * Minimal wire-level Protobuf writer for test fixtures.
 * Supports varints, tags, strings, length-delimited messages, and google.protobuf.Timestamp/Duration.
 */
export function encodeVarint(value) {
  let v = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(Math.trunc(value)));
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

export function encodeTag(fieldNumber, wireType) {
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType & 0x07));
}

export function encodeLengthDelimited(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(buf.length), buf]);
}

export function encodeString(fieldNumber, text) {
  return encodeLengthDelimited(fieldNumber, Buffer.from(String(text), 'utf8'));
}

export function encodeVarintField(fieldNumber, value) {
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

export function encodeField(fieldNumber, wireType, payload) {
  if (wireType === 2) {
    return encodeLengthDelimited(fieldNumber, payload);
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeTag(fieldNumber, wireType), buf]);
}

/**
 * Encode a google.protobuf.Timestamp / Duration message body:
 *   field 1 = seconds (varint, omitted if 0)
 *   field 2 = nanos   (varint, omitted if 0)
 */
export function encodeTimestamp(seconds, nanos = 0) {
  const parts = [];
  if (seconds) parts.push(encodeVarintField(1, seconds));
  if (nanos) parts.push(encodeVarintField(2, nanos));
  return Buffer.concat(parts);
}

export function encodeTimestampField(fieldNumber, seconds, nanos = 0) {
  return encodeLengthDelimited(fieldNumber, encodeTimestamp(seconds, nanos));
}

export class ProtobufWriter {
  static encodeVarint(value) {
    return encodeVarint(value);
  }
  static encodeTag(fieldNumber, wireType) {
    return encodeTag(fieldNumber, wireType);
  }
  static encodeString(fieldNumber, text) {
    return encodeString(fieldNumber, text);
  }
  static encodeLengthDelimited(fieldNumber, payload) {
    return encodeLengthDelimited(fieldNumber, payload);
  }
  static encodeVarintField(fieldNumber, value) {
    return encodeVarintField(fieldNumber, value);
  }
  static encodeField(fieldNumber, wireType, payload) {
    return encodeField(fieldNumber, wireType, payload);
  }
  static encodeTimestamp(seconds, nanos = 0) {
    return encodeTimestamp(seconds, nanos);
  }
  static encodeTimestampField(fieldNumber, seconds, nanos = 0) {
    return encodeTimestampField(fieldNumber, seconds, nanos);
  }
}
