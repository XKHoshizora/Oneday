import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react'

type SwipeRowProps = {
  label: string
  // What is deleted, for a screen reader, which meets the button before the row.
  name: string
  // A locked row still opens, but deleting reports why instead of collapsing the row.
  locked: boolean
  // The row stays collapsed until this settles, then shows again if it is still listed.
  onDelete: () => void | Promise<void>
  children: ReactNode
}

export function SwipeRow({
  label,
  name,
  locked,
  onDelete,
  children,
}: SwipeRowProps) {
  const rowRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const deleteRef = useRef<HTMLButtonElement>(null)
  const dragRef = useRef<{ x: number; y: number; base: number } | null>(null)
  const draggedRef = useRef(false)
  const [offset, setOffset] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [removing, setRemoving] = useState(false)
  // Rows open just wide enough for their own delete button.
  const reveal = () => (deleteRef.current?.offsetWidth ?? 68) + 8

  function down(x: number, y: number) {
    dragRef.current = { x, y, base: offset }
    draggedRef.current = false
  }

  // Follows a drag and reports whether it is swiping this row.
  function move(x: number, y: number) {
    const drag = dragRef.current
    if (!drag) return false
    const dx = x - drag.x
    if (!draggedRef.current) {
      if (Math.abs(dx) < 6) return false
      // A mostly vertical drag is the page scrolling, not a swipe.
      if (Math.abs(y - drag.y) > Math.abs(dx)) {
        dragRef.current = null
        return false
      }
      draggedRef.current = true
      setDragging(true)
    }
    setOffset(Math.min(0, Math.max(-reveal() - 24, drag.base + dx)))
    return true
  }

  function up() {
    if (draggedRef.current)
      setOffset((value) => (value < -reveal() / 2 ? -reveal() : 0))
    dragRef.current = null
    setDragging(false)
  }

  // Fingers are followed with touch events: under pan-y, WebKit cancels the pointer of a swipe that
  // drifts vertically, even when its touchmoves are cancelled. React's touch listeners are passive,
  // so this one is added directly, to keep the page from scrolling under the swipe.
  const follow = useEffectEvent((event: TouchEvent) => {
    const touch = event.touches[0]
    if (touch && move(touch.clientX, touch.clientY) && event.cancelable)
      event.preventDefault()
  })
  useEffect(() => {
    const content = contentRef.current
    if (!content) return
    const listener = (event: TouchEvent) => follow(event)
    content.addEventListener('touchmove', listener, { passive: false })
    return () => content.removeEventListener('touchmove', listener)
  }, [])

  function mouse(handler: (event: PointerEvent<HTMLDivElement>) => void) {
    return (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse') handler(event)
    }
  }

  // A drag, or a tap that only closes an open row, must not select what is underneath.
  function guard(event: MouseEvent<HTMLDivElement>) {
    // One without a count comes from a keyboard, not from the finger that dragged.
    const dragged = draggedRef.current && event.detail > 0
    draggedRef.current = false
    if (!dragged && offset === 0) return
    event.preventDefault()
    event.stopPropagation()
    if (!dragged) setOffset(0)
  }

  function remove() {
    setOffset(0)
    if (locked) void onDelete()
    else setRemoving(true)
  }

  // The list can change while the row collapses, so this calls the `onDelete` of the latest render.
  const collapsed = useEffectEvent(() =>
    Promise.resolve(onDelete()).finally(() => setRemoving(false)),
  )
  useEffect(() => {
    const row = rowRef.current
    if (!removing || !row) return
    const animation = row.animate(
      [
        { height: `${row.offsetHeight}px`, opacity: 1 },
        { height: '0px', opacity: 0 },
      ],
      {
        duration: 240,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
        fill: 'forwards',
      },
    )
    animation.finished.then(
      () => collapsed(),
      () => {},
    )
    return () => animation.cancel()
  }, [removing])

  return (
    <div ref={rowRef} className={offset < -24 ? 'swipe-row open' : 'swipe-row'}>
      <button
        ref={deleteRef}
        className="swipe-delete"
        aria-label={`${label} ${name}`}
        tabIndex={offset ? 0 : -1}
        onClick={remove}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
        </svg>
        {label}
      </button>
      <div
        ref={contentRef}
        className="swipe-content"
        style={{
          transform: `translateX(${offset}px)`,
          transition: dragging ? 'none' : undefined,
        }}
        onPointerDown={mouse((event) => down(event.clientX, event.clientY))}
        onPointerMove={mouse((event) => {
          if (move(event.clientX, event.clientY))
            event.currentTarget.setPointerCapture(event.pointerId)
        })}
        onPointerUp={mouse(up)}
        onPointerCancel={mouse(up)}
        onTouchStart={(event) => {
          const touch = event.touches[0]
          if (event.touches.length === 1) down(touch.clientX, touch.clientY)
        }}
        onTouchEnd={up}
        onTouchCancel={up}
        onClickCapture={guard}
      >
        {children}
      </div>
    </div>
  )
}
