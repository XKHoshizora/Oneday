import { type ReactNode, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

type SheetProps = {
  label: string
  onClose: () => void
  children: ReactNode
}

// Covers the whole screen, outside the page, which can't be used until the sheet closes.
export function Sheet({ label, onClose, children }: SheetProps) {
  const sheetRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const page = document.getElementById('root')
    const opener = document.activeElement
    if (page) page.inert = true
    sheetRef.current?.focus()
    return () => {
      if (page) page.inert = false
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])

  return createPortal(
    <div
      className="sheet-layer"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
    >
      <section
        ref={sheetRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
      >
        <button
          type="button"
          className="sheet-handle"
          aria-label="关闭"
          onClick={onClose}
        />
        <h2>{label}</h2>
        {children}
      </section>
    </div>,
    document.body,
  )
}
