export type NodeResult = {
  running?: boolean
  delay?: number
  failure?: string
  skipped?: boolean
  at?: number
  // The tunnel session that runs or ran it; none while the app does, or before the tunnel has taken it.
  session?: string
}
export type Stage = 'resolve' | 'connect' | 'auth' | 'request' | 'unknown'
export type Failure = {
  stage: Stage
  short: string
  title: string
  hint: string
}

export const stages: { stage: Exclude<Stage, 'unknown'>; label: string }[] = [
  { stage: 'resolve', label: '解析' },
  { stage: 'connect', label: '连接' },
  { stage: 'auth', label: '认证' },
  { stage: 'request', label: '请求' },
]

// A session takes its unfinished checks with it, and no later report mentions them.
export function liveResults(
  results: Record<string, NodeResult>,
  session: string | undefined,
) {
  return Object.fromEntries(
    Object.entries(results).filter(
      ([, result]) =>
        !result.running || !result.session || result.session === session,
    ),
  )
}

// The core words every failure as text; none of these causes proves the node is blocked.
// Only a failure after the node accepted the connection quotes the test request, whatever the protocol.
export function classifyFailure(message: string, type: string): Failure {
  const request = message.includes('Head "')
  const hysteria2 = type === 'hysteria2'
  if (/dns resolve failed|no such host|couldn't find ip/i.test(message))
    return {
      stage: 'resolve',
      short: '解析失败',
      title: '无法解析节点地址',
      hint: '检查节点域名，或换个网络再试。',
    }
  if (/connection refused/i.test(message))
    return {
      stage: 'connect',
      short: '拒绝连接',
      title: '节点端口拒绝连接',
      hint: '检查端口，或确认节点服务在运行。',
    }
  // XHTTP reports its own time limit as a cancellation, and QUIC an idle connection.
  if (
    !request &&
    /deadline exceeded|i\/o timeout|timed out|context canceled|no recent network activity/i.test(
      message,
    )
  )
    return {
      stage: 'connect',
      short: '超时',
      title: '连接节点超时',
      // UDP gets no refusal from a closed port, so a wrong port also ends here.
      hint: hysteria2
        ? '检查端口，或当前网络是否限制 UDP。'
        : '当前网络到不了节点，换个网络可以帮助判断。',
    }
  if (/REALITY authentication failed/i.test(message))
    return {
      stage: 'auth',
      short: '认证失败',
      title: 'REALITY 认证失败',
      hint: '公钥或 short ID 与节点不一致。',
    }
  if (/authentication failed, status code/i.test(message))
    return {
      stage: 'auth',
      short: '认证失败',
      title: 'Hysteria2 认证失败',
      hint: '密码与节点不一致。',
    }
  if (/certificate fingerprints do not match/i.test(message))
    return {
      stage: 'auth',
      short: '证书不符',
      title: '节点证书与指纹不一致',
      hint: '检查证书指纹（pinSHA256）。',
    }
  if (!request && /tls:|x509|certificate|handshake/i.test(message))
    return {
      stage: 'auth',
      short: '握手失败',
      title: 'TLS 握手失败',
      hint: '检查 SNI（服务器名称）。',
    }
  if (/xhttp .*bad status: 404/i.test(message))
    return {
      stage: 'request',
      short: '路径不符',
      title: '节点没有这个 XHTTP 路径',
      hint: '检查路径（path）与节点是否一致。',
    }
  if (
    request &&
    /EOF|reset by peer|deadline exceeded|timed out|broken pipe/i.test(message)
  )
    return {
      stage: 'request',
      short: '无响应',
      title: '节点已连上，但请求没有返回',
      hint: hysteria2
        ? '检查节点能否访问外网。'
        : '检查用户 ID（UUID），或节点能否访问外网。',
    }
  return { stage: 'unknown', short: '失败', title: '原因未定', hint: message }
}
