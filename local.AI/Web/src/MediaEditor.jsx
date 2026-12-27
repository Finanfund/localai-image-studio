import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, Ellipsis, Eraser, Hand, Paintbrush, Undo2, X } from 'lucide-react'
import { LazyBrush } from '@localai-mask/vendor/lazy-brush.js'
import { featherMask } from './maskFeather.js'
import { MagneticMaskTrace } from './maskMagnetic.js'
import './media.css'

const fullCrop = { left: 0, top: 0, right: 1, bottom: 1 }
const maskColor = [169, 166, 255]
const maskOpacity = 0.6
const maxMaskFeather = 48
const initialMaskView = { x: 0, y: 0, zoom: 1 }
const maskTools = [['brush', '画笔', Paintbrush], ['erase', '橡皮', Eraser], ['move', '移动', Hand]]
const rangeKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const pngSignature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

function loadImage(src) {
  const image = new Image()
  image.src = src
  return image.decode().then(() => image)
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function toPng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法生成 PNG。')), 'image/png')
  })
}

function pngChunk(name, data = new Uint8Array(0)) {
  const header = new Uint8Array(8)
  const checksum = new Uint8Array(4)
  new DataView(header.buffer).setUint32(0, data.length)
  header.set(new TextEncoder().encode(name), 4)
  let crc = 0xffffffff
  for (const byte of header.subarray(4)) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  new DataView(checksum.buffer).setUint32(0, crc ^ 0xffffffff)
  return [header, data, checksum]
}

async function toMaskPng(canvas, channel) {
  const { width, height } = canvas
  const { data } = canvas.getContext('2d').getImageData(0, 0, width, height)
  const scanlines = new Uint8Array((width + 1) * height)
  // Each row starts with filter type zero followed by one grayscale byte per pixel.
  for (let y = 0; y < height; y += 1) {
    const row = y * (width + 1) + 1
    const rgbaRow = y * width * 4 + channel
    for (let x = 0; x < width; x += 1) scanlines[row + x] = data[rgbaRow + 4 * x]
  }
  const stream = new Blob([scanlines]).stream().pipeThrough(new CompressionStream('deflate'))
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer())
  const header = new Uint8Array(13)
  const dimensions = new DataView(header.buffer)
  dimensions.setUint32(0, width)
  dimensions.setUint32(4, height)
  header[8] = 8
  return new Blob([
    pngSignature,
    ...pngChunk('IHDR', header),
    ...pngChunk('IDAT', compressed),
    ...pngChunk('IEND'),
  ], { type: 'image/png' })
}

function getDimensions(image, quarterTurns, fineAngle) {
  const { naturalWidth: width, naturalHeight: height } = image
  const angle = fineAngle * Math.PI / 180
  const cosine = Math.cos(angle)
  const sine = Math.abs(Math.sin(angle))
  const rotatedWidth = Math.ceil(width * cosine + height * sine)
  const rotatedHeight = Math.ceil(height * cosine + width * sine)
  return quarterTurns % 2 ? { width: rotatedHeight, height: rotatedWidth } : { width: rotatedWidth, height: rotatedHeight }
}

function cropPixels(crop, { width, height }) {
  const left = clamp(Math.round(crop.left * width), 0, width - 1)
  const top = clamp(Math.round(crop.top * height), 0, height - 1)
  const right = clamp(Math.round(crop.right * width), left + 1, width)
  const bottom = clamp(Math.round(crop.bottom * height), top + 1, height)
  return { left, top, width: right - left, height: bottom - top }
}

function cropImage(source, image, dimensions, crop, angle, background) {
  const canvas = makeCanvas(crop.width, crop.height)
  const context = canvas.getContext('2d')
  if (background) {
    context.fillStyle = background
    context.fillRect(0, 0, canvas.width, canvas.height)
  }
  context.translate(dimensions.width / 2 - crop.left, dimensions.height / 2 - crop.top)
  context.rotate(angle * Math.PI / 180)
  context.drawImage(source, -image.naturalWidth / 2, -image.naturalHeight / 2, image.naturalWidth, image.naturalHeight)
  return canvas
}

function maskToOverlay(context, originalMask, width, height) {
  context.drawImage(originalMask, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, width, height)
  const { data } = pixels
  for (let index = 0; index < data.length; index += 4) {
    const value = (0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2]) / 255
    data[index + 3] *= value
    data[index] = maskColor[0]
    data[index + 1] = maskColor[1]
    data[index + 2] = maskColor[2]
  }
  context.putImageData(pixels, 0, 0)
}

function paintSegment(context, stroke, from, to = from) {
  const { width, height } = context.canvas
  context.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over'
  context.fillStyle = `rgb(${maskColor.join(' ')})`
  context.strokeStyle = context.fillStyle
  context.lineCap = 'round'
  context.lineWidth = stroke.size
  context.beginPath()
  if (to === from) {
    context.arc(from.x * width, from.y * height, stroke.size / 2, 0, 2 * Math.PI)
    context.fill()
  } else {
    context.moveTo(from.x * width, from.y * height)
    context.lineTo(to.x * width, to.y * height)
    context.stroke()
  }
  context.globalCompositeOperation = 'source-over'
}

function applyMaskAction(context, action) {
  if (action.kind === 'stroke') {
    action.points.forEach((point, index) => paintSegment(context, action, action.points[index - 1] ?? point, point))
    return
  }

  const { width, height } = context.canvas
  if (action.kind === 'clear' || action.operation === 'replace') context.clearRect(0, 0, width, height)
  if (action.kind === 'clear') return

  context.fillStyle = `rgb(${maskColor.join(' ')})`
  if (action.kind === 'invert') {
    context.globalCompositeOperation = 'source-out'
    context.fillRect(0, 0, width, height)
  } else {
    context.globalCompositeOperation = action.operation === 'subtract' ? 'destination-out' : 'source-over'
    context.beginPath()
    const [first, ...remaining] = action.points
    context.moveTo(first.x * width, first.y * height)
    for (const point of remaining) context.lineTo(point.x * width, point.y * height)
    context.closePath()
    context.fill('evenodd')
  }
  context.globalCompositeOperation = 'source-over'
}

function hasLassoArea(points, bounds) {
  if (points.length < 3) return false
  const [origin, second] = points
  return points.slice(2).some(point => {
    const cross = (second.x - origin.x) * (point.y - origin.y) - (second.y - origin.y) * (point.x - origin.x)
    return Math.abs(cross) * bounds.width * bounds.height > 0.5
  })
}

function maskPoint(event, bounds) {
  return { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height }
}

const insideMask = point => point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1

function maskGesturePosition(pointers) {
  const [first, second] = pointers.values()
  if (!second) return { ...first, distance: 0 }
  return {
    x: (first.x + second.x) / 2,
    y: (first.y + second.y) / 2,
    distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
  }
}

function moveMaskView(view, previous, current, bounds, pageScale = 1) {
  const zoom = previous.distance
    ? clamp(view.zoom * current.distance / previous.distance, 1, 8)
    : view.zoom
  const ratio = zoom / view.zoom
  const centerX = bounds.left + bounds.width / 2
  const centerY = bounds.top + bounds.height / 2
  return {
    x: (current.x - centerX - (previous.x - centerX) * ratio) / pageScale + view.x * ratio,
    y: (current.y - centerY - (previous.y - centerY) * ratio) / pageScale + view.y * ratio,
    zoom,
  }
}

function constrainMaskView({ x, y, zoom }, viewportWidth, viewportHeight, surfaceWidth, surfaceHeight) {
  // Keep a portion of the image in view even when dragging a smaller axis.
  const maxOffset = (viewport, image) => (viewport + image) / 2 - Math.min(48, viewport, image)
  const maxX = maxOffset(viewportWidth, surfaceWidth * zoom)
  const maxY = maxOffset(viewportHeight, surfaceHeight * zoom)
  return { x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY), zoom }
}

function renderMaskView(surface, { x, y, zoom }) {
  surface.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`
}

function magnifierBox(pointer, bounds) {
  const gutter = 6
  const gap = 30
  const { width, height } = bounds
  const size = Math.floor(Math.min(116, width - 2 * gutter, height - 2 * gutter, Math.max(width, height) / 2 - gap - gutter))
  if (size < 40) return null
  const x = clamp(pointer.clientX - bounds.left, 0, width)
  const y = clamp(pointer.clientY - bounds.top, 0, height)
  const centeredX = clamp(x - size / 2, gutter, width - size - gutter)
  const centeredY = clamp(y - size / 2, gutter, height - size - gutter)
  if (y >= size + gap + gutter) return { size, x: centeredX, y: y - size - gap }
  if (height - y >= size + gap + gutter) return { size, x: centeredX, y: y + gap }
  if (x >= size + gap + gutter) return { size, x: x - size - gap, y: centeredY }
  return { size, x: x + gap, y: centeredY }
}

function fixedMagnifierBox(pointer, { width, height }, preferredCorner) {
  const gutter = 8
  const clearance = 12
  const size = Math.floor(Math.min(180, width / 2 - gutter - clearance, height - gutter * 2))
  if (size < 40) return null
  const corners = [
    { x: gutter, y: gutter }, { x: width - size - gutter, y: gutter },
    { x: gutter, y: height - size - gutter }, { x: width - size - gutter, y: height - size - gutter },
  ]
  const overlapsTouch = ({ x, y }) => (
    pointer.clientX >= x - clearance && pointer.clientX <= x + size + clearance &&
    pointer.clientY >= y - clearance && pointer.clientY <= y + size + clearance
  )
  const corner = overlapsTouch(corners[preferredCorner])
    ? corners.findIndex(position => !overlapsTouch(position))
    : preferredCorner
  return corner < 0 ? null : { ...corners[corner], size, corner }
}

function drawMaskMagnifier(canvas, image, overlay, point, box, displayScale, brushSize) {
  if (!box) {
    canvas.style.visibility = ''
    return null
  }
  const { size, x, y } = box
  const backingSize = Math.round(size * Math.min(window.devicePixelRatio || 1, 2))
  if (canvas.width !== backingSize || canvas.height !== backingSize) {
    canvas.width = backingSize
    canvas.height = backingSize
  }
  canvas.style.width = `${size}px`
  canvas.style.height = `${size}px`
  canvas.style.transform = `translate3d(${x}px, ${y}px, 0)`
  canvas.style.visibility = 'visible'

  const context = canvas.getContext('2d')
  const deviceScale = backingSize / size
  const zoomScale = displayScale * 2.5
  const center = size / 2
  const { width, height } = overlay
  const imageX = point.x * width
  const imageY = point.y * height
  const radius = center / zoomScale + 1
  const left = clamp(Math.floor(imageX - radius), 0, width)
  const right = clamp(Math.ceil(imageX + radius), 0, width)
  const top = clamp(Math.floor(imageY - radius), 0, height)
  const bottom = clamp(Math.ceil(imageY + radius), 0, height)
  context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0)
  context.clearRect(0, 0, size, size)
  if (right > left && bottom > top) {
    const sourceWidth = right - left
    const sourceHeight = bottom - top
    const region = [
      left, top, sourceWidth, sourceHeight,
      center + (left - imageX) * zoomScale, center + (top - imageY) * zoomScale,
      sourceWidth * zoomScale, sourceHeight * zoomScale,
    ]
    context.drawImage(image, ...region)
    context.save()
    context.globalAlpha = maskOpacity
    context.drawImage(overlay, ...region)
    context.restore()
  }

  context.beginPath()
  context.arc(center, center, brushSize * zoomScale / 2, 0, 2 * Math.PI)
  context.moveTo(center - 4, center)
  context.lineTo(center + 4, center)
  context.moveTo(center, center - 4)
  context.lineTo(center, center + 4)
  context.strokeStyle = '#151525'
  context.lineWidth = 3
  context.stroke()
  context.strokeStyle = '#fff'
  context.lineWidth = 1
  context.stroke()
  return box
}

function drawMaskGuide(guide, pointer, lens, radius, connectLens) {
  guide.style.visibility = lens ? 'visible' : ''
  if (!lens) return
  const [leader, brush] = guide.children
  const { clientX: x, clientY: y } = pointer
  const dx = lens.x + lens.size / 2 - x
  const dy = lens.y + lens.size / 2 - y
  const distance = Math.hypot(dx, dy)
  const showLeader = connectLens && distance > radius + lens.size / 2
  leader.style.visibility = showLeader ? '' : 'hidden'
  if (showLeader) {
    const edge = radius / distance
    leader.setAttribute('x1', x + dx * edge)
    leader.setAttribute('y1', y + dy * edge)
    leader.setAttribute('x2', x + dx)
    leader.setAttribute('y2', y + dy)
  }
  brush.setAttribute('cx', x)
  brush.setAttribute('cy', y)
  brush.setAttribute('r', radius)
}

function cropHandle(event, bounds, crop) {
  const x = event.clientX - bounds.left
  const y = event.clientY - bounds.top
  const left = crop.left * bounds.width
  const right = crop.right * bounds.width
  const top = crop.top * bounds.height
  const bottom = crop.bottom * bounds.height
  const hit = event.pointerType === 'touch' ? 24 : 15

  if (x < left - hit || x > right + hit || y < top - hit || y > bottom + hit) return 'draw'
  const leftDistance = Math.abs(x - left)
  const rightDistance = Math.abs(x - right)
  const topDistance = Math.abs(y - top)
  const bottomDistance = Math.abs(y - bottom)
  const horizontal = Math.min(leftDistance, rightDistance) <= hit ? (leftDistance <= rightDistance ? 'w' : 'e') : ''
  const vertical = Math.min(topDistance, bottomDistance) <= hit ? (topDistance <= bottomDistance ? 'n' : 's') : ''
  const entireImage = crop.left === 0 && crop.top === 0 && crop.right === 1 && crop.bottom === 1
  return vertical + horizontal || (entireImage ? 'draw' : 'move')
}

const cursors = {
  draw: 'crosshair', move: 'move', w: 'ew-resize', e: 'ew-resize', n: 'ns-resize', s: 'ns-resize',
  nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize',
}

function resizeCrop(start, dx, dy, handle, bounds) {
  const { left, top, right, bottom } = start
  if (handle === 'move') {
    const shiftX = clamp(dx, -left, 1 - right)
    const shiftY = clamp(dy, -top, 1 - bottom)
    return { left: left + shiftX, right: right + shiftX, top: top + shiftY, bottom: bottom + shiftY }
  }
  const minWidth = Math.min(right - left, 32 / bounds.width)
  const minHeight = Math.min(bottom - top, 32 / bounds.height)
  return {
    left: handle.includes('w') ? clamp(left + dx, 0, right - minWidth) : left,
    right: handle.includes('e') ? clamp(right + dx, left + minWidth, 1) : right,
    top: handle.includes('n') ? clamp(top + dy, 0, bottom - minHeight) : top,
    bottom: handle.includes('s') ? clamp(bottom + dy, top + minHeight, 1) : bottom,
  }
}

function snapshotVisibleMask(source, image, viewport, original) {
  const { width, height } = source
  // Include the feather neighbourhood around the visible region so the viewport edge cannot become a mask edge.
  const padding = maxMaskFeather + 2
  const left = Math.max(0, Math.floor((viewport.left - image.left) * width / image.width) - padding)
  const top = Math.max(0, Math.floor((viewport.top - image.top) * height / image.height) - padding)
  const right = Math.min(width, Math.ceil((viewport.right - image.left) * width / image.width) + padding)
  const bottom = Math.min(height, Math.ceil((viewport.bottom - image.top) * height / image.height) + padding)
  const visibleWidth = right - left
  const visibleHeight = bottom - top
  if (visibleWidth <= 0 || visibleHeight <= 0) return null

  const previewScale = Math.min(1, 1024 / Math.max(visibleWidth, visibleHeight))
  const canvas = makeCanvas(Math.max(1, Math.round(visibleWidth * previewScale)), Math.max(1, Math.round(visibleHeight * previewScale)))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  context.drawImage(source, left, top, visibleWidth, visibleHeight, 0, 0, canvas.width, canvas.height)
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  for (let index = 3; index < data.length; index += 4) {
    if (!data[index]) continue
    const guide = original ? makeCanvas(canvas.width, canvas.height) : null
    guide?.getContext('2d').drawImage(original, left, top, visibleWidth, visibleHeight, 0, 0, canvas.width, canvas.height)
    return {
      canvas, guide, scale: previewScale,
      style: { inset: `${top / height * 100}% auto auto ${left / width * 100}%`,
        width: `${visibleWidth / width * 100}%`, height: `${visibleHeight / height * 100}%`, opacity: maskOpacity },
    }
  }
  return null
}

function MaskFeatherPreview({ selection, radius, strength, original }) {
  const preview = useRef(null)
  const pending = useRef(false)
  const [result, setResult] = useState(null)

  useEffect(() => {
    if (!selection) {
      if (result) setResult(null)
      return
    }
    if (!radius || pending.current || (result?.selection === selection && result.radius === radius && result.strength === strength)) return
    // Finish the current preview before sampling the latest slider value or a new drag.
    pending.current = true
    const finish = stencil => {
      pending.current = false
      setResult({ selection, radius, strength, stencil })
    }
    featherMask(selection.canvas, radius * selection.scale, selection.guide, strength).then(finish, () => finish(null))
  }, [selection, radius, strength, result])

  const stencil = radius && selection && result?.selection === selection ? result.stencil : null
  useLayoutEffect(() => {
    if (!stencil) return
    const context = preview.current.getContext('2d')
    context.clearRect(0, 0, stencil.width, stencil.height)
    context.drawImage(stencil, 0, 0)
    context.globalCompositeOperation = 'source-in'
    context.fillStyle = `rgb(${maskColor.join(' ')})`
    context.fillRect(0, 0, stencil.width, stencil.height)
    context.globalCompositeOperation = 'source-over'
    const source = original.current
    source.style.visibility = 'hidden'
    return () => { source.style.visibility = '' }
  }, [original, stencil])

  return selection && <canvas ref={preview} width={selection.canvas.width} height={selection.canvas.height}
    style={selection.style} hidden={!stencil} aria-hidden="true" />
}

function visibleImageCenter(viewSize, imageSize, offset) {
  const center = viewSize / 2 + offset
  return (Math.max(0, center - imageSize / 2) + Math.min(viewSize, center + imageSize / 2)) / 2
}

function featherSampleFill(radius, feather) {
  const color = maskColor.join(' ')
  if (!feather) return `rgb(${color} / ${maskOpacity})`
  const start = Math.max(0, radius - feather)
  const stops = Array.from({ length: 7 }, (_, index) => {
    const offset = start + (radius - start) * index / 6
    const t = (radius - offset) / feather
    return `rgb(${color} / ${maskOpacity * t * t * (3 - 2 * t)}) ${offset / radius * 100}%`
  })
  return `radial-gradient(circle closest-side, ${stops.join(', ')})`
}

export default function MediaEditor({ asset, url, maskUrl, mode, initialRotation = 0, maskLoupeMode = 'follow', mobileBack = false,
  formatSize = (width, height) => `${width} × ${height}`, onClose, onSave }) {
  return (
    <Editor key={`${asset.id}:${mode}:${url}:${maskUrl}`} {...{ asset, url, maskUrl, mode, initialRotation, maskLoupeMode, mobileBack, formatSize, onClose, onSave }} />
  )
}

function MaskRange({ label, min, max, value, disabled, onChange, onPreview, unit = 'px' }) {
  const keyboardTimer = useRef(null)
  useEffect(() => () => clearTimeout(keyboardTimer.current), [])

  function endPreview() {
    clearTimeout(keyboardTimer.current)
    onPreview?.(false)
  }

  return (
    <label className="lai-media-range lai-mask-range">
      <span>{label}</span>
      <input type="range" min={min} max={max} value={value} disabled={disabled}
        style={{ '--range-progress': `${(value - min) / (max - min) * 100}%` }}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return
          clearTimeout(keyboardTimer.current)
          event.currentTarget.setPointerCapture(event.pointerId)
          onPreview?.(true)
        }}
        onPointerUp={endPreview} onPointerCancel={endPreview} onLostPointerCapture={endPreview} onBlur={endPreview}
        onKeyDown={event => {
          if (!rangeKeys.has(event.key)) return
          clearTimeout(keyboardTimer.current)
          onPreview?.(true)
        }}
        onKeyUp={event => {
          if (!rangeKeys.has(event.key)) return
          clearTimeout(keyboardTimer.current)
          keyboardTimer.current = setTimeout(endPreview, 400)
        }}
        onChange={event => onChange(Number(event.target.value))} />
      <output>{value}{unit === '%' ? '%' : ` ${unit}`}</output>
    </label>
  )
}

function Editor({ asset, url, maskUrl, mode, initialRotation, maskLoupeMode, mobileBack, formatSize, onClose, onSave }) {
  const cropping = mode === 'crop'
  const dialog = useRef(null)
  const viewport = useRef(null)
  const maskSurface = useRef(null)
  const magnifier = useRef(null)
  const magnifierCorner = useRef(1)
  const brushGuide = useRef(null)
  const stabilizerGuide = useRef(null)
  const lassoPath = useRef(null)
  const magneticSession = useRef(null)
  const maskView = useRef(initialMaskView)
  const overlay = useRef(null)
  const baseOverlay = useRef(null)
  const gesture = useRef(null)
  const maskHistory = useRef([])
  const undoneActions = useRef([])
  const [media, setMedia] = useState(null)
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })
  const [crop, setCrop] = useState(fullCrop)
  const [rotation, setRotation] = useState(initialRotation)
  const [fineAngle, setFineAngle] = useState(0)
  const [brush, setBrush] = useState(36)
  const [stabilizer, setStabilizer] = useState(0)
  const [finishStroke, setFinishStroke] = useState(true)
  const [maskTool, setMaskTool] = useState('brush')
  const [maskMore, setMaskMore] = useState(false)
  const [lassoOperation, setLassoOperation] = useState('add')
  const [magneticDraft, setMagneticDraft] = useState(null)
  const [feather, setFeather] = useState(0)
  const [edgeAware, setEdgeAware] = useState(false)
  const [edgeStrength, setEdgeStrength] = useState(60)
  const [maskAdjustment, setMaskAdjustment] = useState(null)
  const [historyCounts, setHistoryCounts] = useState({ undo: 0, redo: 0 })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const modal = dialog.current
    modal.showModal()
    return () => modal.close()
  }, [])

  useEffect(() => () => {
    magneticSession.current?.trace.close()
    magneticSession.current = null
  }, [])

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setViewportSize(entry.contentRect))
    observer.observe(viewport.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let active = true
    Promise.all([loadImage(url), maskUrl ? loadImage(maskUrl) : null]).then(([image, mask]) => {
      if (!active) return
      if (!cropping && mask) {
        const base = makeCanvas(image.naturalWidth, image.naturalHeight)
        maskToOverlay(base.getContext('2d', { willReadFrequently: true }), mask, base.width, base.height)
        baseOverlay.current = base
      }
      setMedia({ image, mask })
    }).catch(() => {
      if (active) setError('无法读取图片或蒙版。')
    })
    return () => { active = false }
  }, [url, maskUrl, cropping])

  useLayoutEffect(() => {
    if (overlay.current && baseOverlay.current) overlay.current.getContext('2d').drawImage(baseOverlay.current, 0, 0)
  }, [media])

  const angle = rotation * 90 + fineAngle
  const dimensions = media ? getDimensions(media.image, rotation, fineAngle) : null
  const scale = dimensions ? Math.min(viewportSize.width / dimensions.width, viewportSize.height / dimensions.height) : 0
  const surfaceWidth = dimensions ? dimensions.width * scale : 0
  const surfaceHeight = dimensions ? dimensions.height * scale : 0
  const pixelCrop = dimensions ? cropPixels(crop, dimensions) : null
  const movingMask = maskTool === 'move'
  const fixedLoupe = maskLoupeMode === 'fixed'

  useLayoutEffect(() => {
    if (!maskSurface.current) return
    maskView.current = constrainMaskView(maskView.current, viewportSize.width, viewportSize.height, surfaceWidth, surfaceHeight)
    renderMaskView(maskSurface.current, maskView.current)
  }, [viewportSize.width, viewportSize.height, surfaceWidth, surfaceHeight])

  function rotate(direction) {
    setRotation(value => (value + direction + 4) % 4)
    setCrop(({ left, top, right, bottom }) => direction > 0
      ? { left: 1 - bottom, top: left, right: 1 - top, bottom: right }
      : { left: top, top: 1 - right, right: bottom, bottom: 1 - left })
  }

  function showMagnifier(event, point, brushSize, stabilized = false) {
    if (event.pointerType !== 'touch') return
    const bounds = viewport.current.getBoundingClientRect()
    const pageScale = bounds.width / viewportSize.width
    const pointer = { clientX: (event.clientX - bounds.left) / pageScale, clientY: (event.clientY - bounds.top) / pageScale }
    const localBounds = { left: 0, top: 0, width: viewportSize.width, height: viewportSize.height }
    const displayScale = scale * maskView.current.zoom
    const box = fixedLoupe
      ? fixedMagnifierBox(pointer, localBounds, magnifierCorner.current)
      : magnifierBox(pointer, localBounds)
    if (fixedLoupe && box) magnifierCorner.current = box.corner
    const lens = drawMaskMagnifier(magnifier.current, media.image, overlay.current, point, box, displayScale, brushSize)
    drawMaskGuide(brushGuide.current, pointer, lens, brushSize * displayScale / 2, !fixedLoupe)
    brushGuide.current.lastElementChild.style.visibility = stabilized ? 'hidden' : ''
  }

  function hideMagnifier() {
    magnifier.current.style.visibility = ''
    brushGuide.current.style.visibility = ''
    stabilizerGuide.current.style.visibility = ''
  }

  function showStrokeGuide(raw, point, size) {
    const screen = viewport.current.getBoundingClientRect()
    const image = maskSurface.current.getBoundingClientRect()
    const pageScale = screen.width / viewportSize.width
    const x = (image.left + point.x * image.width - screen.left) / pageScale
    const y = (image.top + point.y * image.height - screen.top) / pageScale
    const guide = stabilizerGuide.current
    const [leader, brushCursor] = guide.children
    leader.setAttribute('x1', (raw.clientX - screen.left) / pageScale)
    leader.setAttribute('y1', (raw.clientY - screen.top) / pageScale)
    leader.setAttribute('x2', x)
    leader.setAttribute('y2', y)
    brushCursor.setAttribute('cx', x)
    brushCursor.setAttribute('cy', y)
    brushCursor.setAttribute('r', size * scale * maskView.current.zoom / 2)
    guide.style.visibility = 'visible'
  }

  function previewMaskAdjustment(kind, active) {
    if (!active) {
      setMaskAdjustment(current => current?.kind === kind ? null : current)
      return
    }
    if (!scale || saving || gesture.current || maskAdjustment?.kind === kind) return
    const selection = kind === 'feather' ? snapshotFeatherPreview(edgeAware) : null
    setMaskAdjustment({ kind, selection })
  }

  function snapshotFeatherPreview(useGuide) {
    return snapshotVisibleMask(overlay.current, maskSurface.current.getBoundingClientRect(),
      viewport.current.getBoundingClientRect(), useGuide ? media.image : null)
  }

  function toggleEdgeAware(checked) {
    setEdgeAware(checked)
    if (feather && media && !gesture.current) {
      const selection = snapshotFeatherPreview(checked)
      if (selection) setMaskAdjustment({ kind: 'feather', selection })
    }
  }

  function maskSampleStyle() {
    const { x, y, zoom } = maskView.current
    const size = brush * scale * zoom
    return {
      width: size, height: size,
      left: visibleImageCenter(viewportSize.width, surfaceWidth * zoom, x),
      top: visibleImageCenter(viewportSize.height, surfaceHeight * zoom, y),
      background: maskAdjustment.kind === 'feather' ? featherSampleFill(brush / 2, feather) : undefined,
    }
  }

  function startCropGesture(event) {
    if (saving || gesture.current || event.button !== 0) return
    const target = event.currentTarget
    const bounds = target.getBoundingClientRect()
    const handle = cropHandle(event, bounds, crop)
    if (!handle) return
    target.style.cursor = cursors[handle]
    gesture.current = { id: event.pointerId, bounds, handle, x: event.clientX, y: event.clientY, crop }
    event.preventDefault()
    target.setPointerCapture(event.pointerId)
  }

  function moveCropGesture(event) {
    const active = gesture.current
    if (!active) {
      const target = event.currentTarget
      target.style.cursor = cursors[cropHandle(event, target.getBoundingClientRect(), crop)] ?? ''
      return
    }
    if (active.id !== event.pointerId) return
    const { bounds } = active
    if (active.handle === 'draw') {
      if (Math.hypot(event.clientX - active.x, event.clientY - active.y) < 3) return
      const x1 = clamp((active.x - bounds.left) / bounds.width, 0, 1)
      const y1 = clamp((active.y - bounds.top) / bounds.height, 0, 1)
      const x2 = clamp((event.clientX - bounds.left) / bounds.width, 0, 1)
      const y2 = clamp((event.clientY - bounds.top) / bounds.height, 0, 1)
      setCrop({left: Math.min(x1, x2), top: Math.min(y1, y2),
        right: Math.min(1, Math.max(x1, x2) + (x1 === x2 ? 1 / bounds.width : 0)),
        bottom: Math.min(1, Math.max(y1, y2) + (y1 === y2 ? 1 / bounds.height : 0))})
      return
    }
    setCrop(resizeCrop(active.crop, (event.clientX - active.x) / bounds.width, (event.clientY - active.y) / bounds.height, active.handle, bounds))
  }

  function finishCropGesture(event) {
    if (gesture.current?.id !== event.pointerId) return
    if (event.type === 'pointerup') moveCropGesture(event)
    else setCrop(gesture.current.crop)
    gesture.current = null
  }

  function chooseMaskTool(tool) {
    if (gesture.current) return
    if (tool !== 'magnetic') cancelMagnetic()
    setMaskTool(tool)
  }

  function renderMagnetic(session) {
    setMagneticDraft(session.anchors.length ? {
      count: session.anchors.length,
      edges: [session.anchors[0], ...session.segments.flat()].map(point => `${point.x},${point.y}`).join(' '),
      anchorMarks: session.anchors.map(point => `M${point.x},${point.y}h.01`).join(' '),
      preview: session.preview.map(point => `${point.x},${point.y}`).join(' '),
      busy: session.busy,
    } : null)
  }

  function cancelMagnetic() {
    magneticSession.current?.trace.close()
    magneticSession.current = null
    setMagneticDraft(null)
  }

  function clearMagneticPreview(releaseWorker = false) {
    const session = magneticSession.current
    if (!session || session.busy) return
    session.target = null
    session.viewRevision++
    if (releaseWorker) session.trace.close()
    if (session.preview.length) {
      session.preview = []
      renderMagnetic(session)
    }
  }

  function removeMagneticAnchor() {
    const session = magneticSession.current
    if (!session || session.busy) return
    if (session.anchors.length === 1) {
      cancelMagnetic()
      return
    }
    clearMagneticPreview(true)
    session.anchors.pop()
    session.segments.pop()
    renderMagnetic(session)
  }

  function findMagnetic(session, point) {
    const image = maskSurface.current.getBoundingClientRect()
    const view = viewport.current.getBoundingClientRect()
    const { naturalWidth: width, naturalHeight: height } = media.image
    const visible = {
      x: Math.max(0, (view.left - image.left) * width / image.width),
      y: Math.max(0, (view.top - image.top) * height / image.height),
      right: Math.min(width, (view.right - image.left) * width / image.width),
      bottom: Math.min(height, (view.bottom - image.top) * height / image.height),
    }
    return session.trace.find(session.anchors.at(-1), point, visible, 24 * width / image.width)
  }

  function reportMagneticError(session, failure) {
    if (magneticSession.current === session && failure?.name !== 'AbortError') {
      setError(failure?.message || '无法计算磁性套索路径。')
    }
  }

  function requestMagneticPreview(point) {
    const session = magneticSession.current
    if (!session || session.busy) return
    const { naturalWidth: width, naturalHeight: height } = media.image
    session.target = { x: point.x * width, y: point.y * height }
    if (session.hover) return
    session.hover = (async () => {
      while (session.target && magneticSession.current === session && !session.busy) {
        const target = session.target
        const revision = session.viewRevision
        session.target = null
        try {
          const path = await findMagnetic(session, target)
          if (magneticSession.current === session && revision === session.viewRevision && !session.busy) {
            session.preview = path
            renderMagnetic(session)
          }
        } catch (failure) {
          reportMagneticError(session, failure)
        }
      }
    })().finally(() => { session.hover = null })
  }

  async function commitMagneticPoint(point) {
    const session = magneticSession.current
    if (session?.busy) return
    const { naturalWidth: width, naturalHeight: height } = media.image
    const anchor = { x: point.x * width, y: point.y * height }
    if (!session) {
      const next = {
        anchors: [anchor], segments: [], preview: [], busy: false,
        trace: new MagneticMaskTrace(media.image), hover: null, target: null, viewRevision: 0,
      }
      magneticSession.current = next
      setError('')
      renderMagnetic(next)
      return
    }
    const image = maskSurface.current.getBoundingClientRect()
    const near = other => Math.hypot(
      (anchor.x - other.x) * image.width / width, (anchor.y - other.y) * image.height / height,
    ) < 8
    if (session.anchors.length >= 3 && near(session.anchors[0])) {
      await traceMagneticEdge(session, session.anchors[0], true)
    } else if (!near(session.anchors.at(-1))) {
      await traceMagneticEdge(session, anchor, false)
    }
  }

  async function traceMagneticEdge(session, anchor, closing) {
    session.busy = true
    session.target = null
    renderMagnetic(session)
    try {
      await session.hover
      if (magneticSession.current !== session) return
      const path = await findMagnetic(session, anchor)
      if (magneticSession.current !== session || !path.length) return
      if (closing) {
        const { naturalWidth: width, naturalHeight: height } = media.image
        const points = [...session.segments.flat(), ...path].map(point => ({ x: point.x / width, y: point.y / height }))
        if (hasLassoArea(points, maskSurface.current.getBoundingClientRect())) {
          cancelMagnetic()
          commitMaskAction({ kind: 'lasso', operation: lassoOperation, points })
        } else {
          setError('请添加能围成选区的锚点。')
        }
      } else {
        session.segments.push(path)
        session.anchors.push(anchor)
        session.preview = []
        setError('')
      }
    } catch (failure) {
      reportMagneticError(session, failure)
    } finally {
      if (magneticSession.current === session) {
        session.busy = false
        renderMagnetic(session)
      }
    }
  }

  function finishMagnetic() {
    const session = magneticSession.current
    if (gesture.current || !session || session.busy || session.anchors.length < 3) return
    void traceMagneticEdge(session, session.anchors[0], true)
  }

  function startMaskGesture(event) {
    if (saving || !scale || magneticSession.current?.busy || event.button !== 0) return
    if (maskAdjustment) {
      if (!event.isPrimary) return
      setMaskAdjustment(null)
    }
    const active = gesture.current
    const isTouch = event.pointerType === 'touch'
    const position = { x: event.clientX, y: event.clientY }
    if (movingMask || (isTouch && (active?.pointers || active?.touchPosition))) {
      if (active?.pointers?.size >= 2) return
      const pointers = active?.pointers ?? new Map()
      if (active?.touchPosition) {
        pointers.set(active.id, active.touchPosition)
        if (active.action?.kind === 'lasso') lassoPath.current.points.clear()
        if (active.action?.kind === 'stroke') {
          redrawMask()
        }
        hideMagnifier()
        clearMagneticPreview(true)
      }
      pointers.set(event.pointerId, position)
      gesture.current = { pointers, position: maskGesturePosition(pointers) }
    } else {
      if (active) return
      const point = maskPoint(event, maskSurface.current.getBoundingClientRect())
      if (!insideMask(point)) {
        if (!isTouch || maskTool === 'lasso') return
        gesture.current = { id: event.pointerId, touchPosition: position }
      } else if (maskTool === 'magnetic') {
        gesture.current = { id: event.pointerId, magnetic: true, touchPosition: isTouch ? position : null }
      } else if (maskTool === 'lasso') {
        const action = { kind: 'lasso', operation: lassoOperation, points: [point] }
        gesture.current = { id: event.pointerId, action }
        addLassoPoint(point)
      } else {
        const action = { kind: 'stroke', erase: maskTool === 'erase', size: brush, points: [point] }
        const lazy = stabilizer ? new LazyBrush({ radius: stabilizer, initialPoint: position }) : null
        gesture.current = { id: event.pointerId, action, lazy, touchPosition: isTouch ? position : null }
        paintSegment(overlay.current.getContext('2d'), action, point)
        if (lazy) showStrokeGuide(event, point, action.size)
        showMagnifier(event, point, action.size, Boolean(lazy))
      }
    }
    event.preventDefault()
    if (maskTool === 'magnetic') event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function moveMaskGesture(event) {
    if (!maskSurface.current) return
    const active = gesture.current
    if (!active || active.magnetic) {
      if (maskTool === 'magnetic' && !saving && event.type === 'pointermove' && (!active || active.id === event.pointerId)) {
        const point = maskPoint(event, maskSurface.current.getBoundingClientRect())
        if (insideMask(point)) requestMagneticPreview(point)
        else clearMagneticPreview()
      }
      if (!active) return
    }
    if (active.pointers) {
      if (!active.pointers.has(event.pointerId)) return
      active.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      const position = maskGesturePosition(active.pointers)
      const bounds = viewport.current.getBoundingClientRect()
      const nextView = moveMaskView(maskView.current, active.position, position, bounds, bounds.width / viewportSize.width)
      active.position = position
      maskView.current = constrainMaskView(nextView, viewportSize.width, viewportSize.height, surfaceWidth, surfaceHeight)
      renderMaskView(maskSurface.current, maskView.current)
      return
    }
    if (active.id !== event.pointerId) return
    const { action } = active
    if (active.touchPosition) active.touchPosition = { x: event.clientX, y: event.clientY }
    if (!action) return
    const bounds = maskSurface.current.getBoundingClientRect()
    const context = overlay.current.getContext('2d')
    const samples = event.nativeEvent.getCoalescedEvents?.()
    for (const sample of samples?.length ? samples : [event]) {
      let point = maskPoint(sample, bounds)
      const previous = action.points.at(-1)
      if (action.kind === 'lasso') {
        point.x = clamp(point.x, 0, 1)
        point.y = clamp(point.y, 0, 1)
      } else if (active.lazy) {
        active.lazy.update({ x: sample.clientX, y: sample.clientY })
        const { x, y } = active.lazy.getBrushCoordinates()
        point = maskPoint({ clientX: x, clientY: y }, bounds)
        if (Math.hypot((point.x - previous.x) * bounds.width, (point.y - previous.y) * bounds.height) < 0.15) continue
      }
      if (point.x === previous.x && point.y === previous.y) continue
      if (action.kind === 'lasso') addLassoPoint(point)
      else paintSegment(context, action, previous, point)
      action.points.push(point)
    }
    if (event.type === 'pointermove' && action.kind === 'stroke') {
      const point = action.points.at(-1)
      if (active.lazy) showStrokeGuide(event, point, action.size)
      showMagnifier(event, point, action.size, Boolean(active.lazy))
    }
  }

  function finishMaskGesture(event) {
    const active = gesture.current
    if (!active) return
    if (active.pointers) {
      if (!active.pointers.has(event.pointerId)) return
      if (event.type === 'pointerup') moveMaskGesture(event)
      active.pointers.delete(event.pointerId)
      if (active.pointers.size) active.position = maskGesturePosition(active.pointers)
      else gesture.current = null
      return
    }
    if (active.id !== event.pointerId) return
    if (event.type === 'pointerup') moveMaskGesture(event)
    gesture.current = null
    if (active.magnetic) {
      const point = maskPoint(event, maskSurface.current.getBoundingClientRect())
      if (event.type === 'pointerup' && insideMask(point)) void commitMagneticPoint(point)
      else clearMagneticPreview()
      return
    }
    if (!active.action) return
    if (active.action.kind === 'lasso') {
      lassoPath.current.points.clear()
      if (event.type === 'pointerup' && hasLassoArea(active.action.points, maskSurface.current.getBoundingClientRect())) {
        commitMaskAction(active.action)
      }
    } else {
      if (event.type === 'pointerup') {
        if (active.lazy && finishStroke) {
          const point = maskPoint(event, maskSurface.current.getBoundingClientRect())
          const last = active.action.points.at(-1)
          if (point.x !== last.x || point.y !== last.y) {
            paintSegment(overlay.current.getContext('2d'), active.action, last, point)
            active.action.points.push(point)
          }
        }
        recordMaskAction(active.action)
      } else {
        redrawMask()
      }
      hideMagnifier()
    }
  }

  function addLassoPoint(point) {
    const polygon = lassoPath.current
    const vertex = polygon.ownerSVGElement.createSVGPoint()
    vertex.x = point.x * media.image.naturalWidth
    vertex.y = point.y * media.image.naturalHeight
    polygon.points.appendItem(vertex)
  }

  function updateHistoryCounts() {
    setHistoryCounts({ undo: maskHistory.current.length, redo: undoneActions.current.length })
  }

  function recordMaskAction(action) {
    maskHistory.current.push(action)
    undoneActions.current = []
    updateHistoryCounts()
  }

  function commitMaskAction(action) {
    if (gesture.current || !overlay.current) return
    setMaskAdjustment(null)
    applyMaskAction(overlay.current.getContext('2d'), action)
    recordMaskAction(action)
  }

  function redrawMask() {
    const canvas = overlay.current
    const context = canvas.getContext('2d')
    context.clearRect(0, 0, canvas.width, canvas.height)
    if (baseOverlay.current) context.drawImage(baseOverlay.current, 0, 0)
    for (const action of maskHistory.current) applyMaskAction(context, action)
  }

  function undo() {
    if (gesture.current) return
    if (magneticSession.current) {
      removeMagneticAnchor()
      return
    }
    if (!maskHistory.current.length) return
    setMaskAdjustment(null)
    undoneActions.current.push(maskHistory.current.pop())
    redrawMask()
    updateHistoryCounts()
  }

  function redo() {
    if (gesture.current || magneticSession.current || !undoneActions.current.length) return
    setMaskAdjustment(null)
    const action = undoneActions.current.pop()
    applyMaskAction(overlay.current.getContext('2d'), action)
    maskHistory.current.push(action)
    updateHistoryCounts()
  }

  function fitMaskView() {
    if (gesture.current || !maskSurface.current) return
    setMaskAdjustment(null)
    maskView.current = initialMaskView
    renderMaskView(maskSurface.current, initialMaskView)
    clearMagneticPreview(true)
  }

  async function save() {
    if (saving || gesture.current || magneticSession.current || !media) return
    setSaving(true)
    setError('')
    try {
      if (cropping) {
        const imageCanvas = cropImage(media.image, media.image, dimensions, pixelCrop, angle)
        const maskCanvas = media.mask ? cropImage(media.mask, media.image, dimensions, pixelCrop, angle, 'black') : null
        const [image, mask] = await Promise.all([toPng(imageCanvas), maskCanvas ? toMaskPng(maskCanvas, 0) : null])
        await onSave({ image, mask })
      } else {
        const mask = await toMaskPng(await featherMask(overlay.current, feather,
          edgeAware ? media.image : null, edgeStrength / 100), 3)
        await onSave({ image: null, mask })
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className={`lai-media-dialog lai-editor${cropping ? '' : ' lai-mask-editor'}`}
      aria-label={cropping ? '裁剪图片' : '编辑蒙版'}
      onCancel={event => {
        event.preventDefault()
        if (saving) return
        if (magneticSession.current) cancelMagnetic()
        else onClose()
      }}
      onClick={event => { if (!saving && event.target === event.currentTarget) onClose() }}
      onKeyDown={event => {
        if (cropping || saving) return
        const key = event.key.toLowerCase()
        if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
          event.preventDefault()
          if (key === 'y' || event.shiftKey) redo()
          else undo()
        } else if (magneticSession.current && key === 'backspace') {
          event.preventDefault()
          undo()
        } else if (magneticSession.current && key === 'enter' && !event.target.closest('button, input, select')) {
          event.preventDefault()
          finishMagnetic()
        }
      }}
    >
      <div className="lai-media-shell">
        <header className="lai-media-header">
          {mobileBack && <button type="button" className="page-back" aria-label="返回" disabled={saving}
            onClick={onClose}><ChevronLeft size={24}/></button>}
          <div className="lai-media-heading">
            <h2>{cropping ? '裁剪图片' : '编辑蒙版'}</h2>
            {!mobileBack && <span title={asset.name}>{asset.name}</span>}
          </div>
            {mobileBack && cropping && pixelCrop && <output className="lai-media-dimensions">{formatSize(pixelCrop.width, pixelCrop.height)}</output>}
            {!mobileBack && <button type="button" className="lai-media-button lai-media-icon" aria-label="关闭" disabled={saving} onClick={onClose}>
            {cropping ? '×' : <X size={16} aria-hidden="true" />}
          </button>}
        </header>
        {cropping && (
          <div className="lai-editor-tools" aria-label="裁剪工具">
            <button type="button" className="lai-media-button lai-media-icon" title="向左旋转 90°" aria-label="向左旋转 90°" disabled={!media || saving} onClick={() => rotate(-1)}>↶</button>
            <button type="button" className="lai-media-button lai-media-icon" title="向右旋转 90°" aria-label="向右旋转 90°" disabled={!media || saving} onClick={() => rotate(1)}>↷</button>
            <label className="lai-media-range">角度 <input type="range" min="-45" max="45" step="0.5" value={fineAngle} disabled={!media || saving} onChange={event => setFineAngle(Number(event.target.value))} /><output>{fineAngle}°</output></label>
            <button type="button" className="lai-media-button" disabled={!media || saving} onClick={() => { setCrop(fullCrop); setRotation(0); setFineAngle(0) }}>重置</button>
            {!mobileBack && pixelCrop && <output className="lai-media-dimensions">{formatSize(pixelCrop.width, pixelCrop.height)}</output>}
          </div>
        )}
        <div className="lai-editor-bed" aria-busy={!media && !error}>
          <div
            className={`lai-editor-viewport${cropping ? '' : ' lai-mask-viewport'}${movingMask ? ' is-moving' : ''}`}
            ref={viewport}
            onPointerDown={cropping || !media ? undefined : startMaskGesture}
            onPointerMove={cropping ? undefined : moveMaskGesture}
            onPointerUp={cropping ? undefined : finishMaskGesture}
            onPointerCancel={cropping ? undefined : finishMaskGesture}
            onLostPointerCapture={cropping ? undefined : finishMaskGesture}
            onPointerLeave={cropping ? undefined : () => { if (!gesture.current) clearMagneticPreview() }}
            onContextMenu={event => event.preventDefault()}
            tabIndex={maskTool === 'magnetic' && !cropping ? 0 : undefined}
          >
            {media ? (
              <div
                className="lai-editor-surface"
                ref={cropping ? undefined : maskSurface}
                style={{ width: surfaceWidth, height: surfaceHeight }}
                onPointerDown={cropping ? startCropGesture : undefined}
                onPointerMove={cropping ? moveCropGesture : undefined}
                onPointerUp={cropping ? finishCropGesture : undefined}
                onPointerCancel={cropping ? finishCropGesture : undefined}
                onLostPointerCapture={cropping ? finishCropGesture : undefined}
              >
                <img src={url} alt={asset.name} draggable={false} style={{
                  width: media.image.naturalWidth * scale,
                  height: media.image.naturalHeight * scale,
                  transform: `translate(-50%, -50%) rotate(${angle}deg)`,
                }} />
                {cropping ? (
                  <div className="lai-crop-box" aria-hidden="true" style={{
                    left: `${crop.left * 100}%`, top: `${crop.top * 100}%`,
                    width: `${(crop.right - crop.left) * 100}%`, height: `${(crop.bottom - crop.top) * 100}%`,
                  }}>
                    <div className="lai-crop-grid" />
                    {['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e'].map(handle => <i key={handle} data-handle={handle} />)}
                  </div>
                ) : (
                  <>
                    <canvas ref={overlay} width={media.image.naturalWidth} height={media.image.naturalHeight} style={{ opacity: maskOpacity }} />
                    <MaskFeatherPreview selection={saving ? null : maskAdjustment?.selection} radius={feather}
                      strength={edgeAware ? edgeStrength / 100 : 0} original={overlay} />
                    <svg className="lai-mask-lasso" viewBox={`0 0 ${media.image.naturalWidth} ${media.image.naturalHeight}`}
                      preserveAspectRatio="none" aria-hidden="true">
                      <polygon ref={lassoPath} vectorEffect="non-scaling-stroke" />
                      {magneticDraft && (
                        <g className="lai-magnetic-preview">
                          <polyline points={magneticDraft.edges} vectorEffect="non-scaling-stroke" />
                          <polyline points={magneticDraft.preview} vectorEffect="non-scaling-stroke" />
                          <path d={magneticDraft.anchorMarks} vectorEffect="non-scaling-stroke" />
                        </g>
                      )}
                    </svg>
                  </>
                )}
              </div>
            ) : !error && <span className="lai-media-message">正在载入图片…</span>}
            {!cropping && (
              <>
                {!saving && maskAdjustment && !maskAdjustment.selection && (
                  <div className="lai-mask-brush-sample" style={maskSampleStyle()} aria-hidden="true" />
                )}
                <svg ref={brushGuide} className="lai-mask-guide" aria-hidden="true"><line/><circle/></svg>
                <svg ref={stabilizerGuide} className="lai-mask-guide lai-mask-stabilizer-guide" aria-hidden="true"><line/><circle/></svg>
                <canvas ref={magnifier} className={`lai-mask-magnifier${fixedLoupe ? ' is-fixed' : ''}`} aria-hidden="true" />
              </>
            )}
          </div>
        </div>
        {!cropping && (
          <div className="lai-editor-tools lai-mask-controls" aria-label="蒙版工具">
            <div className="lai-mask-tool-row">
              <div className="lai-mask-tools" role="group" aria-label="绘制和移动">
                {maskTools.map(([tool, label, Icon]) => (
                  <button key={tool} type="button" className="lai-media-button" aria-pressed={maskTool === tool}
                    title={tool === 'move' ? '单指拖动，双指缩放。' : undefined}
                    disabled={saving} onClick={() => chooseMaskTool(tool)}>
                    <Icon size={20} aria-hidden="true" />{label}
                  </button>
                ))}
              </div>
              <button type="button" className="lai-media-button lai-mask-undo" disabled={(!historyCounts.undo && !magneticDraft) || saving || magneticDraft?.busy} onClick={undo}
                title="撤销" aria-label="撤销"><Undo2 size={20} aria-hidden="true" /></button>
              <button type="button" className="lai-media-button lai-mask-more" aria-label="更多蒙版工具" title="更多蒙版工具"
                aria-expanded={maskMore} data-active={maskTool === 'lasso' || maskTool === 'magnetic'} disabled={saving}
                onClick={() => { if (!gesture.current) setMaskMore(value => !value) }}><Ellipsis size={19} aria-hidden="true" /></button>
            </div>
            {maskMore && (
              <div className="lai-mask-extra" role="group" aria-label="更多蒙版工具">
                <button type="button" className="lai-media-button" aria-pressed={maskTool === 'lasso'} disabled={saving}
                  onClick={() => chooseMaskTool('lasso')}>套索</button>
                <button type="button" className="lai-media-button" aria-pressed={maskTool === 'magnetic'} disabled={saving}
                  onClick={() => chooseMaskTool('magnetic')}>磁性套索</button>
                <select aria-label="套索操作" value={lassoOperation} disabled={saving || magneticDraft?.busy}
                  onChange={event => setLassoOperation(event.target.value)}>
                  <option value="add">添加选区</option>
                  <option value="subtract">减去选区</option>
                  <option value="replace">替换选区</option>
                </select>
                <button type="button" className="lai-media-button" disabled={!historyCounts.redo || saving || Boolean(magneticDraft)} onClick={redo}>重做</button>
                <button type="button" className="lai-media-button" disabled={!media || saving || Boolean(magneticDraft)} onClick={() => commitMaskAction({ kind: 'clear' })}>清空</button>
                <button type="button" className="lai-media-button" disabled={!media || saving || Boolean(magneticDraft)} onClick={() => commitMaskAction({ kind: 'invert' })}>反选</button>
                <button type="button" className="lai-media-button" disabled={!media || saving} onClick={fitMaskView}>适合窗口</button>
              </div>
            )}
            {maskTool === 'magnetic' && (
              <div className="lai-mask-magnetic-controls" role="group" aria-label="磁性套索操作">
                {magneticDraft ? (
                  <>
                    <button type="button" className="lai-media-button" onClick={finishMagnetic}
                      disabled={magneticDraft.count < 3 || magneticDraft.busy}>闭合选区</button>
                    <button type="button" className="lai-media-button" onClick={cancelMagnetic}>取消选区</button>
                  </>
                ) : <span>沿图像边缘逐点添加锚点。</span>}
              </div>
            )}
            <div className="lai-mask-settings">
              <MaskRange label="大小" min={1} max={240} value={brush} disabled={saving} onChange={setBrush}
                onPreview={active => previewMaskAdjustment('brush', active)} />
              <MaskRange label="羽化" min={0} max={maxMaskFeather} value={feather} disabled={saving} onChange={setFeather}
                onPreview={active => previewMaskAdjustment('feather', active)} />
              {maskMore && (
                <>
                  <MaskRange label="防抖" min={0} max={60} value={stabilizer} disabled={saving} onChange={setStabilizer} />
                  <div className="lai-mask-toggles">
                    <label><input type="checkbox" checked={finishStroke} disabled={saving || !stabilizer}
                      onChange={event => setFinishStroke(event.target.checked)} />抬笔补齐</label>
                    <label><input type="checkbox" checked={edgeAware} disabled={saving}
                      onChange={event => toggleEdgeAware(event.target.checked)} />边缘引导羽化</label>
                  </div>
                  {edgeAware && <MaskRange label="引导强度" min={0} max={100} value={edgeStrength} unit="%" disabled={saving || !feather}
                    onChange={setEdgeStrength} onPreview={active => previewMaskAdjustment('feather', active)} />}
                </>
              )}
            </div>
          </div>
        )}
        <footer className="lai-media-footer">
          {(error || cropping) && (
            <div className={error ? 'lai-media-error' : 'lai-media-hint'} role={error ? 'alert' : undefined}>
              {error || '拖出裁剪框。框内移动，边缘和四角调整大小。'}
            </div>
          )}
          <button type="button" className="lai-media-button" disabled={saving} onClick={onClose}>取消</button>
          <button type="button" className="lai-media-button lai-media-primary" disabled={!media || saving || Boolean(magneticDraft)} onClick={save}>
            {saving ? '正在保存…' : mobileBack ? '另存为新图' : cropping ? '保存裁剪' : '保存蒙版'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}
