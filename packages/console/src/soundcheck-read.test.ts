import { describe, it, expect } from 'vitest'
import * as consolePkg from './index.js'

const { OscError } = consolePkg

describe('soundcheck read stubs refuse until built', () => {
  it.each<[string, () => unknown]>([
    ['buildChannelInsertPath', () => consolePkg.buildChannelInsertPath(5)],
    ['buildChannelGroupPath', () => consolePkg.buildChannelGroupPath(1)],
    ['buildFxReturnGroupPath', () => consolePkg.buildFxReturnGroupPath(1)],
    ['buildMuteGroupsPath', () => consolePkg.buildMuteGroupsPath()],
    ['buildDcaPath', () => consolePkg.buildDcaPath(1)],
    ['buildFxSourcePath', () => consolePkg.buildFxSourcePath(1)],
    ['parseChannelInsertLine', () => consolePkg.parseChannelInsertLine('/ch/05/insert OFF POST FX5R')],
    ['parseGroupLine', () => consolePkg.parseGroupLine('/ch/01/grp %00000001 %000000')],
    ['parseMuteGroupsLine', () => consolePkg.parseMuteGroupsLine('/config/mute OFF OFF OFF OFF OFF OFF')],
    ['parseDcaLine', () => consolePkg.parseDcaLine('/dca/1 OFF   0.0')],
    ['parseFxSourceLine', () => consolePkg.parseFxSourceLine('/fx/1/source MIX13 MIX13')],
  ])('%s', (_name, call) => {
    expect(call).toThrow(OscError)
  })
})
