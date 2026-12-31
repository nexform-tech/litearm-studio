import { useMemo, useState } from 'react'
import type { TFunction } from 'i18next'
import type { HandeyeState } from '@/lib/handeye/client'

type Vec3 = [number, number, number]
type Mat4 = number[][]

const IDENTITY: Mat4 = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
]

function matMul(a: Mat4, b: Mat4): Mat4 {
  const out = Array.from({ length: 4 }, () => [0, 0, 0, 0])
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) sum += a[i][k] * b[k][j]
      out[i][j] = sum
    }
  }
  return out
}

function apply(m: Mat4, p: Vec3): Vec3 {
  return [
    m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
    m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
    m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
  ]
}

function origin(m: Mat4): Vec3 {
  return apply(m, [0, 0, 0])
}

function axisEnd(m: Mat4, axis: number, length: number): Vec3 {
  const unit: Vec3 = axis === 0 ? [length, 0, 0] : axis === 1 ? [0, length, 0] : [0, 0, length]
  return apply(m, unit)
}

function project(p: Vec3, az: number, el: number): { x: number; y: number } {
  const ca = Math.cos(az)
  const sa = Math.sin(az)
  const ce = Math.cos(el)
  const se = Math.sin(el)
  const x1 = ca * p[0] - sa * p[1]
  const y1 = sa * p[0] + ca * p[1]
  const up = p[2] * ce - y1 * se
  return { x: x1, y: -up }
}

type Frame = { matrix: Mat4; kind: 'base' | 'camera' | 'board' }

export function HandeyeScene3D({
  t,
  state,
}: {
  t: TFunction
  state: HandeyeState
}) {
  const result = state.result
  const [az, setAz] = useState(0.7)
  const [el, setEl] = useState(0.5)
  const [drag, setDrag] = useState<{ x: number; y: number; az: number; el: number } | null>(
    null,
  )

  const scene = useMemo(() => {
    if (!result) return null
    const transforms = Object.fromEntries(result.transforms.map((item) => [item.name, item.matrix]))
    const poses = result.poses
      .map((pose) => pose.TBaseFlange)
      .filter((m) => Array.isArray(m) && m.length === 4)
    const frames: Frame[] = [{ matrix: IDENTITY, kind: 'base' }]
    const boardCorners: Vec3[][] = []
    const boardWidth = (state.board?.physicalWidthMm ?? 210) / 1000
    const boardHeight = (state.board?.physicalHeightMm ?? 150) / 1000
    const localCorners: Vec3[] = [
      [0, 0, 0],
      [boardWidth, 0, 0],
      [boardWidth, boardHeight, 0],
      [0, boardHeight, 0],
    ]
    const addBoard = (m: Mat4 | undefined) => {
      if (!m) return
      frames.push({ matrix: m, kind: 'board' })
      boardCorners.push(localCorners.map((corner) => apply(m, corner)))
    }
    const cameraPath: Vec3[] = []
    if (state.mode === 'eye_in_hand') {
      const tFlangeCam = transforms.T_flange_cam
      const tBaseBoard = transforms.T_base_board
      addBoard(tBaseBoard)
      if (tFlangeCam) {
        for (const pose of poses) {
          const camera = matMul(pose, tFlangeCam)
          frames.push({ matrix: camera, kind: 'camera' })
          cameraPath.push(origin(camera))
        }
      }
    } else {
      const tBaseCam = transforms.T_base_cam
      const tFlangeBoard = transforms.T_flange_board
      if (tBaseCam) frames.push({ matrix: tBaseCam, kind: 'camera' })
      if (tFlangeBoard) {
        for (const pose of poses) addBoard(matMul(pose, tFlangeBoard))
      }
    }
    const points: Vec3[] = []
    for (const frame of frames) {
      points.push(origin(frame.matrix))
      for (const axis of [0, 1, 2]) points.push(axisEnd(frame.matrix, axis, 0.05))
    }
    for (const corners of boardCorners) points.push(...corners)
    points.push(...cameraPath)
    if (points.length === 0) return null
    const projected = points.map((p) => project(p, az, el))
    const xs = projected.map((p) => p.x)
    const ys = projected.map((p) => p.y)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const width = Math.max(maxX - minX, 1e-3)
    const height = Math.max(maxY - minY, 1e-3)
    const scale = Math.min(560 / width, 320 / height)
    const offsetX = 300 - ((minX + maxX) / 2) * scale
    const offsetY = 180 - ((minY + maxY) / 2) * scale
    const map = (p: Vec3) => {
      const q = project(p, az, el)
      return { x: q.x * scale + offsetX, y: q.y * scale + offsetY }
    }
    return { frames, boardCorners, cameraPath, map }
  }, [result, state.board?.physicalWidthMm, state.board?.physicalHeightMm, state.mode, az, el])

  if (!result || !scene) {
    return <div className="text-xs text-muted-foreground">{t('handeye:resultEmpty')}</div>
  }

  const axes = [
    { color: '#dc2626', index: 0 },
    { color: '#16a34a', index: 1 },
    { color: '#2563eb', index: 2 },
  ]
  return (
    <div className="flex flex-col gap-1">
      <svg
        viewBox="0 0 600 360"
        className="h-[22rem] w-full cursor-grab touch-none rounded-lg border border-line bg-muted/20 active:cursor-grabbing"
        role="img"
        aria-label={t('handeye:scene3DTitle')}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          setDrag({ x: event.clientX, y: event.clientY, az, el })
        }}
        onPointerMove={(event) => {
          if (!drag) return
          setAz(drag.az + (event.clientX - drag.x) * 0.01)
          setEl(Math.max(-1.3, Math.min(1.3, drag.el + (event.clientY - drag.y) * 0.01)))
        }}
        onPointerUp={() => setDrag(null)}
        onPointerCancel={() => setDrag(null)}
      >
        {scene.cameraPath.length > 1 ? (
          <polyline
            points={scene.cameraPath.map((p) => {
              const q = scene.map(p)
              return `${q.x},${q.y}`
            }).join(' ')}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.35"
            strokeDasharray="4 4"
          />
        ) : null}
        {scene.boardCorners.map((corners, i) => (
          <polygon
            key={`board-${i}`}
            points={corners.map((p) => {
              const q = scene.map(p)
              return `${q.x},${q.y}`
            }).join(' ')}
            fill="#f59e0b"
            fillOpacity="0.18"
            stroke="#d97706"
            strokeWidth="1.5"
          />
        ))}
        {scene.frames.map((frame, i) => {
          const o = scene.map(origin(frame.matrix))
          const color =
            frame.kind === 'base' ? '#64748b' : frame.kind === 'camera' ? '#7c3aed' : '#d97706'
          return (
            <g key={`frame-${i}`}>
              {axes.map((axis) => {
                const end = scene.map(axisEnd(frame.matrix, axis.index, 0.05))
                return (
                  <line
                    key={axis.index}
                    x1={o.x}
                    y1={o.y}
                    x2={end.x}
                    y2={end.y}
                    stroke={axis.color}
                    strokeWidth={frame.kind === 'base' ? 2 : 1.2}
                    strokeOpacity={frame.kind === 'base' ? 1 : 0.85}
                  />
                )
              })}
              <circle
                cx={o.x}
                cy={o.y}
                r={frame.kind === 'base' ? 3.5 : 2.5}
                fill={color}
              />
            </g>
          )
        })}
      </svg>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-slate-500" />
          {t('handeye:sceneBase')}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-amber-600" />
          {t('handeye:sceneBoard')}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="size-2 rounded-full bg-violet-600" />
          {t('handeye:sceneCamera')}
        </span>
        <span className="ml-auto">X red · Y green · Z blue</span>
      </div>
    </div>
  )
}
