import { useState } from 'react'

import type { Mode } from './outage'

const modes: { mode: Mode; label: string; hint: string }[] = [
  {
    mode: 'off',
    label: '关闭',
    hint: 'VPN 断开后不会自动重连，直接上网。',
  },
  {
    mode: 'auto',
    label: '自动',
    hint: '意外断开后自动重连。30 秒内没恢复，就先直接上网。',
  },
  {
    mode: 'strict',
    label: '严格',
    hint: '意外断开后自动重连，恢复前一直暂停网络。',
  },
]

export function Protection({
  mode,
  onSave,
}: {
  mode: Mode
  onSave: (mode: Mode) => Promise<void>
}) {
  const [saving, setSaving] = useState<Mode>()
  const shown = saving ?? mode

  async function choose(next: Mode) {
    setSaving(next)
    await onSave(next)
    setSaving(undefined)
  }

  return (
    <section className="card protection">
      <div className="group-head">
        <span id="protection">断线保护</span>
      </div>
      <div className="segmented" role="radiogroup" aria-labelledby="protection">
        {modes.map((item) => (
          <button
            key={item.mode}
            role="radio"
            aria-checked={shown === item.mode}
            disabled={saving !== undefined}
            onClick={() => {
              if (item.mode !== mode) void choose(item.mode)
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="muted" aria-live="polite">
        <p>{modes.find((item) => item.mode === shown)?.hint}</p>
        {shown !== 'off' && (
          <p>更新 App 时，以及重启手机后首次解锁前，仍会直接上网。</p>
        )}
      </div>
    </section>
  )
}
