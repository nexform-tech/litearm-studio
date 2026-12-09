import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchUpdateState,
  formatBytes,
  requestUpdateCheck,
  updateDisabledKey,
  updateErrorKey,
} from './update'

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const STATE = {
  ok: true,
  enabled: true,
  reason: null,
  current: '0.26.1',
  distribution: 'portable',
  platform: 'windows-amd64',
  status: 'available',
  lastCheckedAt: '2026-12-09T08:00:00Z',
  latest: { version: '0.27.0', notesUrl: 'https://example.test/notes', size: 21897752, kind: 'exe', required: false },
  required: false,
  error: null,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('更新状态客户端', () => {
  it('GET /api/update 并返回 daemon 的状态', async () => {
    const fetchMock = vi.fn(async () => okJson(STATE))
    vi.stubGlobal('fetch', fetchMock)

    const state = await fetchUpdateState()

    expect(state?.status).toBe('available')
    expect(state?.latest?.version).toBe('0.27.0')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/update')
    // 清单指向"最新版本"; 中间层的缓存不能替我们停在旧一版。
    expect(init.cache).toBe('no-store')
  })

  it('POST /api/update/check 触发一次检查', async () => {
    const fetchMock = vi.fn(async () => okJson({ ...STATE, status: 'checking' }))
    vi.stubGlobal('fetch', fetchMock)

    const state = await requestUpdateCheck()

    expect(state?.status).toBe('checking')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/update/check')
    expect(init.method).toBe('POST')
  })

  it('没有本地程序时返回 null, 不把连不上当成更新错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    expect(await fetchUpdateState()).toBeNull()
    expect(await requestUpdateCheck()).toBeNull()
  })

  it('开发服务器回了一页 HTML 也按没有本地程序处理', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('not json')
      },
    } as unknown as Response)))
    expect(await fetchUpdateState()).toBeNull()
  })

  it('缺少 ok 标记的 JSON 不是本地程序的应答', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({ status: 'available' })))
    expect(await fetchUpdateState()).toBeNull()
  })
})

describe('更新文案的工具函数', () => {
  it('按 MB / KB 显示下载大小', () => {
    expect(formatBytes(21897752)).toBe('20.9 MB')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(0)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
  })

  it('把 daemon 的短码映射到 i18n 键, 未知短码有兜底', () => {
    expect(updateErrorKey('offline')).toBe('update:error.offline')
    expect(updateErrorKey('no-manifest')).toBe('update:error.noManifest')
    expect(updateErrorKey('something-new')).toBe('update:error.unknown')

    expect(updateDisabledKey('source')).toBe('update:disabledSource')
    expect(updateDisabledKey(null)).toBe('update:disabled')
  })
})
