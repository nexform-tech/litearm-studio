import { createRef } from 'react'
import { render } from '@testing-library/react'
import * as THREE from 'three'
import { beforeEach, expect, it, vi } from 'vitest'

const { currentRobot } = vi.hoisted(() => ({
  currentRobot: { value: null as unknown },
}))

vi.mock('urdf-loader', () => {
  class URDFLoader {
    packages: unknown = ''
    workingPath = ''
    load(_url: string, onLoad: (robot: unknown) => void) {
      onLoad(currentRobot.value)
    }
  }
  return { default: URDFLoader }
})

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
import type { ViewportFaultMarker } from './robotModel'

const fakeContext = () => ({
  font: '',
  textAlign: '',
  textBaseline: '',
  lineWidth: 0,
  strokeStyle: '',
  fillStyle: '',
  measureText: (text: string) => ({ width: text.length * 16 }),
  createLinearGradient: () => ({ addColorStop() {} }),
  createRadialGradient: () => ({ addColorStop() {} }),
  fillRect() {},
  strokeText() {},
  fillText() {},
  beginPath() {},
  moveTo() {},
  lineTo() {},
  quadraticCurveTo() {},
  closePath() {},
  fill() {},
})

type FakeRobot = THREE.Group & {
  links: Record<string, THREE.Object3D>
  joints: Record<string, unknown>
}

const makeRobot = () => {
  const robot = new THREE.Group() as FakeRobot
  robot.links = {}
  robot.joints = {}
  for (const name of ['joint1', 'joint2']) {
    const link = new THREE.Group()
    link.name = name
    const visual = new THREE.Group()
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.1, 0.1, 0.1),
      new THREE.MeshPhongMaterial(),
    )
    mesh.name = `mesh-${name}`
    visual.add(mesh)
    link.add(visual)
    robot.add(link)
    robot.links[name] = link
  }
  return robot
}

const meshOf = (robot: FakeRobot, linkName: string) =>
  robot.getObjectByName(`mesh-${linkName}`) as THREE.Mesh

beforeEach(() => {
  currentRobot.value = makeRobot()
  ;(window as unknown as { WebGLRenderingContext: unknown }).WebGLRenderingContext =
    function WebGLRenderingContext() {}
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeContext() as never)
  globalThis.ResizeObserver =
    class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
})

it('overlays only faulty links and clears the overlay when faults clear', () => {
  const robot = currentRobot.value as FakeRobot
  const markers: ViewportFaultMarker[] = [
    { target: 'joint', joint: 1, severity: 'critical', label: 'J1 · 过流' },
  ]
  const ref = createRef<RobotViewportHandle>()
  const { rerender, unmount } = render(<RobotViewport ref={ref} faultMarkers={markers} />)

  const overlays = (mesh: THREE.Mesh) => mesh.children.filter((child) => child.name === '__fault_overlay')
  expect(overlays(meshOf(robot, 'joint1'))).toHaveLength(1)
  expect(overlays(meshOf(robot, 'joint2'))).toHaveLength(0)
  const overlay = overlays(meshOf(robot, 'joint1'))[0] as THREE.Mesh
  expect((overlay.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xff3b30)

  rerender(<RobotViewport ref={ref} faultMarkers={[]} />)
  expect(overlays(meshOf(robot, 'joint1'))).toHaveLength(0)

  unmount()
})
