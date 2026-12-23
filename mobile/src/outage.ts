export type Mode = 'off' | 'auto' | 'strict'

// The tunnel lost its core and is bringing it back; `open` once traffic goes around it meanwhile.
// `ending` when the user disconnected but iOS keeps starting the tunnel.
export type Outage = {
  open: boolean
  ending?: boolean
  reason: string
  seconds: number
}

// Most outages end within a moment, and naming them would only make the page flicker.
export function outageText(outage: Outage | undefined, mode?: Mode) {
  if (!outage) return
  if (outage.ending)
    return {
      status: '正在断开',
      detail: '流量已直接上网。系统还没有关掉自动重连，有朝会继续重试。',
    }
  if (outage.open)
    return {
      status: '正在直接上网',
      detail: '代理没有恢复，有朝正在后台重连。',
      disconnect: '断开，不再重连',
    }
  if (outage.seconds < 3) return
  return {
    status: '正在恢复连接',
    detail:
      mode === 'auto'
        ? '网络暂停中，30 秒内没恢复就先直接上网。'
        : '网络已暂停，避免流量绕过代理。',
    disconnect: '断开，直接上网',
  }
}
