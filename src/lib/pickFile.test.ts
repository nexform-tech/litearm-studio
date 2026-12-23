import { afterEach, describe, expect, it, vi } from 'vitest'
import { pickFileThroughDaemon, pickTuningFile } from './pickFile'

/**
 * 这一份钉的是**"浏览…"的三种结局各自落到哪条路**, 不是排版。
 *
 * 背景 (与 `lib/export.ts` 同源): 页面跑在 pywebview 的 webview 里, 自己铺不开一个稳当
 * 的目录浏览器, 也给不出标定文件的**主机路径**。所以正常路径是 `POST /api/pick-file`,
 * 由本地程序弹原生打开对话框、把选中的路径回给我们; 只有"这里没有本地程序"时才如实说
 * 选不了。
 */

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('选文件交给本地程序弹对话框', () => {
  it('把起始目录 POST 给 /api/pick-file, 并带回它给的路径', async () => {
    const fetchMock = vi.fn(async () =>
      okJson({ ok: true, picked: true, path: '/home/u/.litegrip/can0_calibration.json' }))
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await pickFileThroughDaemon('/home/u/.litegrip')

    expect(outcome).toEqual({ kind: 'picked', path: '/home/u/.litegrip/can0_calibration.json' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`/api/pick-file?dir=${encodeURIComponent('/home/u/.litegrip')}&kind=json`)
    expect(init.method).toBe('POST')
  })

  it('没有起始目录时也发得出去 (dir 为空串)', async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, picked: true, path: '/tmp/x.json' }))
    vi.stubGlobal('fetch', fetchMock)

    await pickFileThroughDaemon()

    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/pick-file?dir=&kind=json')
  })

  it('把文件类型透传给 /api/pick-file (调参页的 YAML 选择)', async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, picked: true, path: '/tmp/DeviceConfig.yaml' }))
    vi.stubGlobal('fetch', fetchMock)

    await pickFileThroughDaemon(undefined, 'yaml')

    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/pick-file?dir=&kind=yaml')
  })

  it('操作员取消 = 一个字都不说', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: true, picked: false, reason: 'cancelled' })))
    expect(await pickFileThroughDaemon()).toEqual({ kind: 'cancelled' })
  })

  it('无界面运行的 no-window 也算"这里没有本地程序"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: true, picked: false, reason: 'no-window' })))
    expect(await pickFileThroughDaemon()).toEqual({ kind: 'unavailable' })
  })

  it('连不上本地程序 = 没有本地程序, 不是错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    expect(await pickFileThroughDaemon()).toEqual({ kind: 'unavailable' })
  })

  it('答话的不是本地程序 (开发服务器回了一页 HTML) 也按没有本地程序处理', async () => {
    const response = {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('not json')
      },
    } as unknown as Response
    vi.stubGlobal('fetch', vi.fn(async () => response))
    expect(await pickFileThroughDaemon()).toEqual({ kind: 'unavailable' })
  })
})

describe('调参导入选文件', () => {
  it('本地窗口给了路径时直接返回路径', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: true, picked: true, path: '/tmp/preset.yaml' })))
    expect(await pickTuningFile('data')).toEqual({ kind: 'path', path: '/tmp/preset.yaml' })
  })

  it('没有本地窗口时用浏览器文件选择器读回文本', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: true, picked: false, reason: 'no-window' })))
    const pending = pickTuningFile('data')
    const input = await vi.waitFor(() => {
      const el = document.querySelector('input[type="file"]') as HTMLInputElement | null
      expect(el).not.toBeNull()
      return el!
    })
    expect(input.accept).toBe('.yaml,.yml,.json')
    Object.defineProperty(input, 'files', {
      value: [new File(['joints: []'], 'preset.yaml')],
    })
    input.dispatchEvent(new Event('change'))
    expect(await pending).toEqual({ kind: 'content', name: 'preset.yaml', content: 'joints: []' })
  })

  it('浏览器文件选择取消时按取消处理', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: true, picked: false, reason: 'no-window' })))
    const pending = pickTuningFile('yaml')
    const input = await vi.waitFor(() => {
      const el = document.querySelector('input[type="file"]') as HTMLInputElement | null
      expect(el).not.toBeNull()
      return el!
    })
    input.dispatchEvent(new Event('cancel'))
    expect(await pending).toEqual({ kind: 'cancelled' })
  })

  it('本地程序报错时回 failed，不再静默回退浏览器选择器', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({ ok: false, error: 'bad-kind' }, 400)))
    expect(await pickTuningFile('data')).toEqual({ kind: 'failed', detail: 'bad-kind' })
  })

  it('本地程序回非 JSON 的 500 也按失败上报', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => {
        throw new SyntaxError('Internal Server Error')
      },
    }) as unknown as Response))
    expect(await pickFileThroughDaemon()).toEqual({ kind: 'failed', detail: 'HTTP 500' })
  })
})
