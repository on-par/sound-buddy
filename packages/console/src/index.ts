import { assertReadOnlyOscMessage } from './read-only-guard.js'
import { encodeOscBytes, pad4 } from './osc-encode.js'

export type OscType = 'f' | 'i' | 's' | 'b'

export type OscArg =
  | { type: 'f'; value: number } // 32-bit big-endian float
  | { type: 'i'; value: number } // 32-bit big-endian int
  | { type: 's'; value: string } // null-terminated, 4-byte aligned
  | { type: 'b'; value: Uint8Array } // 4-byte length prefix, then padded bytes

export interface OscMessage {
  address: string
  args: OscArg[]
}

export interface DecodedOscMessage extends OscMessage {
  typeTags: string
}

export class OscError extends Error {}

function readPaddedString(
  packet: Uint8Array,
  offset: number,
): { value: string; nextOffset: number } {
  let end = offset
  while (end < packet.length && packet[end] !== 0) {
    end++
  }
  if (end >= packet.length) {
    throw new OscError(
      `truncated OSC string: no NUL terminator found before end of packet (offset ${offset}, packet length ${packet.length})`,
    )
  }
  const bytes = packet.subarray(offset, end)
  const value = new TextDecoder('utf-8').decode(bytes)
  const segmentLen = end - offset + 1
  return { value, nextOffset: offset + segmentLen + pad4(segmentLen) }
}

export function encodeOscMessage(message: OscMessage): Uint8Array {
  if (!message.address.startsWith('/')) {
    throw new OscError(`OSC message address must start with '/': got "${message.address}"`)
  }
  assertReadOnlyOscMessage(message)
  return encodeOscBytes(message)
}

export function decodeOscMessage(packet: Uint8Array): DecodedOscMessage {
  const addressResult = readPaddedString(packet, 0)
  const address = addressResult.value

  const tagResult = readPaddedString(packet, addressResult.nextOffset)
  const tagString = tagResult.value
  if (!tagString.startsWith(',')) {
    throw new OscError(`OSC type-tag string must start with ',': got "${tagString}"`)
  }
  const tags = tagString.slice(1)
  const args: OscArg[] = []
  let offset = tagResult.nextOffset
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)

  for (const tag of tags) {
    switch (tag) {
      case 'f': {
        if (offset + 4 > packet.length) {
          throw new OscError(
            `truncated OSC message: float arg for ${address} needs 4 bytes at offset ${offset}, packet is ${packet.length} bytes`,
          )
        }
        args.push({ type: 'f', value: view.getFloat32(offset, false) })
        offset += 4
        break
      }
      case 'i': {
        if (offset + 4 > packet.length) {
          throw new OscError(
            `truncated OSC message: int arg for ${address} needs 4 bytes at offset ${offset}, packet is ${packet.length} bytes`,
          )
        }
        args.push({ type: 'i', value: view.getInt32(offset, false) })
        offset += 4
        break
      }
      case 's': {
        const str = readPaddedString(packet, offset)
        args.push({ type: 's', value: str.value })
        offset = str.nextOffset
        break
      }
      case 'b': {
        if (offset + 4 > packet.length) {
          throw new OscError(
            `truncated OSC message: blob size for ${address} needs 4 bytes at offset ${offset}, packet is ${packet.length} bytes`,
          )
        }
        const size = view.getInt32(offset, false)
        offset += 4
        if (offset + size > packet.length) {
          throw new OscError(
            `truncated OSC message: blob for ${address} declares ${size} bytes at offset ${offset}, packet is only ${packet.length} bytes`,
          )
        }
        args.push({ type: 'b', value: new Uint8Array(packet.subarray(offset, offset + size)) })
        offset += size + pad4(size)
        break
      }
      default:
        throw new OscError(
          `unknown OSC type tag '${tag}' in message ${address}; supported tags are f, i, s, b`,
        )
    }
  }

  return { address, typeTags: `,${tags}`, args }
}

export { normalizeReplyAddress, replyAddressMatches } from './address.js'
export { assertReadOnlyOscMessage } from './read-only-guard.js'
export type {
  ChannelStrip,
  ChannelPreamp,
  ChannelGate,
  ChannelDynamics,
  ChannelEq,
  ChannelColor,
  ChannelColorBase,
} from './channel-strip.js'
export {
  parseChannelStrips,
  parseFaderToken,
  buildChannelFaderPath,
  buildHeadampGainPath,
  buildDcaFaderPath,
  parseChannelColor,
  NEUTRAL_CHANNEL_COLOR,
} from './channel-strip.js'
export type { ChannelSend } from './channel-sends.js'
export { parseChannelSends, parseChannelSendLine, isActiveSend } from './channel-sends.js'
export type {
  ConsoleSurfaces,
  MixStrip,
  MixStripKind,
  DcaStrip,
  FxSlot,
} from './console-surfaces.js'
export {
  parseConsoleSurfaces,
  buildBusFaderPath,
  buildMatrixFaderPath,
  buildMainFaderPath,
  buildAuxInFaderPath,
  buildFxReturnFaderPath,
  buildFxParamPath,
} from './console-surfaces.js'
export {
  oscToOnState,
  oscToPan,
  oscToTrimDb,
  oscToHeadampGainDb,
  oscToGateThresholdDb,
  oscToGateRangeDb,
  oscToDynamicsThresholdDb,
  oscToHpfHz,
  oscToEqFreqHz,
  oscToEqGainDb,
  oscToEqQ,
  oscToLevelDb,
} from './scaling.js'
export type { Meters1Snapshot } from './meters.js'
export {
  decodeMeterBlob,
  decodeMeters1Blob,
  decodeMeters1Message,
  buildMetersSubscribeMessage,
  meterFrameIntervalMs,
  METERS_1_ADDRESS,
  METER_TIME_FACTOR_INTERVAL_MS,
  METER_TIME_FACTOR_MIN,
  METER_TIME_FACTOR_MAX,
} from './meters.js'
export {
  SceneCaptureError,
  SCENE_FILE_VERSION,
  SCENE_NODE_PATHS,
  SCENE_NODE_PATH_COUNT,
  buildSceneHeader,
  assembleSceneFile,
  parseNodeReplyLine,
} from './scene-capture.js'
export type { StoredSceneEntry } from './scene-inventory.js'
export {
  SceneInventoryError,
  SCENE_INVENTORY_SLOT_COUNT,
  SCENE_INVENTORY_PATH_PREFIX,
  SCENE_INVENTORY_NODE_PATHS,
  SCENE_CONTENTS_UNREADABLE_NOTICE,
  buildSceneInventoryPath,
  parseStoredSceneLine,
} from './scene-inventory.js'
export type { CardChannelSource, CardChannelKind, CardChannelResolution } from './card-channel-map.js'
export {
  CARD_CHANNEL_COUNT,
  CARD_CHANNEL_MAP_NODE_PATHS,
  CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS,
  resolveCardChannelMap,
  decodeOutputSource,
  pairCardChannelLabel,
} from './card-channel-map.js'
export type {
  ConsoleEqBandToken,
  ConsoleHpfSlope,
  ChannelEqWrite,
  ChannelEqWriteBand,
  ChannelEqWriteHpf,
} from './eq-write.js'
export {
  assertEqWriteMessage,
  encodeEqWriteMessage,
  buildChannelEqWrite,
  eqFreqHzToOsc,
  eqGainDbToOsc,
  eqQToOsc,
  hpfHzToOsc,
  EQ_BAND_TYPE_ENUM,
  HPF_SLOPE_ENUM,
  EQ_WRITE_CHANNEL_COUNT,
  EQ_WRITE_BAND_COUNT,
} from './eq-write.js'
export type {
  SoundcheckEqBand,
  SoundcheckRatioToken,
  SoundcheckGateSettings,
  SoundcheckCompressorSettings,
  SoundcheckWrite,
  SoundcheckWriteKind,
} from './soundcheck-write.js'
export {
  RATIO_TOKENS,
  SOUNDCHECK_REACHABLE_KINDS,
  buildSoundcheckWrite,
  assertSoundcheckWriteMessage,
  encodeSoundcheckWriteMessage,
} from './soundcheck-write.js'
export type {
  ChannelInsertState,
  GroupMembership,
  MuteGroupsState,
  DcaState,
  FxSourceState,
} from './soundcheck-read.js'
export {
  buildChannelInsertPath,
  buildChannelGroupPath,
  buildFxReturnGroupPath,
  buildMuteGroupsPath,
  buildDcaPath,
  buildFxSourcePath,
  parseChannelInsertLine,
  parseGroupLine,
  parseMuteGroupsLine,
  parseDcaLine,
  parseFxSourceLine,
} from './soundcheck-read.js'
