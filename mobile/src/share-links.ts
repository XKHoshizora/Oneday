import { type ClashNode, uniqueName } from './profile'

const scheme =
  '(?:vless|hysteria2|hy2|vmess|trojan|ssr|ss|tuic|hysteria|socks5?|wireguard|anytls)://'
// A link runs until the next scheme: pasting into a single-line input strips line breaks,
// and node names may contain spaces.
const linkPattern = new RegExp(`${scheme}[\\s\\S]*?(?=${scheme}|$)`, 'gi')
const hysteria2Pattern =
  /^(?:hysteria2|hy2):\/\/(?:([^/?#]*)@)?(\[[^\]]+\]|[^:/?#]+)(?::([\d,-]+))?\/?(?:\?([^#]*))?(?:#(.*))?$/i
// Shadowrocket shares vless://base64(method:uuid@server:port)?tls=1&peer=…, with its own query keys.
const shadowrocketPattern = /^vless:\/\/([\w+/-]+=*)([?#].*)?$/i

export function parseShareLinks(text: string): {
  nodes: ClashNode[]
  skipped: string[]
} {
  const nodes: ClashNode[] = []
  const skipped = new Set<string>()
  const names = new Set<string>()
  let refusal: Error | undefined
  for (const chunk of text.match(linkPattern) ?? []) {
    const link = trimLink(chunk)
    const protocol = link.slice(0, link.indexOf(':')).toLowerCase()
    if (
      protocol !== 'vless' &&
      protocol !== 'hysteria2' &&
      protocol !== 'hy2'
    ) {
      skipped.add(`${protocol}:// 链接`)
      continue
    }
    try {
      const node = protocol === 'vless' ? vless(link) : hysteria2(link)
      nodes.push({ ...node, name: uniqueName(node.name, names) })
    } catch (error) {
      refusal ??= error as Error
      const reason = (error as Error).message.replace(/。$/, '')
      skipped.add(`${protocol}:// 链接（${reason}）`)
    }
  }
  if (nodes.length === 0 && refusal) throw refusal
  if (nodes.length === 0)
    throw new Error(
      skipped.size > 0
        ? `暂不支持 ${[...skipped].join('、')}。目前支持订阅链接，以及 vless:// 和 hysteria2:// 节点链接。`
        : '无法识别的链接。请粘贴 https 订阅链接，或 vless:// 和 hysteria2:// 节点链接。',
    )
  return { nodes, skipped: [...skipped] }
}

// A pasted link whose name is already listed replaces that node, so a corrected link
// fixes the old entry instead of sitting next to it.
export function mergeLinks(existing: ClashNode[], added: ClashNode[]) {
  const pending = new Map(added.map((node) => [node.name, node]))
  const merged = existing.map((node) => {
    const replacement = pending.get(node.name)
    pending.delete(node.name)
    return replacement ?? node
  })
  return [...merged, ...pending.values()]
}

// Whitespace only belongs to a link inside its #name.
function trimLink(chunk: string): string {
  const hash = chunk.indexOf('#')
  const space = (hash < 0 ? chunk : chunk.slice(0, hash)).search(/\s/)
  return (space < 0 ? chunk : chunk.slice(0, space)).trim()
}

// mihomo's names for transports that links call something else. A plain "http" is HTTP/2, and
// HTTPUpgrade is an option of the WebSocket transport.
const transportNames = new Map([
  ['raw', 'tcp'],
  ['http', 'h2'],
  ['httpupgrade', 'ws'],
  ['splithttp', 'xhttp'],
])

// The browsers mihomo can imitate. Links default to chrome, and for a name outside this list
// mihomo would silently fall back to its own TLS hello, which REALITY cannot use. Only "unsafe"
// asks for that hello.
const browsers =
  /^(chrome|firefox|safari|ios|android|edge|360|qq|random|randomized|chrome120|firefox120|safari16)$/

function vless(link: string): ClashNode {
  // The base64 can hold settings and a name too, with more of them behind it.
  const [, encoded, rest = ''] = link.match(shadowrocketPattern) ?? []
  let url: URL
  let outer: URL
  try {
    url = new URL(
      encoded ? `vless://${new TextDecoder().decode(bytes(encoded))}` : link,
    )
    outer = encoded ? new URL(`vless://outer${rest}`) : url
  } catch {
    throw new Error('无法解析 vless:// 链接。')
  }
  const query = standardKeys({
    ...parseQuery(url.search.slice(1)),
    ...parseQuery(outer.search.slice(1)),
  })
  const server = url.hostname.replace(/^\[|\]$/g, '')
  const port = Number(url.port)
  // Shadowrocket puts the encryption method before the ID.
  const uuid = decode(url.password || url.username)
  if (!uuid || !server || !port)
    throw new Error('vless:// 链接缺少用户 ID、服务器或端口。')

  const security = query.security || 'none'
  const type = transportNames.get(query.type) ?? (query.type || 'tcp')
  const network = type === 'tcp' && query.headerType === 'http' ? 'http' : type
  const node: ClashNode = {
    name:
      decode(outer.hash.slice(1) || url.hash.slice(1)) ||
      query.remarks ||
      `${server}:${port}`,
    type: 'vless',
    server,
    port,
    uuid,
    udp: true,
    network,
  }
  if (query.encryption && query.encryption !== 'none')
    node.encryption = query.encryption
  if (query.flow) node.flow = query.flow
  if (query.fm)
    refuseMasks(query.fm, network === 'xhttp' && query.alpn === 'h3')
  // mihomo's default is XUDP, which v2fly servers don't speak.
  if (query.packetEncoding === 'packet') node['packet-addr'] = true

  if (security === 'tls' || security === 'reality') {
    node.tls = true
    if (query.sni) node.servername = query.sni
    const browser = (query.fp ?? '').toLowerCase()
    if (browser !== 'unsafe')
      node['client-fingerprint'] = browsers.test(browser) ? browser : 'chrome'
    if (query.alpn) node.alpn = query.alpn.split(',')
    if (skipsVerify(query)) node['skip-cert-verify'] = true
    // Xray has these only for TLS; REALITY authenticates the server with its public key.
    if (security === 'tls') Object.assign(node, serverChecks(query, query.pcs))
  } else if (security !== 'none') {
    throw new Error(`暂不支持 ${security} 安全类型。`)
  }
  if (security === 'reality') {
    if (!query.pbk) throw new Error('REALITY 链接缺少公钥（pbk）。')
    // Links don't carry this flag. Xray clients offer X25519MLKEM768 by default and current
    // REALITY servers fail authentication without it, but mihomo leaves it off unless set.
    node['reality-opts'] = {
      'public-key': query.pbk,
      'short-id': query.sid ?? '',
      'support-x25519mlkem768': true,
    }
  }

  if (network === 'ws') {
    const path = query.path || '/'
    node['ws-opts'] = {
      path,
      headers: { Host: query.host || node.servername || url.hostname },
      ...(query.type === 'httpupgrade' ? httpUpgrade(path) : {}),
    }
  } else if (network === 'http') {
    node['http-opts'] = {
      path: (query.path || '/').split(','),
      ...(query.host ? { headers: { Host: query.host.split(',') } } : {}),
    }
  } else if (network === 'grpc') {
    // mihomo sends a name that starts with "/" as the whole path. For an empty one it would ask
    // for "GunService", while Xray asks for a service without a name.
    const [service] = (query.serviceName || '//Tun').split('|')
    node['grpc-opts'] = { 'grpc-service-name': service }
  } else if (network === 'h2') {
    node['h2-opts'] = {
      path: query.path || '/',
      host: (query.host || query.sni || url.hostname).split(','),
    }
  } else if (network === 'xhttp') {
    node['xhttp-opts'] = xhttp(query)
  } else if (network !== 'tcp') {
    throw new Error(`暂不支持 ${network} 传输方式。`)
  } else if (query.headerType && query.headerType !== 'none') {
    throw new Error(`暂不支持 TCP 的 ${query.headerType} 伪装。`)
  }
  return node
}

// Xray's finalmask wraps the whole connection, which mihomo cannot do. The server insists on it,
// except for the two masks that only reshape what the client sends.
function refuseMasks(fm: string, quic: boolean) {
  let mask: { type: string } | undefined
  try {
    const { tcp = [], udp = [] } = JSON.parse(fm)
    mask = (quic ? udp : tcp).find(
      ({ type }: { type: string }) => type !== 'fragment' && type !== 'noise',
    )
  } catch {
    throw new Error('无法解析 finalmask（fm）参数。')
  }
  if (mask) throw new Error(`暂不支持 finalmask 的 ${mask.type} 伪装。`)
}

// Over HTTPUpgrade, ?ed= only means not waiting for the reply. mihomo would move the first bytes
// into a header, as it does for WebSocket, where Xray's HTTPUpgrade server never looks.
function httpUpgrade(path: string) {
  const plain = path.replace(/([?&])ed=\d*&?/, '$1').replace(/[?&]$/, '')
  return {
    path: plain,
    'v2ray-http-upgrade': true,
    'v2ray-http-upgrade-fast-open': plain !== path,
  }
}

// Xray carries the less common XHTTP settings as JSON in `extra`, under its own key names.
function xhttp(query: Record<string, string>) {
  let extra: Record<string, unknown> = {}
  if (query.extra) {
    try {
      extra = JSON.parse(query.extra) ?? {}
    } catch {
      throw new Error('无法解析 xhttp 的 extra 参数。')
    }
  }
  // A separate download route is a second outbound; importing only the upload half would not connect.
  if (extra.downloadSettings)
    throw new Error('暂不支持 xhttp 的上下行分离（downloadSettings）。')
  const given = Object.entries(extra).filter(([, value]) => value !== '')
  extra = { ...xhttpDefaults(extra), ...Object.fromEntries(given) }
  const mode = query.mode || extra.mode
  const options: Record<string, unknown> = { path: query.path || '/' }
  if (query.host) options.host = query.host
  if (mode && mode !== 'auto') options.mode = mode
  for (const [from, to] of xhttpExtraKeys)
    if (extra[from] !== undefined) options[to] = extra[from]
  const reuse = extra.xmux as Record<string, unknown> | undefined
  if (reuse)
    options['reuse-settings'] = Object.fromEntries(
      xhttpReuseKeys
        .filter(([from]) => reuse[from] !== undefined)
        .map(([from, to]) => [to, reuse[from]]),
    )
  return options
}

// Xray fills these in on both sides, so links leave them out. mihomo takes an empty name as it is.
function xhttpDefaults(extra: Record<string, unknown>) {
  return {
    ...(extra.xPaddingObfsMode
      ? {
          xPaddingKey: 'x_padding',
          xPaddingHeader: 'X-Padding',
          xPaddingPlacement: 'queryInHeader',
          xPaddingMethod: 'repeat-x',
        }
      : {}),
    ...(extra.uplinkDataPlacement === 'header'
      ? { uplinkDataKey: 'X-Data' }
      : {}),
    ...(extra.uplinkDataPlacement === 'cookie'
      ? { uplinkDataKey: 'x_data' }
      : {}),
  }
}

const xhttpExtraKeys = [
  ['headers', 'headers'],
  ['noGRPCHeader', 'no-grpc-header'],
  ['xPaddingBytes', 'x-padding-bytes'],
  ['scMaxEachPostBytes', 'sc-max-each-post-bytes'],
  ['scMinPostsIntervalMs', 'sc-min-posts-interval-ms'],
  // The server insists on the settings below, so a node without them never connects.
  ['xPaddingObfsMode', 'x-padding-obfs-mode'],
  ['xPaddingKey', 'x-padding-key'],
  ['xPaddingHeader', 'x-padding-header'],
  ['xPaddingPlacement', 'x-padding-placement'],
  ['xPaddingMethod', 'x-padding-method'],
  ['uplinkHTTPMethod', 'uplink-http-method'],
  // Xray renamed session* to sessionID*; the newer name wins.
  ['sessionPlacement', 'session-placement'],
  ['sessionIDPlacement', 'session-placement'],
  ['sessionKey', 'session-key'],
  ['sessionIDKey', 'session-key'],
  ['sessionIDTable', 'session-table'],
  ['sessionIDLength', 'session-length'],
  ['seqPlacement', 'seq-placement'],
  ['seqKey', 'seq-key'],
  ['uplinkDataPlacement', 'uplink-data-placement'],
  ['uplinkDataKey', 'uplink-data-key'],
  ['uplinkChunkSize', 'uplink-chunk-size'],
]
const xhttpReuseKeys = [
  ['maxConcurrency', 'max-concurrency'],
  ['maxConnections', 'max-connections'],
  ['cMaxReuseTimes', 'c-max-reuse-times'],
  ['hMaxRequestTimes', 'h-max-request-times'],
  ['hMaxReusableSecs', 'h-max-reusable-secs'],
  ['hKeepAlivePeriod', 'h-keep-alive-period'],
]

// Shadowrocket has keys of its own, which only fill in for the standard ones.
function standardKeys(query: Record<string, string>) {
  const result: Record<string, string> = { ...query }
  const { obfs } = query
  if (!query.type && obfs) {
    result.type = obfs === 'websocket' ? 'ws' : obfs === 'none' ? 'tcp' : obfs
    if (obfs === 'http')
      Object.assign(result, { type: 'tcp', headerType: 'http' })
  }
  if (!query.security && isTrue(query.tls))
    result.security = query.pbk ? 'reality' : 'tls'
  result.sni ||= query.peer
  result.pcs ||= query.hpkp
  if (query.xtls === '2') result.flow ||= 'xtls-rprx-vision'
  if (query.obfsParam) result.host ||= obfsHost(query.obfsParam)
  if (result.type === 'grpc') result.serviceName ||= query.path
  return result
}

// The bare host, or headers as JSON.
function obfsHost(value: string): string {
  try {
    return JSON.parse(value).Host ?? ''
  } catch {
    return value
  }
}

function hysteria2(link: string): ClashNode {
  const match = link.match(hysteria2Pattern)
  if (!match) throw new Error('无法解析 hysteria2:// 链接。')
  const [, auth = '', host, portSpec = '443', rawQuery = '', rawName = ''] =
    match
  const query = parseQuery(rawQuery)
  const server = host.replace(/^\[|\]$/g, '')
  const port = Number(portSpec.split(/[,-]/)[0])
  const password = decode(auth)
  if (!password) throw new Error('hysteria2:// 链接缺少认证密码。')

  const node: ClashNode = {
    name: decode(rawName) || `${server}:${port}`,
    type: 'hysteria2',
    server,
    port,
    password,
    udp: true,
  }
  const ports = query.mport || (/[,-]/.test(portSpec) ? portSpec : '')
  if (ports) node.ports = ports
  // Shadowrocket names the SNI "peer".
  if (query.sni || query.peer) node.sni = query.sni || query.peer
  if (skipsVerify(query)) node['skip-cert-verify'] = true
  if (query.obfs && query.obfs !== 'none') {
    node.obfs = query.obfs
    const obfsPassword = query['obfs-password'] || query.obfsParam
    if (obfsPassword) node['obfs-password'] = obfsPassword
    if (query.minPacketSize)
      node['obfs-min-packet-size'] = Number(query.minPacketSize)
    if (query.maxPacketSize)
      node['obfs-max-packet-size'] = Number(query.maxPacketSize)
  }
  Object.assign(
    node,
    serverChecks(query, query.pinSHA256 || query.hpkp || query.fingerprint),
  )
  if (query.alpn) node.alpn = query.alpn.split(',')
  return node
}

function isTrue(value: string | undefined) {
  return /^(1|true)$/i.test(value ?? '')
}

function skipsVerify(query: Record<string, string>) {
  return isTrue(query.insecure ?? query.allowInsecure ?? query.allow_insecure)
}

// Certificate pin, certificate name and ECH, which both protocols share.
function serverChecks(query: Record<string, string>, pin: string | undefined) {
  const options: Record<string, unknown> = {}
  if (pin) options.fingerprint = sha256Hex(only(pin, '证书指纹'))
  if (query.vcn) options['name-cert-verify'] = only(query.vcn, '证书域名')
  // Either the ECH config itself, or "name+https://dns" to look it up; mihomo uses its own DNS.
  if (query.ech?.includes('://')) {
    const name = query.ech.includes('+') ? query.ech.split('+')[0] : ''
    options['ech-opts'] = {
      enable: true,
      ...(name ? { 'query-server-name': name } : {}),
    }
  } else if (query.ech) {
    options['ech-opts'] = { enable: true, config: query.ech }
  }
  return options
}

// Links may list several accepted values where mihomo takes one.
function only(list: string, label: string): string {
  const values = list.split(',').filter((value) => value.trim())
  if (values.length !== 1) throw new Error(`暂不支持指定多个${label}。`)
  return values[0].trim()
}

// Generators write a SHA-256 as hex, with ":" or "-" between bytes, or as base64. mihomo reads
// hex only, and for VLESS reports anything else when connecting instead of when loading.
function sha256Hex(value: string): string {
  const hex = value.replace(/[:-]/g, '').toLowerCase()
  if (/^[\da-f]{64}$/.test(hex)) return hex
  if (/^[\w+/-]{43}=?$/.test(value))
    return Array.from(bytes(value), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
  throw new Error('证书指纹不是有效的 SHA-256 值。')
}

function bytes(base64: string) {
  return Uint8Array.from(
    atob(base64.replace(/-/g, '+').replace(/_/g, '/')),
    (char) => char.charCodeAt(0),
  )
}

// URLSearchParams decodes "+" as a space, which would corrupt base64 values. Only the JSON in
// `extra` and `fm` needs it: panels that form-encode the query write its spaces that way.
function parseQuery(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const part of raw.split('&')) {
    if (!part) continue
    const index = part.indexOf('=')
    const key = decode(index < 0 ? part : part.slice(0, index))
    const value = index < 0 ? '' : part.slice(index + 1)
    result[key] ||= decode(
      /^(extra|fm)$/.test(key) ? value.replace(/\+/g, ' ') : value,
    )
  }
  return result
}

// Run by run, so that a bare "%" or bytes in another encoding leave the rest readable.
function decode(value: string): string {
  return value.replace(/(?:%[\da-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}
