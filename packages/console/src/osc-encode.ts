// Internal, UNGUARDED OSC wire encoder shared by the two guarded public
// encoders: encodeOscMessage (read-only guard, ./read-only-guard.ts) and
// encodeEqWriteMessage (channel EQ/HPF write allowlist, ./eq-write.ts).
// Deliberately NOT re-exported from the package index: every byte the app
// sends must pass one of those two guards first.
import { OscError } from './index.js'
import type { OscArg, OscMessage } from './index.js'

const PAD = 4
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

// 4-byte alignment — the (4 - (len % 4)) % 4 formula the discovery session's
// hand-written encoder got wrong (a stray pad null silently corrupted /meters).
export function pad4(len: number): number {
  return (PAD - (len % PAD)) % PAD
}

function encodeFloat32BE(value: number): number[] {
  const buffer = new ArrayBuffer(4)
  new DataView(buffer).setFloat32(0, value, false)
  return Array.from(new Uint8Array(buffer))
}

function encodeInt32BE(value: number): number[] {
  const buffer = new ArrayBuffer(4)
  new DataView(buffer).setInt32(0, value, false)
  return Array.from(new Uint8Array(buffer))
}

function writeOscArg(out: number[], arg: OscArg): void {
  switch (arg.type) {
    case 'f':
      out.push(...encodeFloat32BE(arg.value))
      break
    case 'i':
      if (!Number.isInteger(arg.value)) {
        throw new OscError(
          `OSC int argument must be an integer (fractional values are not representable in int32): got ${arg.value}`,
        )
      }
      if (arg.value < INT32_MIN || arg.value > INT32_MAX) {
        throw new OscError(
          `OSC int argument out of int32 range [${INT32_MIN}, ${INT32_MAX}]: got ${arg.value}`,
        )
      }
      out.push(...encodeInt32BE(arg.value))
      break
    case 's': {
      const bytes = Array.from(new TextEncoder().encode(arg.value))
      out.push(...bytes, 0)
      for (let i = 0; i < pad4(bytes.length + 1); i++) {
        out.push(0)
      }
      break
    }
    case 'b':
      out.push(...encodeInt32BE(arg.value.length))
      out.push(...arg.value)
      for (let i = 0; i < pad4(arg.value.length); i++) {
        out.push(0)
      }
      break
  }
}

export function encodeOscBytes(message: OscMessage): Uint8Array {
  const out: number[] = []

  const addressBytes = Array.from(new TextEncoder().encode(message.address))
  out.push(...addressBytes, 0)
  for (let i = 0; i < pad4(addressBytes.length + 1); i++) {
    out.push(0)
  }

  const typeTags = `,${message.args.map((a) => a.type).join('')}`
  const tagBytes = Array.from(new TextEncoder().encode(typeTags))
  out.push(...tagBytes, 0)
  for (let i = 0; i < pad4(tagBytes.length + 1); i++) {
    out.push(0)
  }

  for (const arg of message.args) {
    writeOscArg(out, arg)
  }

  return new Uint8Array(out)
}

