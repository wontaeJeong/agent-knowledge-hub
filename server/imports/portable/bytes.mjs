// IPC Buffers and archive entries may be slices of larger backing stores.
export function exactArrayBuffer(bytes) {
  if (bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}
