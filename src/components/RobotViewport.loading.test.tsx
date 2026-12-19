/**
 * What this file pins: the viewport fits the camera to the arm when the **loader** says
 * every mesh has finished — never after a fixed stretch of time without progress.
 *
 * The bug it guards against (customer report after v0.24.0): the model is nine STLs
 * totaling ~61 MB, one per link, and they arrive asynchronously. The old code gave up
 * waiting after ~2 s without a new mesh and framed whatever had arrived. The camera sat
 * on the **partial** model's bounding box; the links that arrived afterwards ended up
 * outside the view — "only part of the joints are shown". Loading slowly is not the same
 * as loading failing, so completion has to come from the loader itself.
 *
 * The fake loader mirrors the real contract the viewport relies on: parse() calls
 * `loadMeshCb` for each mesh before `onComplete`, and each mesh's `done(obj, err)` callback
 * attaches it to its link. The LoadingManager is deliberately NOT told about the meshes:
 * three's FileLoader only reports itemStart/itemEnd for the request it owns, so a
 * deduplicated concurrent request (StrictMode's double mount, or two viewports loading at
 * once) never reports to the second manager. The viewport must frame and render from the
 * mesh callbacks alone — otherwise the model stays invisible until the user drags the view.
 */
import { act, render } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as THREE from 'three'

interface Manager {
  itemStart: (url: string) => void
  itemEnd: (url: string) => void
  itemError: (url: string) => void
}

type MeshDone = (mesh: unknown, err?: Error) => void

const { state } = vi.hoisted(() => ({
  state: {
    manager: null as Manager | null,
    robot: null as unknown,
    meshUrls: [] as string[],
    pendingMeshes: [] as Array<{ url: string; done: MeshDone }>,
  },
}))

vi.mock('urdf-loader', () => {
  class URDFLoader {
    packages: unknown = ''
    workingPath = ''
    loadMeshCb: (url: string, manager: unknown, material: unknown, done: MeshDone) => void
    private manager: Manager
    constructor(manager?: Manager) {
      if (!manager) throw new Error('RobotViewport must give URDFLoader a LoadingManager')
      this.manager = manager
      state.manager = manager
      // Default mesh loader: starts an async load and calls `done` when it finishes.
      this.loadMeshCb = (url, _manager, _material, done) => {
        state.pendingMeshes.push({ url, done })
      }
    }
    load(url: string, onComplete: (robot: unknown) => void) {
      // Real URDFLoader.load: parse() starts every mesh before onComplete; the URDF
      // item itself is the only one the manager is guaranteed to see.
      this.manager.itemStart(url)
      state.pendingMeshes = []
      state.meshUrls.forEach((meshUrl, i) => {
        this.loadMeshCb(meshUrl, this.manager, null, (mesh, err) => {
          if (mesh && !err) {
            ;(state.robot as THREE.Object3D).children[i].add(mesh as THREE.Object3D)
          }
        })
      })
      onComplete(state.robot)
      this.manager.itemEnd(url)
    }
  }
  return { default: URDFLoader }
})

// jsdom has neither WebGL nor a GPU; everything else in three.js is real.
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>()
  class WebGLRenderer {
    domElement = document.createElement('canvas')
    setSize() {}
    setPixelRatio() {}
    render() {}
    dispose() {}
  }
  return { ...actual, WebGLRenderer }
})

import { RobotViewport, type RobotViewportHandle } from './RobotViewport'

/** A robot shaped like the URDF's: one URDFVisual per link, meshes attached later. */
function makeRobot(meshCount: number) {
  const robot = new THREE.Group()
  robot.name = 'litearm_description'
  for (let i = 0; i < meshCount; i++) {
    const visual = new THREE.Group()
    ;(visual as THREE.Object3D & { isURDFVisual?: boolean }).isURDFVisual = true
    visual.name = `visual${i}`
    robot.add(visual)
  }
  return robot
}

/** Finish mesh `i` at x, so framing recentres the robot. */
function completeMesh(i: number, x = 1, err?: Error) {
  const entry = state.pendingMeshes[i]
  if (!entry) throw new Error(`mesh ${i} was not requested`)
  let mesh: THREE.Mesh | undefined
  if (!err) {
    // 像真实 STL 一样把位置烘进几何体（urdf-loader 会把 mesh.position 归零），
    // 这样几何体缓存 clone 后位置不变。
    const geometry = new THREE.BoxGeometry(0.1, 0.1, 0.1)
    geometry.translate(x, 0, 0)
    mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial())
  }
  entry.done(mesh, err)
}

function stubCanvasContext() {
  const ctx = {
    font: '',
    textAlign: '',
    textBaseline: '',
    strokeStyle: '',
    lineWidth: 0,
    fillStyle: '',
    strokeText: vi.fn(),
    fillText: vi.fn(),
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
    type: string,
  ) => (type === '2d' ? ctx : {})) as never)
}

/** 每条用例用独立的网格 URL，避免命中别的用例填进模块级几何体缓存的内容。 */
let testSeq = 0

beforeEach(() => {
  state.manager = null
  state.pendingMeshes = []
  const seq = ++testSeq
  state.meshUrls = Array.from({ length: 9 }, (_, i) => `test-${seq}-mesh-${i}.STL`)
  state.robot = makeRobot(state.meshUrls.length)

  // `isWebGLAvailable()` probes a bare context; the renderer itself is mocked.
  ;(window as unknown as { WebGLRenderingContext: unknown }).WebGLRenderingContext =
    function WebGLRenderingContext() {}
  stubCanvasContext()
  globalThis.ResizeObserver =
    class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('frames only after the last mesh: a slow load is not a partial model', async () => {
  render(<RobotViewport />)
  const robot = state.robot as THREE.Object3D
  expect(state.manager).not.toBeNull()

  // Eight of nine meshes arrive; one is still in flight.
  for (let i = 0; i < 8; i++) completeMesh(i)
  expect(robot.position.x).toBe(0)

  // The old heuristic would have framed the eight-mesh model by now.
  await vi.advanceTimersByTimeAsync(10_000)
  expect(robot.position.x).toBe(0)

  // The last mesh completes the model — now, and only now, the camera is fitted.
  completeMesh(8)
  expect(robot.position.x).toBeCloseTo(-1)
  expect(robot.position.y).toBeCloseTo(0.05)
})

it('frames what did load when a mesh fails instead of waiting forever', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<RobotViewport />)
  const robot = state.robot as THREE.Object3D

  for (let i = 0; i < 8; i++) completeMesh(i)

  // A failed mesh still calls done with an error; the rest can be framed.
  completeMesh(8, 1, new Error('boom'))

  expect(robot.position.x).toBeCloseTo(-1)
  expect(error).toHaveBeenCalledWith(expect.stringContaining('1 mesh(es) failed to load'))
  expect(error).toHaveBeenCalledWith(expect.stringContaining(state.meshUrls[8]))
})

it('frames a stalled load at the watchdog, then reframes when the last mesh arrives', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  render(<RobotViewport />)
  const robot = state.robot as THREE.Object3D

  for (let i = 0; i < 8; i++) completeMesh(i)

  // A request that neither succeeds nor fails keeps one mesh pending. The 2 s
  // heuristic is gone; there is no frame on the partial model at that scale.
  await vi.advanceTimersByTimeAsync(29_000)
  expect(robot.position.x).toBe(0)

  // The watchdog is generous enough not to mistake a slow cold start for a hang.
  await vi.advanceTimersByTimeAsync(2_000)
  expect(robot.position.x).toBeCloseTo(-1)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('framing after 30 s'))
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(state.meshUrls[8]))

  // The hung request finally completes: the model is complete, so fit it again
  // instead of leaving the camera on the partial envelope.
  completeMesh(8, 3)
  expect(robot.position.x).toBeCloseTo(-2)
})

it('schedules a render when the meshes attach even if the manager missed them', async () => {
  const raf = vi.spyOn(window, 'requestAnimationFrame')
  render(<RobotViewport />)
  await vi.advanceTimersByTimeAsync(20)
  for (let i = 0; i < 8; i++) {
    completeMesh(i)
    await vi.advanceTimersByTimeAsync(20)
  }
  raf.mockClear()
  completeMesh(8)
  expect(raf).toHaveBeenCalled()
})

it('reuses parsed mesh geometry for a second viewport instead of reloading', () => {
  const first = render(<RobotViewport />)
  for (let i = 0; i < 9; i++) completeMesh(i)
  first.unmount()

  // 打开大图查看器会挂载第二个视口并请求同一批 URL：几何体应从缓存 clone，
  // 不再发起网格加载，而且挂载完就能立刻取景。
  state.robot = makeRobot(state.meshUrls.length)
  state.pendingMeshes = []
  render(<RobotViewport />)
  const robot = state.robot as THREE.Object3D
  expect(state.pendingMeshes).toHaveLength(0)
  expect(robot.position.x).toBeCloseTo(-1)
})

it('keeps the contact shadow under the base when framing recentres the arm', () => {
  const robot = state.robot as THREE.Object3D
  const baseLink = new THREE.Group()
  baseLink.name = 'base_link'
  robot.add(baseLink)

  let shadow: THREE.Mesh | null = null
  const add = THREE.Object3D.prototype.add
  vi.spyOn(THREE.Object3D.prototype, 'add').mockImplementation(function (
    this: THREE.Object3D,
    ...objects: THREE.Object3D[]
  ) {
    for (const object of objects) {
      if (object instanceof THREE.Mesh && object.renderOrder === 3) {
        shadow = object as THREE.Mesh
      }
    }
    return add.apply(this, objects)
  })

  const viewport = createRef<RobotViewportHandle>()
  render(<RobotViewport ref={viewport} />)
  for (let i = 0; i < 9; i++) completeMesh(i)

  // 网格都在 x=1，包围盒中心离底座 1 m：取景把整臂平移到 x=-1，底座也随之
  // 落到 x=-1；接触阴影必须跟着底座，不能留在场景原点。
  expect(robot.position.x).toBeCloseTo(-1)
  expect(shadow).not.toBeNull()
  expect(shadow!.position.x).toBeCloseTo(-1)
  expect(shadow!.position.y).toBeCloseTo(0.001)
  expect(shadow!.position.z).toBeCloseTo(0)

  // 姿态伸展后再次聚焦：取景重新以包围盒居中，底座和阴影仍要一起移动。
  for (let i = 0; i < 9; i++) {
    ;(robot.children[i].children[0] as THREE.Mesh).geometry.translate(2, 0, 0)
  }
  act(() => viewport.current!.focus())
  expect(robot.position.x).toBeCloseTo(-3)
  expect(shadow!.position.x).toBeCloseTo(-3)
})

it('keeps the floor plane transparent so links below it stay visible', () => {
  let ground: THREE.Mesh | null = null
  const add = THREE.Object3D.prototype.add
  vi.spyOn(THREE.Object3D.prototype, 'add').mockImplementation(function (
    this: THREE.Object3D,
    ...objects: THREE.Object3D[]
  ) {
    for (const object of objects) {
      if (object instanceof THREE.Mesh && object.renderOrder === 1) {
        ground = object as THREE.Mesh
      }
    }
    return add.apply(this, objects)
  })

  render(<RobotViewport />)
  expect(ground).not.toBeNull()
  const material = ground!.material as THREE.MeshPhongMaterial
  expect(material.transparent).toBe(true)
  expect(material.opacity).toBeLessThan(1)
})

it('rests the base on the floor even when the arm droops below it', () => {
  const robot = new THREE.Group()
  const baseLink = new THREE.Group()
  baseLink.name = 'base_link'
  const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshBasicMaterial())
  baseLink.add(baseMesh)
  robot.add(baseLink)
  const armLink = new THREE.Group()
  const armMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshBasicMaterial())
  // 根节点绕 X 转 -PI/2：本地 -Z 对应世界 -Y，即末端垂到底座下方。
  armMesh.position.z = -0.5
  armLink.add(armMesh)
  robot.add(armLink)
  state.robot = robot
  // 网格已经挂在模型上，不需要加载器再回调。
  state.meshUrls = []

  const viewport = createRef<RobotViewportHandle>()
  render(<RobotViewport ref={viewport} />)

  robot.updateMatrixWorld(true)
  const baseBottom = () => {
    robot.updateMatrixWorld(true)
    return new THREE.Box3().setFromObject(baseMesh).min.y
  }
  const armBottom = () => {
    robot.updateMatrixWorld(true)
    return new THREE.Box3().setFromObject(armMesh).min.y
  }

  // 底座下沿贴地，而不是把整臂最低点（末端关节）放上地面把底座抬起来。
  expect(baseBottom()).toBeCloseTo(0)
  expect(armBottom()).toBeLessThan(-0.3)

  // 下垂得更低后点击聚焦，底座仍必须贴地。
  armMesh.position.z = -1
  act(() => viewport.current!.focus())
  expect(baseBottom()).toBeCloseTo(0)
  expect(armBottom()).toBeLessThan(-0.5)
})
