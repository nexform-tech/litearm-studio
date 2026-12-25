import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_TELEOP_CONFIG,
  hasSavedTeleopConfig,
  loadTeleopConfig,
  saveTeleopConfig,
  TELEOP_CONFIG_KEY,
} from './teleopConfig'

beforeEach(() => {
  localStorage.clear()
})

describe('teleopConfig', () => {
  it('falls back to loopback defaults when nothing is stored or the data is corrupt', () => {
    expect(hasSavedTeleopConfig()).toBe(false)
    expect(loadTeleopConfig()).toEqual(DEFAULT_TELEOP_CONFIG)
    localStorage.setItem(TELEOP_CONFIG_KEY, '{not json')
    expect(loadTeleopConfig()).toEqual(DEFAULT_TELEOP_CONFIG)
  })

  it('round-trips the form values and rejects negative torque limits', () => {
    saveTeleopConfig({
      ...DEFAULT_TELEOP_CONFIG,
      leaderPort: '/dev/ttyACM0',
      followerPort: '/dev/ttyACM1',
      armId: 'armB',
      leaderChannel: 'can0',
      followerChannel: 'can1',
      torqueLimitNm: 1.5,
    })
    const loaded = loadTeleopConfig()
    expect(hasSavedTeleopConfig()).toBe(true)
    expect(loaded.leaderPort).toBe('/dev/ttyACM0')
    expect(loaded.followerPort).toBe('/dev/ttyACM1')
    expect(loaded.armId).toBe('armB')
    expect(loaded.torqueLimitNm).toBe(1.5)

    localStorage.setItem(TELEOP_CONFIG_KEY, JSON.stringify({ torqueLimitNm: -2 }))
    expect(loadTeleopConfig().torqueLimitNm).toBe(0)
  })
})
