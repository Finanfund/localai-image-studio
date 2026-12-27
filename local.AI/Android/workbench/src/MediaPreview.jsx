import {previewImage, previewThumb, projectPreview} from "./projectPreview.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import './media.css'
import {WebGenerationTools, WebInputTools} from './PreviewInput'
import PreviewFilmstrip from './PreviewFilmstrip'
import {ChevronLeft, ChevronRight, Download, GitBranch, GitFork, SlidersHorizontal, Trash2, X} from 'lucide-react'
import {desktopPreview, useDesktopPreview} from './useDesktopPreview'
import Marquee from "./Marquee"
import {iconHints} from "./iconHints"
import {previewMetadata} from './previewMetadata'
import {previewSource} from './previewSource'
import {revealPreview} from './previewFollow'
import {movePreview, pullPreview, resetPull, cancelPreviewMotion, changePreviewFrame} from './previewMotion'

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
  if (item.kind === 'phone') return false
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
  const preferHeic = !desktopPreview && !isVideo && quality === 'heic'
  const alias = !isVideo && projectPreview(item)
  const detail = alias ? alias.replace(/\/preview$/, '/image') : item.kind === 'cloud' ? item.url : null
  const sources = item.kind === 'phone' ? [previewImage(item)] :
    alias ? [alias, detail, item.url] : item.kind === 'cloud' ? [item.previewUrl, item.url, item.thumb] :
    preferHeic ? [item.heicUrl, item.url, item.thumb] : [item.url]
  const urls = [...new Set(sources.filter(Boolean))].map(url => preferHeic && url === item.url ? heicFallbackUrl(url) : url)
  return { item, index, isVideo, urls, detail, key: JSON.stringify([index, isVideo, urls]) }
}

export default function MediaPreview({ items, index, onIndex, onClose, onDelete, references, picker, traceable, snapshot, branch, onAction, generation, filmstrip, filmstripLayout, haptics, showPreviewArrows = false, animate = desktopPreview, quality = 'original', suspended = false }) {
  const dialog = useRef(null)
  useLayoutEffect(() => iconHints(dialog.current), [])
  const origin = useRef(null)
  const entered = useRef(false)
  const [immersive, setImmersive] = useState(false)
  const [scrub, setScrub] = useState(null)
  const [stripTarget, setStripTarget] = useState(null)
  function pickFrame(next) {
    if (next === index) return
    setStripTarget(next)
    onIndex(next)
  }
  const [sharp, setSharp] = useState(null)
  const focus = items[scrub]
  useEffect(() => {
    if (!focus?.url || videoItem(focus) || !previewImage(focus)) return
    const image = new Image()
    let cancelled = false
    const timer = setTimeout(() => {
      image.src = previewImage(focus)
      image.decode().then(() => {
        if (!cancelled) setSharp(focus)
      }).catch(() => { /* Retain the thumbnail if the route changes. */ })
    }, 100)
    return () => {
      cancelled = true
      clearTimeout(timer)
      image.removeAttribute('src')
    }
  }, [focus])
  const item = items[index]
  const reference = references?.[index]
  const request = useMemo(() => previewFrame(item, index, quality), [item, index, quality])
  const download = item?.downloadUrl || (desktopPreview && projectPreview(item) ? request.detail : item?.url)
  const requestKey = request?.key
  const [view, setView] = useState({ requestKey, active: null, outgoing: null, direction: null, error: false })

  if (view.requestKey !== requestKey) {
    setView({ ...view, requestKey, skipMotion: stripTarget === index, outgoing: null, direction: null, error: false, active: request ? view.active : null })
    if (stripTarget !== null) setStripTarget(null)
  }

  const active = view.active
  const pending = request && requestKey !== active?.key && !view.error ? request : null
  const ready = active && active.key === requestKey && !view.error && scrub === null
  const referenceReady = reference && ready
  const rank = ready && picker?.ranks.get(item.url)

  const showFrame = useCallback((frame) => {
    if (desktopPreview && dialog.current?.classList.contains('is-closing')) return
    setView(view => {
      // A late decode may belong to a frame the user has already skipped.
      if (frame.key !== view.requestKey || frame.key === view.active?.key) return view
      const previous = view.active
      const direction = animate && (!view.skipMotion || desktopPreview) && previous && !previous.isVideo && !frame.isVideo && previous.index !== frame.index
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
    if (desktopPreview) {
      try { origin.current = previewSource(item, modal) }
      catch { origin.current = null }
    } else origin.current = previewSource(item, modal)
    return () => {
      if (desktopPreview) cancelPreviewMotion(modal)
      modal.close()
    }
  }, [])

  useLayoutEffect(() => {
    const modal = dialog.current
    if (suspended) {
      if (desktopPreview) {
        cancelPreviewMotion(modal)
        modal.classList.remove('is-closing')
      }
      modal.close()
    }
    else if (!modal.open) {
      modal.showModal()
      if (desktopPreview) modal.focus({preventScroll: true})
    }
  }, [suspended])

  useLayoutEffect(() => {
    if (entered.current || dialog.current.classList.contains('is-closing')) return
    if (desktopPreview ? suspended || !request : !active) return
    entered.current = true
    if (desktopPreview) {
      const modal = dialog.current
      if (animate) void movePreview(modal, origin.current, true, item).catch(() => cancelPreviewMotion(modal))
    } else void movePreview(dialog.current, origin.current, true)
  }, [active, suspended, request, animate])

  const navigate = useCallback((offset) => {
    const next = index + offset
    if (next >= 0 && next < items.length && !dialog.current?.classList.contains('is-closing')) onIndex(next)
  }, [index, items.length, onIndex])

  useEffect(() => {
    if (suspended || !dialog.current?.open) return
    const timer = setTimeout(() => {
      if (dialog.current?.open) revealPreview(focus ?? item, dialog.current)
    }, focus ? 80 : 0)
    return () => clearTimeout(timer)
  }, [focus, item, suspended])

  function close() {
    const modal = dialog.current
    if (desktopPreview && !modal?.open) return
    if (modal.classList.contains('is-closing')) return
    modal.classList.add('is-closing')
    const visible = focus ?? (pending?.item.thumb && (!desktopPreview || !active) ? pending.item : active?.item)
    if (desktopPreview) {
      // Thumbnail lookup and motion are optional. A removed tile, a closed
      // parent surface or an interrupted decoder must never trap the viewer.
      const done = () => {
        if (dialog.current === modal && modal.open && modal.classList.contains('is-closing')) onClose()
      }
      void (async () => {
        try {
          revealPreview(visible, modal)
          if (animate) await movePreview(modal, previewSource(visible, modal), false, visible)
        } catch {
          cancelPreviewMotion(modal)
        } finally {
          done()
        }
      })()
      return
    }
    revealPreview(visible, modal)
    void movePreview(modal, previewSource(visible, modal), false).then(() => {
      if (dialog.current === modal) onClose()
    })
  }

  useLayoutEffect(() => {
    if (!desktopPreview || suspended) return
    const modal = dialog.current
    const dismiss = () => close()
    modal.addEventListener('localai:preview-back', dismiss)
    return () => modal.removeEventListener('localai:preview-back', dismiss)
  })

  useEffect(() => {
    if (desktopPreview) return
    function continueNavigation(event) {
      if (!dialog.current?.open) return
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
      data-immersive={immersive}
      aria-label="媒体预览"
      onCancel={event => {
        if (desktopPreview && event.target !== event.currentTarget) return
        event.preventDefault()
        close()
      }}
      onClick={event => {
        if (event.target === event.currentTarget) close()
        else if (desktopPreview && event.detail && event.currentTarget.contains(document.activeElement) &&
                 event.target.closest('button, a')) event.currentTarget.focus({preventScroll: true})
      }}
      onKeyDown={event => {
        if (desktopPreview) {
          event.stopPropagation()
          if (event.target.closest('dialog') !== event.currentTarget) return
          if (event.defaultPrevented || event.isComposing || event.target.closest('input, textarea, select, [contenteditable=true]')) return
          if (!event.altKey && !event.ctrlKey && !event.metaKey && event.target.tagName !== 'VIDEO' &&
              (event.key === 'Home' || event.key === 'End')) {
            event.preventDefault()
            navigate(event.key === 'Home' ? -index : items.length - 1 - index)
            return
          }
        }
        if (event.target.tagName === 'VIDEO' || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          navigate(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <div className="lai-media-shell">
        <div className="preview-curtain" aria-hidden="true"/>
        <header className="lai-media-header preview-meta" data-active-media={active?.item?.url}>
          {desktopPreview && <>
            <button type="button" data-icon-hint="" className="viewer-close" onClick={close} aria-label="关闭预览" title="关闭预览 (Esc)"><X size={20}/></button>
            {items.length > 1 && <span className="viewer-count">{(scrub ?? index) + 1} / {items.length}</span>}
          </>}
          {picker && <button type="button" className="picker-toggle" aria-pressed={Boolean(rank)}
            aria-label={rank ? `取消选择第 ${rank} 张` : picker.multiple ? '选择此图' : '多选并选中此图'}
            disabled={!ready || immersive} onClick={() => onAction('togglePick', index)}>
            {rank ? `✓ ${rank}` : picker.multiple ? '选择此图' : '多选'}
          </button>}
          {referenceReady && <WebInputTools reference={reference} onAction={onAction} asset={item}/>}
          <Marquee className="preview-dimensions">{previewMetadata(items[scrub] ?? active?.item ?? item)}</Marquee>
          <span className="lai-preview-loading" role="status">
            {pending && <span className="lai-preview-spinner" title="正在加载媒体" aria-label="正在加载媒体" role="img" />}
          </span>
          {reference && generation && <WebGenerationTools generation={generation} ready={referenceReady && !immersive}
            onGenerate={() => onAction('generate', index)}/>}
          {picker && <button type="button" className="picker-confirm"
            disabled={!ready || immersive || (picker.multiple && !picker.ranks.size)} onClick={() => onAction('addPicked', index)}>
            {picker.multiple ? `添加 ${picker.ranks.size} 张` : '添加此图'}
          </button>}
          {active && !pending && !view.error && scrub == null && <>
            {!item.archived && item.kind !== 'phone' && <a data-icon-hint="" className="preview-download" href={download}
              download={item.name} aria-label={desktopPreview ? '下载原图' : '下载图片'} title={desktopPreview ? '下载原图' : undefined}>
              <Download size={19}/>{desktopPreview && <span>下载原图</span>}
            </a>}
            {branch && ready && !suspended && !active.isVideo && !view.outgoing && <button type="button"
              data-icon-hint="用当前图片新建分支" className="preview-branch" aria-label="新建分支" title="新建分支"
              onClick={() => {
                if (!dialog.current?.classList.contains('is-closing')) onAction('branch', index, null, item)
              }}><GitFork size={19}/></button>}
            {snapshot && ready && <button type="button" data-icon-hint="" className="preview-snapshot" aria-label="生成快照" title={desktopPreview ? '查看生成快照' : undefined}
              onClick={() => onAction('snapshot', index)}><SlidersHorizontal size={19}/></button>}
            {!picker && item.kind !== 'phone' && onDelete && <button type="button" data-icon-hint="" className="preview-trash" aria-label="删除此图" title={desktopPreview ? '删除此图' : undefined} onClick={onDelete}><Trash2 size={19}/></button>}
            {traceable && <button type="button" data-icon-hint="" className="lai-android-compare-button preview-trace" aria-label="溯源" title="溯源"
              onClick={() => onAction('trace', index)}><GitBranch size={19}/></button>}
          </>}
        </header>
        {referenceReady && !immersive && generation?.status && generation.status !== '按当前设置生成' &&
          !generation.status.startsWith('已生成 ') &&
          <span role="status" className="preview-generation-status">{generation.status}</span>}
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
            back={showPreviewArrows && index > 0}
            forward={showPreviewArrows && index < items.length - 1}
            navigate={navigate}
            onDismiss={close}
            onToggleChrome={() => setImmersive(value => !value)}
            scrubImage={focus && (focus === sharp ? previewImage(focus) : previewThumb(focus))}
            strip={filmstrip && items.length > 1 && <PreviewFilmstrip layout={filmstripLayout} items={items} references={references} index={index} onIndex={pickFrame} onScrub={setScrub} haptics={haptics}/>}
          />
        ) : <div className="lai-preview-bed lai-media-message">没有可预览的媒体。</div>}
      </div>
    </dialog>
  )
}

function PreviewItem({ active, pending, outgoing, direction, error, onReady, onError, onTransitionEnd, back, forward, navigate, strip, onToggleChrome, scrubImage, onDismiss }) {
  const stage = useRef(null)
  const image = useRef(null)
  const transform = useRef(fit)
  const panAnchor = useRef({ x: 0, y: 0 })
  const gesture = useRef(null)
  const pointers = useRef(new Map())
  const lastTap = useRef(null)
  const fling = useRef(null)
  function stopFling() {
    if (fling.current == null) return false
    cancelAnimationFrame(fling.current)
    fling.current = null
    return true
  }
  useLayoutEffect(() => () => { stopFling() }, [active?.key])
  useLayoutEffect(() => {
    const target = stage.current
    function hold() {
      if (gesture.current && pointers.current.size === 1) {
        cancelTap()
        gesture.current.tap = false
        gesture.current.kind = 'hold'
      }
    }
    target.addEventListener('localai:compare-hold', hold)
    return () => target.removeEventListener('localai:compare-hold', hold)
  }, [])
  function cancelTap() {
    clearTimeout(lastTap.current?.timer)
    lastTap.current = null
  }
  useLayoutEffect(() => cancelTap, [active?.key])
  const [zoomed, setZoomed] = useState(false)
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
    if ((applied.scale > 1) !== (transform.current.scale > 1)) setZoomed(applied.scale > 1)
    transform.current = applied
    imageNode.style.transform = `translate(${applied.x}px, ${applied.y}px) scale(${applied.scale})`
    return next.y - applied.y
  }, [])

  const restorePosition = useCallback(() => apply(transform.current, true), [apply])

  useLayoutEffect(() => {
    restorePosition()
    // A high-resolution decode finishing mid-swipe must not eat that swipe.
    if (gesture.current?.kind === 'swipe' || gesture.current?.kind === 'horizontal') return
    const captured = [...pointers.current.keys()]
    pointers.current.clear()
    gesture.current = null
    const target = stage.current
    for (const pointer of captured) {
      if (target.hasPointerCapture(pointer)) target.releasePointerCapture(pointer)
    }
  }, [activeKey, restorePosition])

  function flingPan(vx) {
    if (Math.abs(vx) < .06 || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let last = performance.now()
    function step(now) {
      fling.current = null
      const current = transform.current
      if (current.scale <= 1 || stage.current?.closest('dialog')?.classList.contains('is-closing')) return
      const elapsed = Math.max(0, now - last)
      last = now
      const decay = Math.exp(-elapsed / 185)
      const x = current.x + vx * 185 * (1 - decay)
      apply({ ...current, x })
      vx *= decay
      if (Math.abs(vx) > .015 && Math.abs(transform.current.x - x) < .01) fling.current = requestAnimationFrame(step)
    }
    fling.current = requestAnimationFrame(step)
  }

  function zoomAt(previous, scale, from = { x: 0, y: 0 }, to = from) {
    stopFling()
    if (desktopPreview) cancelTap()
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

  useDesktopPreview(stage, {transform, apply, zoomAt, localPoint, navigate, busy: Boolean(pending || scrubImage || error || !active), video: isVideo})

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
    if (!desktopPreview) target.addEventListener('wheel', wheel, { passive: false })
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
    const caught = stopFling()
    event.currentTarget.setPointerCapture(event.pointerId)
    if (pointers.current.size === 1 && gesture.current?.kind === 'pull') resetPull(stage.current, false)
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    if (pointers.current.size === 2) {
      cancelTap()
      const [a, b] = pointers.current.values()
      gesture.current = { kind: 'pinch', center: midpoint(a, b), distance: Math.max(1, distance(a, b)), startingTransform: transform.current }
    } else {
      gesture.current = {
        kind: !isVideo && transform.current.scale > 1 ? 'pan' : 'swipe',
        started: event.timeStamp,
        tap: !caught && !isVideo && !!active,
        point,
      }
    }
  }

  function moveGesture(event) {
    const active = gesture.current
    if (!active || !pointers.current.has(event.pointerId)) return
    const previous = pointers.current.get(event.pointerId)
    const point = localPoint(event)
    pointers.current.set(event.pointerId, point)
    if (active.tap && distance(point, active.point) > 9) {
      active.tap = false
      cancelTap()
    }
    if (active.kind === 'pull' && active.edge && point.y < active.point.y) {
      resetPull(stage.current, false)
      active.kind = 'pan'
      active.edge = null
      active.velocity = active.dy = 0
      active.vx = undefined
      active.panMoved = false
      active.panOrigin = point.x
      previous.y = active.point.y
    }
    if (active.kind === 'pan') {
      const elapsed = event.timeStamp - (active.lastMove ?? active.started)
      if (elapsed > 0) {
        const weight = elapsed > 72 || active.vx == null ? 1 : 1 - Math.exp(-elapsed / 32)
        active.vx = (1 - weight) * (active.vx ?? 0) + weight * (point.x - previous.x) / elapsed
      }
      active.panMoved ||= Math.abs(point.x - (active.panOrigin ?? active.point.x)) > 9
      active.lastMove = event.timeStamp
      const before = transform.current
      const excess = apply({ scale: before.scale, x: before.x + point.x - previous.x,
        y: before.y + point.y - (active.edge?.y ?? previous.y) })
      if (!(excess > 0) || pending || error || isVideo || (desktopPreview && event.pointerType === 'mouse')) {
        active.edge = null
        return
      }
      // Only travel beyond the top edge may count towards dismissal.
      active.edge ??= { x: previous.x, y: point.y - excess }
      const sideways = Math.abs(point.x - active.edge.x)
      if (excess <= 9 || excess <= sideways * 1.3) {
        if (sideways > 9) active.edge = null
        return
      }
      active.kind = 'pull'
      active.tap = false
      active.point = { x: point.x, y: active.edge.y }
      active.started = event.timeStamp
      active.lastTime = undefined
    }
    if (active.kind === 'swipe' && !active.tap && image.current && !pending && !error) {
      const dy = point.y - active.point.y, dx = point.x - active.point.x
      if (dy > 9 && dy > Math.abs(dx) * 1.3 && !(desktopPreview && event.pointerType === 'mouse')) active.kind = 'pull'
      else if (Math.abs(dx) > 10 || dy < -9) active.kind = 'horizontal'
    }
    if (active.kind === 'pull') {
      const dy = Math.max(0, point.y - active.point.y)
      const dt = event.timeStamp - (active.lastTime ?? active.started)
      if (dt > 0) active.velocity = (dy - (active.dy || 0)) / dt
      active.lastTime = event.timeStamp
      active.dy = dy
      pullPreview(stage.current, point.x - active.point.x, dy)
    } else if (active.kind === 'pinch') {
      const [a, b] = pointers.current.values()
      zoomAt(active.startingTransform, active.startingTransform.scale * distance(a, b) / active.distance, active.center, midpoint(a, b))
    }
  }

  function finishGesture(event) {
    const active = gesture.current
    if (!active || !pointers.current.has(event.pointerId)) return
    if (event.type === 'pointerup' && active.tap && event.timeStamp - active.started < 350 &&
        distance(localPoint(event), active.point) <= 9) {
      const point = localPoint(event)
      const twice = lastTap.current && distance(lastTap.current.point, point) < 42
      cancelTap()
      if (twice) {
        if (transform.current.scale > 1.001) apply(fit)
        else zoomAt(transform.current, 2, point, desktopPreview ? point : {x: 0, y: 0})
      } else {
        lastTap.current = {point, timer: setTimeout(() => {
          lastTap.current = null
          if (stage.current?.closest('dialog')?.matches(':modal')) onToggleChrome()
        }, desktopPreview && event.pointerType === 'mouse' ? 360 : 265)}
      }
    } else if (active.kind === 'pull') {
      const speed = event.timeStamp - active.lastTime < 90 ? active.velocity : 0
      const limit = clamp(stage.current.clientHeight * .22, 68, 148)
      if (event.type === 'pointerup' && speed > -.45 && (active.dy > limit || active.dy > 26 && speed > .9)) onDismiss()
      else resetPull(stage.current, true)
    } else if (event.type === 'pointerup' && active.kind === 'pan' && transform.current.scale > 1 &&
        active.panMoved && Number.isFinite(active.vx) && event.timeStamp - active.lastMove < 72) {
      if (!desktopPreview || event.pointerType !== 'mouse') flingPan(clamp(active.vx, -8, 8))
    } else if (event.type === 'pointerup' && (active.kind === 'swipe' || active.kind === 'horizontal')) {
      const end = localPoint(event)
      const dx = end.x - active.point.x
      const dy = end.y - active.point.y
      if (Math.abs(dx) > 50 && Math.abs(dx) > 1.4 * Math.abs(dy)) navigate(dx < 0 ? 1 : -1)
    }
    pointers.current.delete(event.pointerId)
    if (pointers.current.size) {
      const [point] = pointers.current.values()
      gesture.current = { kind: 'pan', point, started: event.timeStamp }
    } else {
      gesture.current = null
    }
  }

  return (
    <>
      <div
        ref={stage}
        className={`lai-preview-bed ${isVideo ? 'is-video' : 'is-image'} ${!isVideo && zoomed ? 'is-zoomed' : ''}`}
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
            zoomed={zoomed}
            restorePosition={restorePosition}
            onReady={onReady}
            onError={onError}
            onTransitionEnd={onTransitionEnd}
          />
        ))}
        {!scrubImage && (!desktopPreview || !active) && pending?.item.thumb && !pending.isVideo &&
          <img key={pending.key} className="scrub-photo preview-light" decoding="async" src={previewThumb(pending.item)} alt=""/>}
        {scrubImage && <img className="scrub-photo" src={scrubImage} alt=""/>}
        {error && <span className={`lai-media-error lai-preview-status ${active ? 'is-over-media' : ''}`} role="alert">无法载入媒体。</span>}
        {back && <button type="button" className="lai-media-button lai-media-icon lai-preview-arrow is-back" aria-label="上一项" onClick={() => navigate(-1)}><ChevronLeft size={20}/></button>}
        {forward && <button type="button" className="lai-media-button lai-media-icon lai-preview-arrow is-forward" aria-label="下一项" onClick={() => navigate(1)}><ChevronRight size={20}/></button>}
      </div>
      {strip}
    </>
  )
}

function PreviewFrame({ frame, state, direction, imageRef, zoomed, restorePosition, onReady, onError, onTransitionEnd }) {
  const layer = useRef(null)
  const media = useRef(null)
  const [source, setSource] = useState(0)
  const src = frame.urls[source]
  const [full, setFull] = useState(false)
  // Keep the displayed frame responsive while loading detail. Promote the
  // same decoded element and retain it even when returning to fit-to-screen.
  const upgrade = state === 'active' && zoomed && source === 0 && frame.detail && src !== frame.detail
  useLayoutEffect(() => {
    if (full && state === 'active') restorePosition()
  }, [full, state, restorePosition])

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
    if (desktopPreview) return changePreviewFrame(layer.current, direction, () => onTransitionEnd(frame.key))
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
      ) : <>
        {!full && <img ref={state === 'active' ? imageRef : media} src={src} alt={frame.item.name} draggable={false} />}
        {(upgrade || full) && <img ref={full && state === 'active' ? imageRef : null}
          src={frame.detail} alt={frame.item.name} draggable={false} style={full ? undefined : {display: 'none'}}
          onLoad={event => {
            const node = event.currentTarget
            void node.decode().then(() => { if (node.isConnected) setFull(true) }, () => {})
          }}/>}
      </>}
    </div>
  )
}
