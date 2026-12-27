import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import './media.css'

const fit = { scale: 1, x: 0, y: 0 }
const maxZoom = 8
const pinchThreshold = 0.002
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function videoItem(item) {
  return item.kind === 'video' || item.type === 'video' || (item.mime ?? item.mimeType ?? item.type)?.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(item.name || item.url)
}

function heicFallbackUrl(source) {
  let url
  try {
    url = new URL(source, window.location.href)
  } catch {
    return source
  }
  if (url.origin !== window.location.origin ||
      !/^\/api\/projects\/[^/]+\/(?:assets\/[^/]+\/image|versions\/[^/]+\/outputs\/\d+)$/.test(url.pathname)) return source
  url.searchParams.set('android-heic-fallback', '1')
  return url.pathname + url.search + url.hash
}

function previewFrame(item, index, quality) {
  if (!item) return null
  const isVideo = videoItem(item)
  const preferHeic = !isVideo && quality === 'heic'
  const sources = preferHeic ? [item.heicUrl, item.url, item.thumb] : [item.url]
  const urls = [...new Set(sources.filter(Boolean))].map(url => preferHeic && url === item.url ? heicFallbackUrl(url) : url)
  return { item, index, isVideo, urls, key: JSON.stringify([index, isVideo, urls]) }
}

export default function MediaPreview({ items, index, onIndex, onClose, animate = false, quality = 'original' }) {
  const dialog = useRef(null)
  const item = items[index]
  const request = useMemo(() => previewFrame(item, index, quality), [item, index, quality])
  const requestKey = request?.key
  const [view, setView] = useState({ requestKey, active: null, outgoing: null, direction: null, error: false })

  if (view.requestKey !== requestKey) {
    setView({ ...view, requestKey, outgoing: null, direction: null, error: false, active: request ? view.active : null })
  }

  const active = view.active
  const pending = request && requestKey !== active?.key && !view.error ? request : null

  const showFrame = useCallback((frame) => {
    setView(view => {
      // A late decode may belong to a frame the user has already skipped.
      if (frame.key !== view.requestKey || frame.key === view.active?.key) return view
      const previous = view.active
      const direction = animate && previous && !previous.isVideo && !frame.isVideo && previous.index !== frame.index
        ? (frame.index > previous.index ? 'next' : 'previous') : null
      return { ...view, active: frame, outgoing: direction ? previous : null, direction }
    })
  }, [animate])

  const showError = useCallback((frame) => {
    setView(view => frame.key === view.requestKey ? { ...view, error: true } : view)
  }, [])

  const finishTransition = useCallback((key) => {
    setView(view => view.outgoing && key === view.active.key ? { ...view, outgoing: null, direction: null } : view)
  }, [])

  useLayoutEffect(() => {
    const modal = dialog.current
    modal.showModal()
    return () => modal.close()
  }, [])

  const navigate = useCallback((offset) => {
    const next = index + offset
    if (next >= 0 && next < items.length && !dialog.current?.classList.contains('is-closing')) onIndex(next)
  }, [index, items.length, onIndex])

  function close() {
    const modal = dialog.current
    if (modal.classList.contains('is-closing')) return
    modal.classList.add('is-closing')
    const exit = modal.getAnimations()
    if (!exit.length) {
      onClose()
      return
    }
    void Promise.allSettled(exit.map(animation => animation.finished)).then(() => {
      if (dialog.current === modal) onClose()
    })
  }

  useEffect(() => {
    function continueNavigation(event) {
      if (event.defaultPrevented || document.activeElement !== document.body || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        navigate(event.key === 'ArrowLeft' ? -1 : 1)
      }
    }
    window.addEventListener('keydown', continueNavigation)
    return () => window.removeEventListener('keydown', continueNavigation)
  }, [navigate])

  return (
    <dialog
      ref={dialog}
      className="lai-media-dialog lai-preview"
      aria-label="媒体预览"
      onCancel={event => { event.preventDefault(); close() }}
      onClick={event => { if (event.target === event.currentTarget) close() }}
      onKeyDown={event => {
        if (event.target.tagName === 'VIDEO' || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          navigate(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <div className="lai-media-shell">
        <header className="lai-media-header">
          <div className="lai-media-heading">
            <h2>媒体预览</h2>
            {active && <span title={active.item.name}>{active.item.name}</span>}
          </div>
          {active && <span className="lai-preview-index" aria-live="polite">{active.index + 1} / {items.length}</span>}
          <span className="lai-preview-loading" role="status">
            {pending && <span className="lai-preview-spinner" title="正在加载媒体" aria-label="正在加载媒体" role="img" />}
          </span>
          <button type="button" className="lai-media-button lai-media-icon" aria-label="关闭" onClick={close}>×</button>
        </header>
        {request ? (
          <PreviewItem
            active={active}
            pending={pending}
            outgoing={view.outgoing}
            direction={view.direction}
            error={view.error}
            onReady={showFrame}
            onError={showError}
            onTransitionEnd={finishTransition}
            back={index > 0}
            forward={index < items.length - 1}
            navigate={navigate}
          />
        ) : <div className="lai-preview-bed lai-media-message">没有可预览的媒体。</div>}
      </div>
    </dialog>
  )
}

function PreviewItem({ active, pending, outgoing, direction, error, onReady, onError, onTransitionEnd, back, forward, navigate }) {
  const stage = useRef(null)
  const image = useRef(null)
  const transform = useRef(fit)
  const panAnchor = useRef({ x: 0, y: 0 })
  const gesture = useRef(null)
  const pointers = useRef(new Map())
  const [zoom, setZoom] = useState(1)
  const item = active?.item
  const isVideo = active?.isVideo
  const activeKey = active?.key

  const apply = useCallback((next, restoring = false) => {
    const stageNode = stage.current
    const imageNode = image.current
    if (!stageNode || !imageNode?.complete || !imageNode.naturalWidth) return
    const width = imageNode.offsetWidth
    const height = imageNode.offsetHeight
    if (!width || !height) return
    const horizontalLimit = Math.max(0, (width * next.scale - stageNode.clientWidth) / 2)
    const verticalLimit = Math.max(0, (height * next.scale - stageNode.clientHeight) / 2)
    const applied = {
      scale: next.scale,
      x: clamp(restoring ? panAnchor.current.x * width : next.x, -horizontalLimit, horizontalLimit),
      y: clamp(restoring ? panAnchor.current.y * height : next.y, -verticalLimit, verticalLimit),
    }
    // Keep the point of comparison when a differently sized image has less room to pan.
    if (!restoring) panAnchor.current = { x: applied.x / width, y: applied.y / height }
    if (applied.scale !== transform.current.scale) setZoom(applied.scale)
    transform.current = applied
    imageNode.style.transform = `translate(${applied.x}px, ${applied.y}px) scale(${applied.scale})`
  }, [])

  const restorePosition = useCallback(() => apply(transform.current, true), [apply])

  useLayoutEffect(() => {
    restorePosition()
    const captured = [...pointers.current.keys()]
    pointers.current.clear()
    gesture.current = null
    const target = stage.current
    for (const pointer of captured) {
      if (target.hasPointerCapture(pointer)) target.releasePointerCapture(pointer)
    }
  }, [activeKey, restorePosition])

  function zoomAt(previous, scale, from = { x: 0, y: 0 }, to = from) {
    onTransitionEnd(activeKey)
    const adjusted = clamp(scale, 1, maxZoom)
    const ratio = adjusted / previous.scale
    apply({ scale: adjusted, x: to.x - ratio * (from.x - previous.x), y: to.y - ratio * (from.y - previous.y) })
  }

  function localPoint(event) {
    const target = stage.current
    const bounds = target.getBoundingClientRect()
    return {
      x: (event.clientX - bounds.left - bounds.width / 2) * target.clientWidth / bounds.width,
      y: (event.clientY - bounds.top - bounds.height / 2) * target.clientHeight / bounds.height,
    }
  }

  useEffect(() => {
    if (isVideo) return
    const target = stage.current
    function wheel(event) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? target.clientHeight : 1)
      const previous = transform.current
      zoomAt(previous, previous.scale * Math.exp(-delta * pinchThreshold), localPoint(event))
    }
    target.addEventListener('wheel', wheel, { passive: false })
    const observer = new ResizeObserver(restorePosition)
    observer.observe(target)
    return () => {
      target.removeEventListener('wheel', wheel)
      observer.disconnect()
    }
  }, [isVideo, activeKey, restorePosition])

  function startGesture(event) {
    if (event.button !== 0 || pointers.current.size >= 2 || event.target.closest('button, video')) return
    event.preventDefault()
    onTransitionEnd(activeKey)
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    if (pointers.current.size === 2) {
      const [a, b] = pointers.current.values()
      gesture.current = { kind: 'pinch', center: midpoint(a, b), distance: Math.max(1, distance(a, b)), startingTransform: transform.current }
    } else {
      gesture.current = {
        kind: !isVideo && transform.current.scale > 1 ? 'pan' : 'swipe',
        point,
        startingTransform: transform.current,
      }
    }
  }

  function moveGesture(event) {
    const active = gesture.current
    if (!active || !pointers.current.has(event.pointerId)) return
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    if (active.kind === 'pinch') {
      const [a, b] = pointers.current.values()
      zoomAt(active.startingTransform, active.startingTransform.scale * distance(a, b) / active.distance, active.center, midpoint(a, b))
    } else if (active.kind === 'pan') {
      apply({
        ...active.startingTransform,
        x: active.startingTransform.x + point.x - active.point.x,
        y: active.startingTransform.y + point.y - active.point.y,
      })
    }
  }

  function finishGesture(event) {
    const active = gesture.current
    if (!active || !pointers.current.has(event.pointerId)) return
    if (event.type === 'pointerup' && active.kind === 'swipe') {
      const end = localPoint(event)
      const dx = end.x - active.point.x
      const dy = end.y - active.point.y
      if (Math.abs(dx) > 50 && Math.abs(dx) > 1.4 * Math.abs(dy)) navigate(dx < 0 ? 1 : -1)
    }
    pointers.current.delete(event.pointerId)
    if (pointers.current.size) {
      const [point] = pointers.current.values()
      gesture.current = { kind: 'pan', point, startingTransform: transform.current }
    } else {
      gesture.current = null
    }
  }

  return (
    <>
      <div
        ref={stage}
        className={`lai-preview-bed ${isVideo ? 'is-video' : 'is-image'} ${!isVideo && zoom > 1 ? 'is-zoomed' : ''}`}
        onPointerDown={startGesture}
        onPointerMove={moveGesture}
        onPointerUp={finishGesture}
        onPointerCancel={finishGesture}
        onLostPointerCapture={finishGesture}
      >
        {[outgoing, active, pending].filter(Boolean).map(frame => (
          <PreviewFrame
            key={frame.key}
            frame={frame}
            state={frame === active ? 'active' : frame === pending ? 'pending' : 'outgoing'}
            direction={frame === active ? direction : null}
            imageRef={image}
            onReady={onReady}
            onError={onError}
            onTransitionEnd={onTransitionEnd}
          />
        ))}
        {error && <span className={`lai-media-error lai-preview-status ${active ? 'is-over-media' : ''}`} role="alert">无法载入媒体。</span>}
        {back && <button type="button" className="lai-media-button lai-media-icon lai-preview-arrow is-back" aria-label="上一项" title="上一项" onClick={() => navigate(-1)}>‹</button>}
        {forward && <button type="button" className="lai-media-button lai-media-icon lai-preview-arrow is-forward" aria-label="下一项" title="下一项" onClick={() => navigate(1)}>›</button>}
      </div>
      <footer className="lai-media-footer lai-preview-footer">
        {!isVideo && (
          <div className="lai-preview-zoom" aria-label="预览缩放">
            <button type="button" className="lai-media-button lai-media-icon" aria-label="缩小" disabled={!active || zoom <= 1} onClick={() => zoomAt(transform.current, transform.current.scale / 1.4)}>−</button>
            <button type="button" className="lai-media-button lai-preview-level" title="适合窗口" aria-label="恢复适合窗口" disabled={!active || zoom === 1} onClick={() => apply(fit)}>{Math.round(zoom * 100)}%</button>
            <button type="button" className="lai-media-button lai-media-icon" aria-label="放大" disabled={!active || zoom >= maxZoom} onClick={() => zoomAt(transform.current, transform.current.scale * 1.4)}>+</button>
          </div>
        )}
        {item && <a className="lai-media-button lai-media-download" href={item.downloadUrl || item.url} download={item.name}>下载</a>}
      </footer>
    </>
  )
}

function PreviewFrame({ frame, state, direction, imageRef, onReady, onError, onTransitionEnd }) {
  const layer = useRef(null)
  const media = useRef(null)
  const [source, setSource] = useState(0)
  const src = frame.urls[source]

  useLayoutEffect(() => {
    if (state !== 'pending') return
    const node = media.current
    let waiting = true
    function ready() {
      if (!waiting) return
      waiting = false
      onReady(frame)
    }
    function failed() {
      if (!waiting) return
      waiting = false
      if (source + 1 < frame.urls.length) setSource(source + 1)
      else onError(frame)
    }

    if (!src) failed()
    else if (frame.isVideo) {
      node.addEventListener('loadeddata', ready)
      node.addEventListener('error', failed)
      if (node.error) failed()
      else if (node.readyState >= node.HAVE_CURRENT_DATA) ready()
    } else {
      // Decode the exact element that will become visible so promotion never starts another fetch.
      void node.decode().then(ready, failed)
    }

    return () => {
      waiting = false
      if (frame.isVideo) {
        node.removeEventListener('loadeddata', ready)
        node.removeEventListener('error', failed)
      }
    }
  }, [frame, state, source, src, onReady, onError])

  useLayoutEffect(() => {
    if (!direction) return
    const animations = layer.current.getAnimations()
    if (!animations.length) {
      onTransitionEnd(frame.key)
      return
    }
    let current = true
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (current) onTransitionEnd(frame.key)
    })
    return () => { current = false }
  }, [direction, frame.key, onTransitionEnd])

  return (
    <div ref={layer} className="lai-preview-frame" data-state={state} data-image-motion={direction}
      aria-hidden={state !== 'active'}>
      {frame.isVideo ? (
        <video ref={media} src={src} controls={state === 'active'} playsInline preload={state === 'pending' ? 'auto' : 'metadata'}
          onError={state === 'active' ? () => onError(frame) : undefined} />
      ) : (
        <img ref={state === 'active' ? imageRef : media} src={src} alt={frame.item.name} draggable={false} />
      )}
    </div>
  )
}
