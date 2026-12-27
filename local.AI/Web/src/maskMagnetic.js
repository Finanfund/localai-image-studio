import { MaskWorker, clipBounds, unionBounds } from '@localai-mask/mask_editor_utils.js'

const pointBounds = ({ x, y }) => ({ x, y, right: x + 1, bottom: y + 1 })

// Use the ComfyUI worker and its viewport-sized grayscale sampling strategy.
export class MagneticMaskTrace {
  constructor(image) {
    this.image = image
    this.worker = null
    this.region = null
  }

  close() {
    this.worker?.close()
    this.worker = null
    this.region = null
  }

  async find(anchor, point, visible, padding) {
    let { worker, region } = this
    if (!region || point.x < region.x || point.y < region.y || point.x >= region.right || point.y >= region.bottom) {
      this.close()
      const { naturalWidth, naturalHeight } = this.image
      const bounds = unionBounds(visible, unionBounds(pointBounds(anchor), pointBounds(point)))
      region = clipBounds(bounds, naturalWidth, naturalHeight, padding)
      const scale = Math.min(1, 960 / Math.max(region.width, region.height))
      const w = Math.max(2, Math.round(region.width * scale))
      const h = Math.max(2, Math.round(region.height * scale))
      const sample = document.createElement('canvas')
      sample.width = w
      sample.height = h
      const context = sample.getContext('2d', { willReadFrequently: true })
      context.drawImage(this.image, region.x, region.y, region.width, region.height, 0, 0, w, h)
      const { data } = context.getImageData(0, 0, w, h)
      sample.width = 0
      const gray = new Float32Array(w * h)
      for (let i = 0; i < gray.length; i++) {
        gray[i] = (data[i * 4] * 0.2126 + data[i * 4 + 1] * 0.7152 + data[i * 4 + 2] * 0.0722) / 255
      }
      const local = p => [
        Math.max(0, Math.min(w - 1, Math.round((p.x - region.x) * w / region.width))),
        Math.max(0, Math.min(h - 1, Math.round((p.y - region.y) * h / region.height))),
      ]
      Object.assign(region, { w, h, local, anchor })
      worker = new MaskWorker()
      this.worker = worker
      await worker.call({ operation: 'magnetic-init', gray, width: w, height: h, anchor: local(anchor) }, [gray.buffer])
      if (worker !== this.worker) return []
      this.region = region
    } else if (region.anchor !== anchor) {
      await worker.call({ operation: 'magnetic-start', anchor: region.local(anchor) })
      if (worker !== this.worker) return []
      region.anchor = anchor
    }

    const result = await worker.call({ operation: 'magnetic-trace', point: region.local(point) })
    if (worker !== this.worker) return []
    const points = result.points.map(([x, y]) => ({
      x: region.x + x * region.width / region.w,
      y: region.y + y * region.height / region.h,
    }))
    if (points.length < 2) return [anchor, point]
    points[0] = anchor
    points[points.length - 1] = point
    return points.filter((p, i) => !i || p.x !== points[i - 1].x || p.y !== points[i - 1].y)
  }
}
