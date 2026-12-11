import { useEffect, useRef, useState, type PointerEvent, type KeyboardEvent } from 'react'

export function useResizableWidth(side: 'left' | 'right', initial: number, min: number, max: number) {
  const key = 'desk-width-' + side, dir = side === 'left' ? 1 : -1
  const clamp = (v: number) => Math.max(min, Math.min(max, Math.round(v)))
  const [width, setWidth] = useState(() => {
    const saved = localStorage.getItem(key)
    return saved && Number.isFinite(Number(saved)) ? clamp(Number(saved)) : initial
  })
  const origin = useRef<{ x: number; width: number; pointer: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => { if (!dragging) localStorage.setItem(key, String(width)) }, [key, width, dragging])
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: globalThis.PointerEvent) => {
      if (origin.current && e.pointerId === origin.current.pointer)
        setWidth(clamp(origin.current.width + dir * (e.clientX - origin.current.x)))
    }
    const stop = () => { origin.current = null; setDragging(false) }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
  }, [dragging, dir, min, max])

  const handle = {
    role: 'separator', tabIndex: 0, 'aria-label': side === 'left' ? '侧栏宽度' : '审计面板宽度',
    'aria-orientation': 'vertical' as const, 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': width,
    'data-resize-handle': side,
    onDoubleClick: () => setWidth(initial),
    onKeyDown: (e: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return
      e.preventDefault()
      setWidth(e.key === 'Home' ? initial : clamp(width + (e.key === 'ArrowRight' ? 8 : -8) * dir))
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.button !== 0 || origin.current) return
      e.preventDefault()
      origin.current = { x: e.clientX, width, pointer: e.pointerId }
      setDragging(true)
    },
  }
  return { width, dragging, handle }
}
