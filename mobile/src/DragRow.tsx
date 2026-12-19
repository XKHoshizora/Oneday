import { type ReactNode, useEffect, useEffectEvent, useRef } from 'react'

import { callNative } from './bridge'

type DragRowProps = {
  index: number
  onMove: (from: number, to: number) => void | Promise<void>
  children: ReactNode
}

function haptic(kind: 'lift' | 'step' | 'drop') {
  callNative('haptic', { kind }).catch(() => {})
}

// iOS can take a held touch for its own gesture and never report the end of it, which would
// leave the row lifted; the next touch on any row puts it back.
function settle() {
  for (const list of document.querySelectorAll('.reordering')) {
    list.classList.remove('reordering')
    for (const row of list.querySelectorAll<HTMLElement>('.drag-row')) {
      row.classList.remove('lifting')
      row.style.transform = ''
    }
  }
}

const holdMs = 380
const edge = 90

export function DragRow({ index, onMove, children }: DragRowProps) {
  const rowRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    timer: number
    x: number
    y: number
    active: boolean
    rows: HTMLElement[]
    tops: number[]
    scroller: HTMLElement | null
    scroll: number
    target: number
    frame: number
  } | null>(null)
  const suppressClickRef = useRef(false)

  function place(y: number) {
    const state = dragRef.current
    const row = rowRef.current
    if (!state || !row) return
    const scrolled = (state.scroller?.scrollTop ?? 0) - state.scroll
    const dy = y - state.y + scrolled
    const height = row.offsetHeight
    const middle = state.tops[index] + dy + height / 2
    let target = index
    state.rows.forEach((other, position) => {
      const center = state.tops[position] + other.offsetHeight / 2
      if (position < index && middle < center)
        target = Math.min(target, position)
      if (position > index && middle > center)
        target = Math.max(target, position)
    })
    if (target !== state.target) haptic('step')
    state.target = target
    const first = state.tops[0]
    const last = state.tops[state.rows.length - 1]
    row.style.transform = `translateY(${Math.min(last - state.tops[index], Math.max(first - state.tops[index], dy))}px)`
    state.rows.forEach((other, position) => {
      if (other === row) return
      const shift =
        position >= target && position < index
          ? height
          : position <= target && position > index
            ? -height
            : 0
      other.style.transform = shift ? `translateY(${shift}px)` : ''
    })
  }

  function begin() {
    const state = dragRef.current
    const row = rowRef.current
    if (!state || !row?.parentElement) return
    state.rows = [...row.parentElement.children].filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.classList.contains('drag-row'),
    )
    if (state.rows.length < 2) return
    state.tops = state.rows.map((other) => other.offsetTop)
    state.scroller = row.closest<HTMLElement>('.page')
    state.scroll = state.scroller?.scrollTop ?? 0
    state.active = true
    state.target = index
    suppressClickRef.current = true
    haptic('lift')
    row.classList.add('lifting')
    row.parentElement.classList.add('reordering')
  }

  function end(commit: boolean) {
    const state = dragRef.current
    dragRef.current = null
    if (!state) return
    window.clearTimeout(state.timer)
    cancelAnimationFrame(state.frame)
    if (!state.active) return
    const row = rowRef.current
    const clear = () => {
      for (const other of state.rows) other.style.transform = ''
    }
    row?.parentElement?.classList.remove('reordering')
    row?.classList.remove('lifting')
    if (!row || !commit || state.target === index) return clear()
    haptic('drop')
    const slot = state.rows[state.target]
    const top =
      state.target > index
        ? state.tops[state.target] + slot.offsetHeight - row.offsetHeight
        : state.tops[state.target]
    row.style.transform = `translateY(${top - state.tops[index]}px)`
    // The rows hold their dropped places until the new order has rendered, so nothing jumps back.
    Promise.resolve(onMove(index, state.target)).finally(() =>
      requestAnimationFrame(clear),
    )
  }

  // Added directly: React's touch listeners are passive and could not keep the page still, and
  // capturing keeps the row's own swipe from following the same finger.
  const follow = useEffectEvent((event: TouchEvent) => {
    const state = dragRef.current
    const touch = event.touches[0]
    if (!state || !touch) return
    if (!state.active) {
      if (Math.hypot(touch.clientX - state.x, touch.clientY - state.y) > 8)
        end(false)
      return
    }
    if (event.cancelable) event.preventDefault()
    event.stopPropagation()
    cancelAnimationFrame(state.frame)
    const y = touch.clientY
    const step = () => {
      const scroller = state.scroller
      const speed =
        y < edge
          ? y - edge
          : y > innerHeight - edge
            ? y - (innerHeight - edge)
            : 0
      if (scroller && speed) {
        scroller.scrollTop += speed / 6
        state.frame = requestAnimationFrame(step)
      }
      place(y)
    }
    step()
  })
  useEffect(() => {
    const row = rowRef.current
    if (!row) return
    const listener = (event: TouchEvent) => follow(event)
    row.addEventListener('touchmove', listener, {
      passive: false,
      capture: true,
    })
    return () =>
      row.removeEventListener('touchmove', listener, { capture: true })
  }, [])

  return (
    <div
      ref={rowRef}
      className="drag-row"
      onTouchStart={(event) => {
        const touch = event.touches[0]
        suppressClickRef.current = false
        settle()
        if (event.touches.length !== 1) return end(false)
        dragRef.current = {
          timer: window.setTimeout(begin, holdMs),
          x: touch.clientX,
          y: touch.clientY,
          active: false,
          rows: [],
          tops: [],
          scroller: null,
          scroll: 0,
          target: index,
          frame: 0,
        }
      }}
      onTouchEnd={() => end(true)}
      onTouchCancel={() => end(false)}
      onContextMenu={(event) => event.preventDefault()}
      onClickCapture={(event) => {
        if (!suppressClickRef.current) return
        suppressClickRef.current = false
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {children}
    </div>
  )
}
