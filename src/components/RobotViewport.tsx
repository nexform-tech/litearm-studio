import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import URDFLoader from 'urdf-loader'
import type { URDFJoint, URDFRobot } from 'urdf-loader'
import { defaultPreviewView, fitFrameDistance } from './previewCamera'
import {
  END_EFFECTOR_LINK,
  JOINT_NAMES,
  SINGLE_ARM_MODEL,
  type RobotChain,
  type RobotModel,
  type ViewportFaultMarker,
  type ViewportFaultSeverity,
  type ViewportFaultTarget,
} from './robotModel'

/** 按 `chain` 找一条链；`chain` 省略或对不上时退回第一条（单臂模型就是唯一那条）。 */
function chainOf(model: RobotModel, chain?: string): RobotChain {
  if (chain === undefined) return model.chains[0]
  return model.chains.find((entry) => entry.id === chain) ?? model.chains[0]
}


export interface RobotViewportHandle {
  /** 重置视角到默认朝向 */
  refresh: () => void
  /** 聚焦到机械臂中心，稍低更贴近的观察角度 */
  focus: () => void
  /** 切换到俯视角度 */
  topView: () => void
  /**
   * 设置关节角度（弧度，顺序与那条链的 `joints` 一致）。
   *
   * `chain` 省略时取模型的**第一条链**：单臂模型只有一条，调用方不必知道这件事；
   * 双臂模型有两条，就得按链点名（见 `RobotChain.id`）。
   */
  setJointPositions: (angles: number[], chain?: string) => void
}

interface RobotViewportProps {
  /** 加载哪一份模型；省略就是机械臂自己那份（见 `robotModel.ts`）。 */
  model?: RobotModel
  /** 是否显示坐标轴辅助线 */
  showAxes?: boolean
  /** `base` = 基座 + 末端 XYZ；`joint` = J1–J7 各自的转轴与正负方向。 */
  axesMode?: 'base' | 'joint'
  /** 暂停渲染（例如全屏弹窗打开时隐藏在下层的视口），恢复后自动补一帧 */
  paused?: boolean
  /** 当前活动故障：在高亮对应 link 并显示标签（空数组清除高亮） */
  faultMarkers?: ViewportFaultMarker[]
  className?: string
}

function isWebGLAvailable() {
  try {
    const canvas = document.createElement('canvas')
    return !!(
      window.WebGLRenderingContext &&
      (canvas.getContext('webgl') || canvas.getContext('experimental-webgl'))
    )
  } catch {
    return false
  }
}

function isDarkTheme() {
  return document.documentElement.classList.contains('dark')
}

/** A cheap vertical gradient for the viewport background. No scene geometry cost. */
function makeGradientTexture(top: string, bottom: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = 2
  canvas.height = 256
  const ctx = canvas.getContext('2d')
  // jsdom/headless tests stub the canvas context; a blank texture is enough there.
  if (!ctx || typeof ctx.createLinearGradient !== 'function') {
    return new THREE.CanvasTexture(canvas)
  }
  const gradient = ctx.createLinearGradient(0, 0, 0, 256)
  gradient.addColorStop(0, top)
  gradient.addColorStop(1, bottom)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, 2, 256)
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.needsUpdate = true
  return texture
}

/** A black radial sprite used as a cheap contact shadow (no shadow-map cost). */
function makeShadowTexture(): THREE.CanvasTexture {
  const size = 256
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx || typeof ctx.createRadialGradient !== 'function') {
    return new THREE.CanvasTexture(canvas)
  }
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  gradient.addColorStop(0, 'rgba(0,0,0,0.55)')
  gradient.addColorStop(0.55, 'rgba(0,0,0,0.22)')
  gradient.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, size, size)
  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  return texture
}

/** 只收集这个 link 自己的可视网格 —— 跳过它下面的子关节（URDFJoint）与辅助物体。 */
const collectLinkVisualMeshes = (link: THREE.Object3D): THREE.Mesh[] => {
  const meshes: THREE.Mesh[] = []
  const walk = (obj: THREE.Object3D) => {
    if (obj !== link && (obj as { isURDFJoint?: boolean }).isURDFJoint) return
    if (obj.name?.startsWith('__')) return
    if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh)
    for (const child of obj.children) walk(child)
  }
  walk(link)
  return meshes
}

/** 故障目标 → URDF link（J1–J7 = `joint1`..`joint7`，夹爪 = 末端 `ee_link`）。 */
const resolveFaultLink = (robot: THREE.Object3D, target: ViewportFaultTarget): THREE.Object3D | null => {
  const name = target.target === 'gripper' ? END_EFFECTOR_LINK : JOINT_NAMES[target.joint - 1]
  if (!name) return null
  return (robot as URDFRobot).links?.[name] ?? robot.getObjectByName(name) ?? null
}

const drawRoundedRect = (
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
) => {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

/** 3D 模型上的故障标签（红/橙底白字，始终画在最上层）。 */
const createFaultLabelSprite = (text: string, severity: ViewportFaultSeverity) => {
  const height = 40
  const fontPx = 24
  const padX = 10
  const canvas = document.createElement('canvas')
  const measure = canvas.getContext('2d')
  let width = Math.max(80, Math.ceil(text.length * fontPx * 0.65) + padX * 2)
  if (measure && typeof measure.measureText === 'function') {
    measure.font = `600 ${fontPx}px Arial, sans-serif`
    width = Math.ceil(measure.measureText(text).width) + padX * 2
  }
  canvas.width = Math.max(56, width)
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx && typeof ctx.fillRect === 'function') {
    ctx.fillStyle = severity === 'critical' ? '#b42318' : '#b54708'
    if (typeof ctx.beginPath === 'function') {
      drawRoundedRect(ctx, 0, 0, canvas.width, canvas.height, 8)
      ctx.fill()
    } else {
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }
    if (typeof ctx.fillText === 'function') {
      ctx.font = `600 ${fontPx}px Arial, sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = '#ffffff'
      ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1)
    }
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.needsUpdate = true
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  })
  const sprite = new THREE.Sprite(material)
  const spriteHeight = 0.028
  sprite.scale.set(spriteHeight * (canvas.width / canvas.height), spriteHeight, 1)
  sprite.renderOrder = 12
  return { sprite, texture, material, height: spriteHeight }
}

const createAxisLabelSprite = (text: string, hexColor: number, pos: THREE.Vector3, spriteScale: number) => {
  // 关节标签是 `J1+` / `J1−` 这种 3 字符；128px 画布放大字号会裁字，直接换更高分辨率。
  const res = text.length > 2 ? 256 : 128
  const canvas = document.createElement('canvas')
  canvas.width = res
  canvas.height = res
  const ctx = canvas.getContext('2d')!
  const fontPx = text.length >= 4 ? 64 : 80
  ctx.font = `bold ${fontPx}px Arial`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.strokeStyle = 'rgba(0,0,0,0.55)'
  ctx.lineWidth = 6
  ctx.strokeText(text, res / 2, res / 2)
  ctx.fillStyle = '#' + hexColor.toString(16).padStart(6, '0')
  ctx.fillText(text, res / 2, res / 2)
  const texture = new THREE.CanvasTexture(canvas)
  texture.needsUpdate = true
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, depthTest: false, depthWrite: false, transparent: true }),
  )
  sprite.position.copy(pos)
  sprite.scale.set(spriteScale, spriteScale, 1)
  sprite.renderOrder = 11
  return sprite
}

/** J1–J7 的转轴颜色；同一关节的 `+` 与 `−` 共用一种颜色，靠标签区分方向。 */
const JOINT_AXIS_COLORS = [0xff6b6b, 0xffa94d, 0xffd43b, 0x51cf66, 0x22b8cf, 0x4dabf7, 0xcc5de8]

/**
 * 已解析网格几何体的模板缓存（按解析后的 URL 键控）。打开大图查看器会挂载第二个
 * RobotViewport，以前要重新下载并解析全部 9 个 STL（约 6.6 MB），模型要等好几秒
 * 才出现。这里存一份不挂进场景的模板几何体；后续视口命中缓存后 clone 一份（只复制
 * 顶点数组，几毫秒），不再走网络和 STL 解析。clone 出来的几何体归各自场景所有，
 * 卸载时照常 dispose；模板本身从不渲染，不占 GPU 资源，只保留约 6.6 MB CPU 内存。
 */
const meshGeometryCache = new Map<string, THREE.BufferGeometry>()

const createLabeledAxes = (axisLength: number, groupName: string) => {
  const group = new THREE.Group()
  group.name = groupName

  const headLength = axisLength * 0.2
  const headWidth = axisLength * 0.08
  const labelOffset = axisLength * 1.2
  const spriteScale = axisLength * 0.4

  const axes: Array<{ dir: THREE.Vector3; color: number; label: string }> = [
    { dir: new THREE.Vector3(1, 0, 0), color: 0xff3333, label: 'X' },
    { dir: new THREE.Vector3(0, 1, 0), color: 0x33ff33, label: 'Y' },
    { dir: new THREE.Vector3(0, 0, 1), color: 0x3388ff, label: 'Z' },
  ]

  for (const { dir, color, label } of axes) {
    const arrow = new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0, 0), axisLength, color, headLength, headWidth)
    arrow.renderOrder = 10
    ;(arrow.line.material as THREE.LineBasicMaterial).depthTest = false
    ;(arrow.cone.material as THREE.MeshBasicMaterial).depthTest = false
    group.add(arrow)
    group.add(createAxisLabelSprite(label, color, dir.clone().multiplyScalar(labelOffset), spriteScale))
  }

  group.renderOrder = 10
  return group
}

/** 计算物体自身网格的包围盒，排除本组件添加的坐标轴等辅助物体 */
const getModelBox = (object: THREE.Object3D) => {
  const box = new THREE.Box3()
  const walk = (obj: THREE.Object3D) => {
    if (obj.name?.startsWith?.('__')) return
    if (obj instanceof THREE.Mesh) box.expandByObject(obj)
    obj.children.forEach(walk)
  }
  walk(object)
  return box
}

/** 递归释放场景树上的几何体 / 材质 / 纹理，避免组件卸载后 GPU 资源残留。
 *  renderer.dispose() 只释放渲染器自身状态，网格上传到 GPU 的缓冲需要
 *  逐个 geometry/material/texture.dispose() 才会回收。 */
const disposeSceneResources = (root: THREE.Object3D) => {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (mesh.geometry) mesh.geometry.dispose()
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const mat of mats) {
      const m = mat as THREE.Material & Record<string, unknown>
      for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'alphaMap'] as const) {
        const tex = m[key]
        if (tex && typeof tex === 'object' && (tex as THREE.Texture).isTexture) {
          ;(tex as THREE.Texture).dispose()
        }
      }
      mat.dispose()
    }
  })
}

const findBaseLink = (object: THREE.Object3D, baseLink: string): THREE.Object3D | null =>
  (object as URDFRobot).links?.[baseLink] ?? object.getObjectByName(baseLink) ?? null

/**
 * 接触阴影贴着底座放：`frameRobot` 按整臂包围盒中心居中，姿态伸展后
 * `base_link` 的世界位置会离开场景原点；阴影若固定在原点就不再位于底座下方。
 * 只取底座的 x/z，y 仍贴着地面。
 */
const placeContactShadow = (object: THREE.Object3D, shadow: THREE.Object3D,
  baseLink = 'base_link') => {
  object.updateMatrixWorld(true)
  const base = findBaseLink(object, baseLink) ?? object
  const world = base.getWorldPosition(new THREE.Vector3())
  shadow.position.x = world.x
  shadow.position.z = world.z
}

/**
 * 取景：把机械臂摆到原点（x/z 居中、底座贴地），然后以机械臂真实中心为
 * 观察/旋转中心，从一个固定的近距视角拍摄。初始加载和“聚焦”按钮共用同一
 * 套逻辑，保证进入页面与点击聚焦后的视角完全一致。
 *
 * 贴地量的是**底座**的包围盒下沿，不是整臂的下沿：机械臂下垂时末端关节会低于
 * 底座，按整臂最低点贴地会把底座抬到空中（7 关节变成“贴地”的那个）。底座没有
 * 网格（模型还没加载完或加载失败）时退回整臂下沿，保证至少不悬空。
 *
 * 具体朝哪儿由 `previewCamera.ts` 决定（基座 +X 轴上，见那里的注释）；这里只
 * 负责量出包络和把结果写进相机与 `OrbitControls`。
 */
const frameRobot = (
  object: THREE.Object3D,
  camera: THREE.PerspectiveCamera | null,
  controls: OrbitControls | null,
  contactShadow?: THREE.Object3D | null,
  baseLink = 'base_link',
) => {
  if (!camera || !controls) return
  // 网格是异步挂进场景的，此时 matrixWorld 可能还是旧值；先强制刷新整条
  // 变换链，保证取景用的包围盒是完整的机械臂姿态。
  object.updateMatrixWorld(true)
  const box = getModelBox(object)
  if (box.isEmpty()) return

  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const base = findBaseLink(object, baseLink)
  const baseBox = base ? getModelBox(base) : null
  const groundY = baseBox && !baseBox.isEmpty() ? baseBox.min.y : box.min.y

  object.position.x -= center.x
  object.position.z -= center.z
  object.position.y -= groundY
  // 平移之后底座的 world position 才定下来，阴影必须跟着它。
  if (contactShadow) placeContactShadow(object, contactShadow, baseLink)

  // 底座贴地后，下垂的机械臂可能落到地面以下；包络下沿要如实告诉取景计算，
  // 否则相机会按 [0, size.y] 取景，把地面以下的部分切出画面。
  const bottom = box.min.y - groundY
  // 取景距离按**视锥**解出来（见 previewCamera 的 fitFrameDistance）：固定的
  // 「包络最大边 × 1.72」在俯视 16° 的机位下会把机械臂顶端切掉，而且窄视口还
  // 会再收窄水平视野。这里量的是当前相机的视锥，窗口形状变化都被算进去。
  const targetY = bottom + size.y * 0.5
  const distance = fitFrameDistance({ x: size.x, y: size.y, z: size.z, bottom }, camera.aspect)
  const view = defaultPreviewView(distance, targetY)
  // 退化包络（没有网格）：保持当前视角，不要把自己贴到目标点上。
  if (!view) return
  camera.position.set(...view.position)
  controls.target.set(...view.target)
  controls.update()
}

export const RobotViewport = forwardRef<RobotViewportHandle, RobotViewportProps>(function RobotViewport(
  { model = SINGLE_ARM_MODEL, showAxes = true, axesMode = 'base', paused = false, faultMarkers = [], className },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { t } = useTranslation('common')
  // 存的是**词条名**而不是渲染好的句子：这条消息在挂载时写下，而挂载 effect 是空依赖的
  // （重建 3D 场景代价太大），存句子就等于把当时的语言冻在状态里。渲染时再翻。
  const [webglError, setWebglError] = useState<'' | 'unsupported' | 'context'>('')
  const [contextLost, setContextLost] = useState(false)
  const scheduleRenderRef = useRef<() => void>(() => {})

  const sceneRef = useRef<THREE.Scene | null>(null)
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null)
  const controlsRef = useRef<OrbitControls | null>(null)
  const robotRef = useRef<URDFRobot | null>(null)
  const baseAxesRef = useRef<THREE.Group | null>(null)
  const endEffectorAxesRef = useRef<THREE.Group[]>([])
  const jointAxesRef = useRef<THREE.Group[]>([])
  const groundPlaneRef = useRef<THREE.Mesh | null>(null)
  const contactShadowRef = useRef<THREE.Mesh | null>(null)
  const gridHelperRef = useRef<THREE.GridHelper | null>(null)
  const lightsRef = useRef<{
    ambient: THREE.AmbientLight | null
    dir: THREE.DirectionalLight | null
    rim: THREE.DirectionalLight | null
    hemi: THREE.HemisphereLight | null
  }>({ ambient: null, dir: null, rim: null, hemi: null })

  const showAxesRef = useRef(showAxes)
  showAxesRef.current = showAxes
  const axesModeRef = useRef(axesMode)
  axesModeRef.current = axesMode
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  // 由挂载 effect 内部赋值：paused 变化时取消/恢复渲染帧
  const setPausedRef = useRef<(p: boolean) => void>(() => {})
  const faultMarkersRef = useRef<ViewportFaultMarker[]>(faultMarkers)
  faultMarkersRef.current = faultMarkers
  // 由挂载 effect 内部赋值：故障标记变化时只重画高亮层（不重建 3D 场景）
  const applyFaultMarkersRef = useRef<() => void>(() => {})
  const faultMarkerKey = JSON.stringify(faultMarkers)

  useEffect(() => {
    setPausedRef.current(paused)
  }, [paused])

  // 父组件每次重渲染都会传一份新数组；只有内容真的变了才重画高亮层。
  useEffect(() => {
    applyFaultMarkersRef.current()
  }, [faultMarkerKey])

  useEffect(() => {
    const baseVisible = showAxes && axesMode === 'base'
    if (baseAxesRef.current) baseAxesRef.current.visible = baseVisible
    for (const group of endEffectorAxesRef.current) group.visible = baseVisible
    for (const group of jointAxesRef.current) {
      group.visible = showAxes && axesMode === 'joint'
    }
    scheduleRenderRef.current()
  }, [showAxes, axesMode])

  useImperativeHandle(ref, () => ({
    refresh: () => {
      const robot = robotRef.current
      if (!robot) return
      frameRobot(robot, cameraRef.current, controlsRef.current,
        contactShadowRef.current, model.baseLink)
    },
    focus: () => {
      const robot = robotRef.current
      if (!robot) return
      frameRobot(robot, cameraRef.current, controlsRef.current,
        contactShadowRef.current, model.baseLink)
    },
    topView: () => {
      const camera = cameraRef.current
      const controls = controlsRef.current
      if (!camera || !controls) return
      camera.up.set(0, 1, 0)
      camera.position.set(0, 2.5, 0.01)
      controls.target.set(0, 0, 0)
      controls.update()
    },
    setJointPositions: (angles: number[], chain?: string) => {
      const robot = robotRef.current
      if (!robot) return
      let changed = false
      chainOf(model, chain).joints.forEach((name, i) => {
        const joint = robot.joints?.[name]
        if (joint && typeof angles[i] === 'number') {
          // `setJointValue` 自己会判"角度没变"并返回 false。机械臂静止时 50Hz
          // 广播重复同一组角度 —— 不排渲染帧，连接期间才不会一直空转 50fps。
          changed = joint.setJointValue(angles[i]) || changed
        }
      })
      if (changed) scheduleRenderRef.current()
    },
  }))

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    if (!isWebGLAvailable()) {
      setWebglError('unsupported')
      return
    }

    let disposed = false
    const width = container.clientWidth || 300
    const height = container.clientHeight || 300

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100)
    camera.position.set(0.9, 0.6, 1.1)

    // ⚠ **不许把这一句的异常放出去。** `isWebGLAvailable()` 上面探的是一个**裸**
    // context, 而这里带 `antialias`/`alpha`, 请求更严 —— "探测通过、创建失败"是真会
    // 发生的组合 (实测在真实 Ubuntu 桌面出现过)。effect 里抛出的异常会被最近的错误边界
    // 接住, 于是**整页控制台**被"页面渲染遇到异常"替换掉: 操作员只因为一个他根本没用到的
    // 3D 面板, 就失去了机械臂的全部控制。这里退回与"没有 WebGL"完全相同的那条降级路径。
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    } catch (error) {
      console.error('WebGL renderer creation failed:', error)
      setWebglError('context')
      return
    }

    sceneRef.current = scene
    cameraRef.current = camera
    renderer.setSize(width, height, false)
    // 全屏展开时画布很大，像素比封顶 2，避免 Retina 3x 全尺寸渲染拖慢帧率。
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    // Force the canvas CSS box to always match its container exactly (not the
    // renderer's own inline px width/height), so resizes can never leave it
    // overflowing or under-filling the parent.
    Object.assign(renderer.domElement.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      zIndex: '1',
    })
    container.appendChild(renderer.domElement)
    rendererRef.current = renderer
    // ACES keeps the highlights on the light-gray shell from clipping into flat white.
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.05

    const ambient = new THREE.AmbientLight(0xf4f7ff, 0.72)
    scene.add(ambient)
    const dir = new THREE.DirectionalLight(0xffffff, 0.6)
    dir.position.set(3, 5, 2)
    scene.add(dir)
    const rim = new THREE.DirectionalLight(0x9fb9ff, 0.45)
    rim.position.set(-3, 2, -2)
    scene.add(rim)
    const hemi = new THREE.HemisphereLight(0xe7f0ff, 0x131a26, 0.45)
    scene.add(hemi)
    lightsRef.current = { ambient, dir, rim, hemi }

    const gridHelper = new THREE.GridHelper(30, 60, 0xffffff, 0xffffff)
    const gridMaterial = gridHelper.material as THREE.Material
    gridMaterial.transparent = true
    gridMaterial.depthWrite = false
    gridHelper.position.y = 0
    gridHelper.renderOrder = 2
    gridHelperRef.current = gridHelper

    const groundPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 30),
      new THREE.MeshPhongMaterial({ color: 0xdce0e0, side: THREE.DoubleSide, transparent: true, opacity: 0.8 }),
    )
    groundPlane.rotation.x = -Math.PI / 2
    groundPlane.position.y = -0.0001
    groundPlane.renderOrder = 1
    groundPlaneRef.current = groundPlane
    scene.add(groundPlane)
    scene.add(gridHelper)

    // Cheap contact shadow: a radial sprite on the floor, not a shadow map. It keeps
    // the model grounded without adding a second render pass on software GL.
    const shadowTexture = makeShadowTexture()
    const contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.8, 0.8),
      new THREE.MeshBasicMaterial({
        map: shadowTexture,
        transparent: true,
        depthWrite: false,
        opacity: 0.32,
      }),
    )
    contactShadow.rotation.x = -Math.PI / 2
    contactShadow.position.y = 0.001
    contactShadow.renderOrder = 3
    contactShadowRef.current = contactShadow
    scene.add(contactShadow)

    let backgroundTexture: THREE.Texture | null = null

    const applyTheme = (dark: boolean) => {
      backgroundTexture?.dispose()
      backgroundTexture = makeGradientTexture(
        dark ? '#0b2c3d' : '#bfe6ff',
        dark ? '#04111b' : '#eaf7ff',
      )
      scene.background = backgroundTexture
      scene.fog = new THREE.Fog(dark ? 0x071c27 : 0xc7dde2, 4, 16)

      ambient.color.setHex(dark ? 0xdfeeff : 0xf4f7ff)
      ambient.intensity = dark ? 0.85 : 0.52
      dir.color.setHex(dark ? 0xf0f8ff : 0xffffff)
      dir.intensity = dark ? 1.15 : 0.9
      rim.color.setHex(dark ? 0x7fbaff : 0x9fb9ff)
      rim.intensity = dark ? 0.85 : 0.55
      hemi.color.setHex(dark ? 0xdfeeff : 0xe7f0ff)
      hemi.groundColor = new THREE.Color(0x131a26)
      hemi.intensity = dark ? 0.55 : 0.42

      if (groundPlane.material instanceof THREE.MeshPhongMaterial) {
        groundPlane.material.color.setHex(dark ? 0x0b2733 : 0xdce0e0)
        groundPlane.material.opacity = dark ? 0.88 : 0.8
        groundPlane.material.emissive = new THREE.Color(dark ? 0x031016 : 0x000000)
        groundPlane.material.emissiveIntensity = dark ? 0.12 : 0
        groundPlane.receiveShadow = true
      }
      ;(contactShadow.material as THREE.MeshBasicMaterial).opacity = dark ? 0.42 : 0.28

      const gridMat = gridHelper.material as THREE.LineBasicMaterial
      gridMat.color.setHex(dark ? 0x0fb7a4 : 0xffffff)
      gridMat.transparent = true
      gridMat.opacity = dark ? 0.22 : 0.55
      gridMat.depthWrite = false

    }
    applyTheme(isDarkTheme())

    const controls = new OrbitControls(camera, renderer.domElement)
    // 关闭阻尼：阻尼会让相机滞后指针约 250~300ms（dampingFactor=0.05 时），
    // 拖动起来像“很卡”。关闭后相机 1:1 跟随指针；且 change 只在相机真正
    // 移动时派发，按需渲染的帧循环依然能在空闲时自动停下来。
    controls.enableDamping = false
    controls.target.set(0, 0.35, 0)
    controlsRef.current = controls

    // 按需渲染：有状态更新/交互/尺寸变化时才排一帧，避免页面待机时也持续
    // 60fps 软件光栅化（软渲染环境下长时间满载容易拖垮渲染进程）。
    let hidden = document.hidden
    let renderPending = false
    let contextLostFlag = false
    let contextLostTimer: ReturnType<typeof setTimeout> | null = null
    let frameId = 0

    const markTexturesDirty = (root: THREE.Object3D) => {
      root.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (!mesh.material) return
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        for (const mat of mats) {
          const m = mat as THREE.Material & Record<string, unknown>
          for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'alphaMap'] as const) {
            const tex = m[key]
            if (tex && typeof tex === 'object' && (tex as { isTexture?: boolean }).isTexture) {
              ;(tex as THREE.Texture).needsUpdate = true
            }
          }
        }
      })
    }

    const renderFrame = () => {
      frameId = 0
      renderPending = false
      if (disposed || hidden || contextLostFlag) return
      controls.update()
      updateFaultLabelPositions()
      renderer.render(scene, camera)
    }

    const scheduleRender = () => {
      if (renderPending || hidden || disposed || contextLostFlag || pausedRef.current) return
      renderPending = true
      frameId = requestAnimationFrame(renderFrame)
    }
    scheduleRenderRef.current = scheduleRender
    setPausedRef.current = (p: boolean) => {
      pausedRef.current = p
      if (p) {
        // 暂停：取消未执行的渲染帧，避免被遮住的下层视口继续消耗渲染资源。
        if (frameId) cancelAnimationFrame(frameId)
        frameId = 0
        renderPending = false
      } else {
        scheduleRender()
      }
    }

    // ── 故障高亮层 ──────────────────────────────────────────────────────────
    // 每个活动故障在对应 link 的可视网格上叠一层半透明红/橙网格（挂成原网格的
    // 子节点，自动继承其变换），并在关节位置上方浮一块标签。原材质一律不动，
    // 故障清除 / 标记变化时整层移除即可恢复原样。
    const faultOverlayMaterials: Record<ViewportFaultSeverity, THREE.MeshBasicMaterial> = {
      critical: new THREE.MeshBasicMaterial({
        color: 0xff3b30,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        toneMapped: false,
      }),
      warning: new THREE.MeshBasicMaterial({
        color: 0xff9f0a,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        toneMapped: false,
      }),
    }
    type FaultVisual = {
      overlays: THREE.Mesh[]
      sprite: THREE.Sprite
      texture: THREE.CanvasTexture
      material: THREE.SpriteMaterial
      link: THREE.Object3D
      height: number
    }
    let faultVisuals: FaultVisual[] = []
    let appliedFaultMarkerKey = ''

    const clearFaultVisuals = () => {
      for (const visual of faultVisuals) {
        for (const overlay of visual.overlays) overlay.parent?.remove(overlay)
        visual.sprite.parent?.remove(visual.sprite)
        visual.texture.dispose()
        visual.material.dispose()
      }
      faultVisuals = []
    }

    const updateFaultLabelPositions = () => {
      const position = new THREE.Vector3()
      for (const visual of faultVisuals) {
        visual.link.getWorldPosition(position)
        // 标签底边贴着关节，别浮在关节上方很高处。
        const offset = visual.height / 2 + 0.008
        visual.sprite.position.set(position.x, position.y + offset, position.z)
      }
    }

    const applyFaultMarkers = () => {
      const markers = faultMarkersRef.current
      const key = JSON.stringify(markers)
      if (key === appliedFaultMarkerKey) return
      appliedFaultMarkerKey = key
      clearFaultVisuals()
      const robot = robotRef.current
      if (robot && markers.length > 0) {
        robot.updateMatrixWorld(true)
        for (const marker of markers) {
          const link = resolveFaultLink(robot, marker)
          if (!link) continue
          const overlays: THREE.Mesh[] = []
          for (const mesh of collectLinkVisualMeshes(link)) {
            const overlay = new THREE.Mesh(mesh.geometry, faultOverlayMaterials[marker.severity])
            overlay.name = '__fault_overlay'
            overlay.renderOrder = 8
            mesh.add(overlay)
            overlays.push(overlay)
          }
          const label = createFaultLabelSprite(marker.label, marker.severity)
          scene.add(label.sprite)
          faultVisuals.push({ overlays, ...label, link })
        }
        updateFaultLabelPositions()
      }
      scheduleRender()
    }
    applyFaultMarkersRef.current = applyFaultMarkers
    applyFaultMarkers()

    // OrbitControls 只在相机实际移动超过 EPS 时派发 change（无阻尼时拖动
    // 结束后不再有惯性帧）——帧循环因此能自动在交互结束时停下来。
    const onControlsChange = () => scheduleRender()
    controls.addEventListener('change', onControlsChange)

    const onVisibilityChange = () => {
      hidden = document.hidden
      if (hidden) {
        if (frameId) cancelAnimationFrame(frameId)
        frameId = 0
        renderPending = false
      } else {
        scheduleRender()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    const onContextLost = (event: Event) => {
      event.preventDefault()
      contextLostFlag = true
      if (frameId) cancelAnimationFrame(frameId)
      frameId = 0
      renderPending = false
      setContextLost(true)
      // GPU 进程重启通常秒级恢复；超过 15s 还没恢复就直接刷新自愈。
      contextLostTimer = setTimeout(() => {
        if (!disposed) window.location.reload()
      }, 15000)
    }
    const onContextRestored = () => {
      contextLostFlag = false
      if (contextLostTimer) {
        clearTimeout(contextLostTimer)
        contextLostTimer = null
      }
      // three.js 内部已重建 GL 状态，但纹理/精灵画布需要标记重新上传。
      markTexturesDirty(scene)
      setContextLost(false)
      scheduleRender()
    }
    renderer.domElement.addEventListener('webglcontextlost', onContextLost, false)
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored, false)

    /** Lift the shell out of flat gray: a little specular/roughness without changing colors. */
    const tuneMaterials = (root: THREE.Object3D) => {
      root.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (!mesh.isMesh) return
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        for (const mat of mats) {
          if (mat instanceof THREE.MeshPhongMaterial) {
            mat.shininess = Math.max(mat.shininess, 28)
            mat.specular = new THREE.Color(0x22262b)
            mat.needsUpdate = true
          } else if (mat instanceof THREE.MeshStandardMaterial) {
            mat.roughness = Math.min(mat.roughness, 0.62)
            mat.metalness = Math.max(mat.metalness, 0.08)
            mat.needsUpdate = true
          }
        }
      })
    }

    const addBaseAxes = (root: THREE.Object3D) => {
      const target = (root as URDFRobot).links?.[model.baseLink]
        ?? root.getObjectByName(model.baseLink) ?? root
      if (!target || target.getObjectByName('__base_axes')) return
      const group = createLabeledAxes(0.12, '__base_axes')
      group.visible = showAxesRef.current && axesModeRef.current === 'base'
      baseAxesRef.current = group
      target.add(group)
    }

    /** 每条链各挂一副末端坐标轴：双臂模型两组都画，单臂就是那一副。 */
    const addEndEffectorAxes = (root: URDFRobot) => {
      endEffectorAxesRef.current = []
      for (const chain of model.chains) {
        const target = root.links?.[chain.endEffector] ?? root.getObjectByName(chain.endEffector)
        if (!target || target.getObjectByName('__end_effector_axes')) continue
        const group = createLabeledAxes(0.08, '__end_effector_axes')
        group.visible = showAxesRef.current && axesModeRef.current === 'base'
        endEffectorAxesRef.current.push(group)
        target.add(group)
      }
    }

    /** 每个关节的转轴画成双向箭头，两端标 `J{n}+` / `J{n}−`；挂在关节上随姿态旋转。 */
    const addJointAxes = (root: URDFRobot) => {
      const jointNames = model.chains.flatMap((chain) => chain.joints)
      jointNames.forEach((name, i) => {
        const joint = root.joints?.[name] as URDFJoint | undefined
        if (!joint || joint.jointType === 'fixed' || joint.getObjectByName('__joint_axes')) return
        const axis = joint.axis?.clone()
        if (!axis || axis.lengthSq() < 1e-12) return
        axis.normalize()

        const length = 0.1
        const color = JOINT_AXIS_COLORS[i % JOINT_AXIS_COLORS.length]
        const group = new THREE.Group()
        group.name = '__joint_axes'

        const addArrow = (dir: THREE.Vector3) => {
          const arrow = new THREE.ArrowHelper(
            dir, new THREE.Vector3(0, 0, 0), length, color, length * 0.22, length * 0.09,
          )
          arrow.renderOrder = 10
          ;(arrow.line.material as THREE.LineBasicMaterial).depthTest = false
          ;(arrow.cone.material as THREE.MeshBasicMaterial).depthTest = false
          group.add(arrow)
        }
        addArrow(axis.clone())
        addArrow(axis.clone().negate())

        const labelScale = length * 0.75
        group.add(createAxisLabelSprite(
          `J${i + 1}+`, color, axis.clone().multiplyScalar(length * 1.2), labelScale,
        ))
        group.add(createAxisLabelSprite(
          `J${i + 1}−`, color, axis.clone().multiplyScalar(-length * 1.2), labelScale,
        ))

        group.visible = showAxesRef.current && axesModeRef.current === 'joint'
        joint.add(group)
        jointAxesRef.current.push(group)
      })
    }

    // 取景必须等**网格真正到齐**，而不是 URDFLoader 的 onComplete：它在 XML
    // 解析完就触发，此时 9 个 STL 网格仍在异步加载（本模型减面后约 6 MB，每个
    // link 一个文件）。
    //
    // ⚠ 不要靠 LoadingManager 的 itemStart/itemEnd 计数判断网格到齐：three 的
    // FileLoader 在模块级表里合并**同 URL 的并发请求**，被合并的那一方不会收到
    // itemStart/itemEnd。React StrictMode（dev）双挂载、或小窗与大图同时加载同一
    // 模型时，第二个 LoadingManager 的 onLoad 会在网格还没挂上时就提前触发（包围
    // 盒为空，取景直接返回），之后网格挂上了也再没有 onProgress 排渲染帧 —— 画面
    // 只剩坐标轴，直到用户拖动视角触发下一帧模型才出现。
    // 改为包一层 URDFLoader.loadMeshCb：每个网格请求由我们自己记账，回调里先让
    // urdf-loader 把网格挂到 link 上，再排一帧；全部完成后才取景。
    //
    // ⚠ 不要改回“N 毫秒没有新网格就算加载完”。2 s 的阈值在冷启动、慢盘、
    // 或全屏弹窗同时再加载一份模型时会被正常加载跨过：相机于是定格在**部分
    // 模型**的包围盒上，后到的关节全部落在视野外（客户反馈的“只显示一部分
    // 关节”）。加载慢不是失败，不能靠时间区分。
    //
    // ⚠ 但只等回调也不够：请求可能既不成功也不失败（连接卡死、代理不回），
    // 网格回调永远不来，面板就永远停在默认机位。所以另设一个 30 s 看门狗：
    // 到点还没完成就按已加载的部分取景，并记下还挂着哪些 URL。30 s 远大于真实
    // 冷启动，不会把“慢”误判成“挂”；看门狗之后如果网格终于到齐，会再取一次
    // 景，把完整模型的机位纠正回来。
    const LOADING_WATCHDOG_MS = 30_000
    const manager = new THREE.LoadingManager()
    const failedMeshes: string[] = []
    const pending = new Set<string>()
    let meshesStarted = 0
    let meshesFinished = 0
    let urdfLoaded = false

    let framed = false
    let stalled = false
    let watchdog: ReturnType<typeof setTimeout> | null = null

    const frame = () => {
      const robot = robotRef.current
      if (!robot) return
      frameRobot(robot, camera, controls, contactShadow, model.baseLink)
      scheduleRender()
    }
    const clearWatchdog = () => {
      if (watchdog) {
        clearTimeout(watchdog)
        watchdog = null
      }
    }
    const finalize = () => {
      if (disposed || !robotRef.current) return
      // 网格是异步挂到 link 上的：onModelLoad 时还没有可叠加的网格，到齐后必须重算一次。
      appliedFaultMarkerKey = ''
      applyFaultMarkers()
      if (framed) {
        // 看门狗已经按部分模型取过景；迟到的网格现在到齐了，纠正机位。
        if (stalled) {
          stalled = false
          frame()
        }
        return
      }
      clearWatchdog()
      framed = true
      if (failedMeshes.length > 0) {
        console.error(
          `RobotViewport: ${failedMeshes.length} mesh(es) failed to load: ${failedMeshes.join(', ')}`,
        )
      }
      frame()
    }
    const startWatchdog = () => {
      clearWatchdog()
      watchdog = setTimeout(() => {
        watchdog = null
        if (disposed || framed || !robotRef.current) return
        framed = true
        stalled = true
        const outstanding = [...pending]
        console.warn(
          `RobotViewport: framing after ${LOADING_WATCHDOG_MS / 1000} s with ` +
          `${outstanding.length} mesh(es) pending` +
          (outstanding.length > 0 ? `: ${outstanding.join(', ')}` : ''),
        )
        appliedFaultMarkerKey = ''
        applyFaultMarkers()
        frame()
      }, LOADING_WATCHDOG_MS)
    }
    const onModelLoad = (robot: URDFRobot) => {
      if (disposed) return
      robot.rotation.x = -Math.PI / 2
      tuneMaterials(robot)
      addEndEffectorAxes(robot)
      addBaseAxes(robot)
      addJointAxes(robot)
      scene.add(robot)
      robotRef.current = robot
      urdfLoaded = true
      // 网格请求在 parse 里已经全部发出；从这里开始计时。
      startWatchdog()
      // 没有网格（只有基本体）时 loadMeshCb 不会再回调，直接取景。
      if (meshesFinished === meshesStarted) finalize()
    }

    const onModelError = (err: unknown) => {
      console.error('RobotViewport: failed to load URDF model', err)
      const material = new THREE.MeshStandardMaterial({ color: 0x4c8bf5 })
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.05, 32), material)
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.5), material)
      arm.position.z = 0.25
      const group = new THREE.Group()
      group.add(base)
      group.add(arm)
      group.rotation.x = -Math.PI / 2
      frameRobot(group, camera, controls, contactShadow, model.baseLink)
      addBaseAxes(group)
      scene.add(group)
      framed = true
      scheduleRender()
    }

    const loader = new URDFLoader(manager)
    // ⚠ 用**函数**而不是按名字查表。查表就等于把 URDF 里 `package://` 的包名抄了
    // 一份到前端: 上游描述包改名那次 (`litearm_urdf` → `litearm_description`, #126)
    // 两边同时改才没事, 而只要有一边没跟上 —— 比如升级后窗口缓存里还是旧模板 ——
    // 每个网格都解析成 null (urdf-loader 只留一句 `not found in provided package
    // list`), 画面上只剩地面与底座坐标轴, 看着像"模型坏了" (issue #150)。
    // 这里只可能加载打包进来的那一份模型, 所以任何包名都指向它所在的目录即可。
    loader.packages = () => model.workingPath.replace(/\/$/, '')
    loader.workingPath = model.workingPath
    // 每个网格自己记账（见上方注释）：不依赖 LoadingManager 的 item 事件，
    // 同 URL 的并发请求被 FileLoader 合并时也不会漏掉渲染帧或提前取景。
    const loadMesh = loader.loadMeshCb
    loader.loadMeshCb = (path, meshManager, material, done) => {
      // StrictMode 第一次挂载已卸载：不再发起请求，免得和当前挂载抢同一批 URL。
      if (disposed) return
      meshesStarted += 1
      pending.add(path)
      const cacheKey = `${model.workingPath}|${path}`
      const cached = meshGeometryCache.get(cacheKey)
      if (cached) {
        // 几何体模板命中：同步建网格并挂上，不走网络、不重新解析 STL。
        pending.delete(path)
        meshesFinished += 1
        const mesh = new THREE.Mesh(cached.clone(), material ?? new THREE.MeshPhongMaterial())
        tuneMaterials(mesh)
        done(mesh)
        scheduleRender()
        if (urdfLoaded && meshesFinished === meshesStarted) finalize()
        return
      }
      loadMesh(path, meshManager, material, (obj, err) => {
        pending.delete(path)
        meshesFinished += 1
        if (disposed) {
          // 卸载后才回来的网格不要挂进废弃场景，顺手释放几何体。
          const mesh = obj as THREE.Mesh | null
          if (mesh?.isMesh) mesh.geometry?.dispose()
          return
        }
        if (err) failedMeshes.push(path)
        else if (obj) {
          const mesh = obj as THREE.Mesh
          if (mesh.isMesh && mesh.geometry) {
            // 模板单独 clone 一份，原几何体随当前场景在卸载时正常释放。
            meshGeometryCache.set(cacheKey, mesh.geometry.clone())
          }
          tuneMaterials(obj)
        }
        // 先让 urdf-loader 把网格挂到 link 上，再排渲染帧。
        done(obj, err)
        scheduleRender()
        if (urdfLoaded && meshesFinished === meshesStarted) finalize()
      })
    }
    loader.load(model.url, onModelLoad, undefined, onModelError)

    scheduleRender()

    let lastWidth = width
    let lastHeight = height
    let resizeRafId = 0
    const handleResize = () => {
      const { clientWidth, clientHeight } = container
      if (clientWidth <= 0 || clientHeight <= 0) return
      if (clientWidth === lastWidth && clientHeight === lastHeight) return
      lastWidth = clientWidth
      lastHeight = clientHeight
      if (resizeRafId) cancelAnimationFrame(resizeRafId)
      resizeRafId = requestAnimationFrame(() => {
        renderer.setSize(clientWidth, clientHeight, false)
        camera.aspect = clientWidth / clientHeight
        camera.updateProjectionMatrix()
        scheduleRender()
      })
    }
    const resizeObserver = new ResizeObserver(handleResize)
    resizeObserver.observe(container)

    const themeObserver = new MutationObserver(() => {
      applyTheme(isDarkTheme())
      scheduleRender()
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })

    return () => {
      disposed = true
      scheduleRenderRef.current = () => {}
      setPausedRef.current = () => {}
      applyFaultMarkersRef.current = () => {}
      clearFaultVisuals()
      faultOverlayMaterials.critical.dispose()
      faultOverlayMaterials.warning.dispose()
      clearWatchdog()
      if (frameId) cancelAnimationFrame(frameId)
      if (resizeRafId) cancelAnimationFrame(resizeRafId)
      if (contextLostTimer) clearTimeout(contextLostTimer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      controls.removeEventListener('change', onControlsChange)
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost, false)
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored, false)
      resizeObserver.disconnect()
      themeObserver.disconnect()
      controls.dispose()
      backgroundTexture?.dispose()
      shadowTexture.dispose()
      disposeSceneResources(scene)
      renderer.dispose()
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement)
      }
      sceneRef.current = null
      cameraRef.current = null
      rendererRef.current = null
      controlsRef.current = null
      robotRef.current = null
      baseAxesRef.current = null
      endEffectorAxesRef.current = []
      contactShadowRef.current = null
    }
  }, [model])

  if (webglError) {
    return (
      <div className={className} style={{ position: 'relative', width: '100%', height: '100%' }}>
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            padding: '2rem',
            fontSize: '0.875rem',
            color: 'var(--color-destructive, #dc2626)',
          }}
        >
          {webglError === 'unsupported' ? t('common:render.webglUnsupported') : t('common:render.webglContextFailed')}
        </div>
      </div>
    )
  }

  return (
    <div className={className} style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div ref={containerRef} style={{ position: 'absolute', inset: 0 }} />
      {contextLost ? (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 10,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.75rem',
            padding: '2rem',
            textAlign: 'center',
            fontSize: '0.875rem',
            color: 'var(--color-destructive, #dc2626)',
            background: 'var(--background)',
          }}
        >
          <div>{t('common:render.webglContextLost')}</div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: '0.375rem 0.875rem',
              borderRadius: '0.5rem',
              border: '1px solid var(--border)',
              background: 'var(--secondary)',
              color: 'var(--foreground)',
              cursor: 'pointer',
            }}
          >
            {t('common:render.refreshNow')}
          </button>
        </div>
      ) : null}
    </div>
  )
})
