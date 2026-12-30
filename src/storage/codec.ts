/**
 * Versioned, zero-dependency synchronous binary codec for `sync_*` `Blob` columns and properties.
 *
 * Preserves `undefined`, `null`, `boolean`, safe-integer `number`, UTF-8 `string`, `Uint8Array`,
 * arrays, and plain objects across SQLite `BLOB` (Cloudflare D1) and IndexedDB without JSON/base64 loss.
 */

/** Any structured value supported by the versioned sync payload codec. */
export type CodecValue =
  | undefined
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | readonly CodecValue[]
  | { readonly [key: string]: CodecValue }

const CODEC_VERSION = 0x01
const TAG_UNDEFINED = 0x00
const TAG_NULL = 0x01
const TAG_FALSE = 0x02
const TAG_TRUE = 0x03
const TAG_INT = 0x04
const TAG_FLOAT = 0x05
const TAG_STRING = 0x06
const TAG_BYTES = 0x07
const TAG_ARRAY = 0x08
const TAG_OBJECT = 0x09

const utf8Encode = new TextEncoder()
const utf8Decode = new TextDecoder()

class Writer {
  private readonly chunks: Uint8Array[] = []
  private total = 0

  byte(b: number): void {
    this.chunks.push(new Uint8Array([b]))
    this.total += 1
  }

  uint32(n: number): void {
    const buf = new Uint8Array(4)
    new DataView(buf.buffer).setUint32(0, n, false)
    this.chunks.push(buf)
    this.total += 4
  }

  int64(n: number): void {
    const buf = new Uint8Array(8)
    new DataView(buf.buffer).setBigInt64(0, BigInt(n), false)
    this.chunks.push(buf)
    this.total += 8
  }

  float64(n: number): void {
    const buf = new Uint8Array(8)
    new DataView(buf.buffer).setFloat64(0, n, false)
    this.chunks.push(buf)
    this.total += 8
  }

  bytes(data: Uint8Array): void {
    this.uint32(data.byteLength)
    this.chunks.push(data)
    this.total += data.byteLength
  }

  string(text: string): void {
    this.bytes(utf8Encode.encode(text))
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.total)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }
}

class Reader {
  private offset = 0
  private readonly bytes: Uint8Array
  private readonly view: DataView

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  byte(): number {
    if (this.offset >= this.bytes.byteLength) throw new RangeError('Unexpected end of payload')
    return this.bytes[this.offset++]
  }

  uint32(): number {
    if (this.offset + 4 > this.bytes.byteLength) throw new RangeError('Unexpected end of payload')
    const val = this.view.getUint32(this.offset, false)
    this.offset += 4
    return val
  }

  int64(): number {
    if (this.offset + 8 > this.bytes.byteLength) throw new RangeError('Unexpected end of payload')
    const val = Number(this.view.getBigInt64(this.offset, false))
    this.offset += 8
    return val
  }

  float64(): number {
    if (this.offset + 8 > this.bytes.byteLength) throw new RangeError('Unexpected end of payload')
    const val = this.view.getFloat64(this.offset, false)
    this.offset += 8
    return val
  }

  slice(): Uint8Array {
    const len = this.uint32()
    if (this.offset + len > this.bytes.byteLength) throw new RangeError('Unexpected end of payload')
    const out = this.bytes.slice(this.offset, this.offset + len)
    this.offset += len
    return out
  }

  string(): string {
    return utf8Decode.decode(this.slice())
  }

  assertDone(): void {
    if (this.offset !== this.bytes.byteLength) {
      throw new RangeError(`Trailing bytes in payload: ${this.bytes.byteLength - this.offset}`)
    }
  }
}

function writeValue(out: Writer, value: unknown): void {
  if (value === undefined) {
    out.byte(TAG_UNDEFINED)
  } else if (value === null) {
    out.byte(TAG_NULL)
  } else if (typeof value === 'boolean') {
    out.byte(value ? TAG_TRUE : TAG_FALSE)
  } else if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      out.byte(TAG_INT)
      out.int64(value)
    } else {
      out.byte(TAG_FLOAT)
      out.float64(value)
    }
  } else if (typeof value === 'string') {
    out.byte(TAG_STRING)
    out.string(value)
  } else if (value instanceof Uint8Array) {
    out.byte(TAG_BYTES)
    out.bytes(value)
  } else if (Array.isArray(value)) {
    out.byte(TAG_ARRAY)
    out.uint32(value.length)
    for (const item of value) writeValue(out, item)
  } else if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    out.byte(TAG_OBJECT)
    out.uint32(entries.length)
    for (const [k, v] of entries) {
      out.string(k)
      writeValue(out, v)
    }
  } else {
    throw new TypeError(`Unsupported payload value type: ${typeof value}`)
  }
}

function readValue(input: Reader): CodecValue {
  const tag = input.byte()
  switch (tag) {
    case TAG_UNDEFINED: return undefined
    case TAG_NULL: return null
    case TAG_FALSE: return false
    case TAG_TRUE: return true
    case TAG_INT: return input.int64()
    case TAG_FLOAT: return input.float64()
    case TAG_STRING: return input.string()
    case TAG_BYTES: return input.slice()
    case TAG_ARRAY: {
      const len = input.uint32()
      const items: CodecValue[] = []
      for (let i = 0; i < len; i++) items.push(readValue(input))
      return items
    }
    case TAG_OBJECT: {
      const len = input.uint32()
      const obj: Record<string, CodecValue> = {}
      for (let i = 0; i < len; i++) {
        const key = input.string()
        obj[key] = readValue(input)
      }
      return obj
    }
    default:
      throw new RangeError(`Unknown payload tag 0x${tag.toString(16)}`)
  }
}

/** Normalize raw SQLite/D1 binary values (`Uint8Array`, `ArrayBuffer`, or `number[]`) to `Uint8Array`. */
export function normalizeBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return new Uint8Array(raw)
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw.slice(0))
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
  if (Array.isArray(raw)) return new Uint8Array(raw as number[])
  throw new TypeError(`Expected binary value, received ${typeof raw}`)
}

/** Encode a structured value into a versioned binary payload. */
export function encodePayload(value: unknown): Uint8Array {
  const out = new Writer()
  out.byte(CODEC_VERSION)
  writeValue(out, value)
  return out.finish()
}

/** Decode a versioned binary payload back to its structured value. */
export function decodePayload<T = CodecValue>(raw: unknown): T {
  const bytes = normalizeBytes(raw)
  const reader = new Reader(bytes)
  const version = reader.byte()
  if (version !== CODEC_VERSION) {
    throw new RangeError(`Unsupported payload codec version ${version}`)
  }
  const value = readValue(reader)
  reader.assertDone()
  return value as T
}
