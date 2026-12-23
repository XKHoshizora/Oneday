import { CORE_SCHEMA, dump, intCoreTag, load, mergeTag, strTag } from 'js-yaml'

import {
  type CustomRule,
  domainPolicy,
  localDomains,
  ruleLines,
} from './routing'

export type ClashNode = Record<string, unknown> & {
  name: string
  type: string
}
export type Source = {
  id: string
  kind: 'subscription' | 'file' | 'standalone'
  name: string
  url?: string
  yaml: string
  // The user's own order, by the names in `yaml`, so it outlives a subscription update.
  order?: string[]
  // Names in `yaml` that the core refuses; one of them would keep it from loading any node.
  skipped?: string[]
}
// Older versions saved `selectedNode`, the name shown at the time, instead of an id.
export type Profile = {
  sources: Source[]
  selected?: string
  selectedNode?: string
}
// Names repeat across sources, so `id` is what the selection and the core go by. `key` also covers the
// settings on the node's way, so a check never describes a node that has replaced the one it tested.
export type Member = { id: string; key: string; node: ClashNode }
export type Group = { source: Source; nodes: Member[] }

export const standaloneName = '独立节点'

// Profiles saved before node groups held one source; link imports were named 「节点链接」.
export function normalizeProfile(saved: unknown): Profile | undefined {
  if (!saved || typeof saved !== 'object') return undefined
  const value = saved as Record<string, unknown>
  if (Array.isArray(value.sources)) return value as Profile
  if (typeof value.yaml !== 'string') return undefined
  const name = typeof value.name === 'string' ? value.name : '配置'
  const url = typeof value.sourceURL === 'string' ? value.sourceURL : undefined
  const source: Source = url
    ? {
        id: 'subscription-1',
        kind: 'subscription',
        name,
        url,
        yaml: value.yaml,
      }
    : name === '节点链接'
      ? {
          id: 'standalone',
          kind: 'standalone',
          name: standaloneName,
          yaml: value.yaml,
        }
      : { id: 'file-1', kind: 'file', name, yaml: value.yaml }
  const selectedNode =
    typeof value.selectedNode === 'string' ? value.selectedNode : undefined
  return { sources: [source], selectedNode }
}

export function uniqueName(name: string, taken: Set<string>) {
  let result = name
  for (let index = 2; taken.has(result); index++) result = `${name} ${index}`
  taken.add(result)
  return result
}

// Independent nodes come last.
export function groupNodes(sources: Source[]): Group[] {
  return byKind(sources).map((source) => {
    let nodes: ClashNode[] = []
    try {
      nodes = orderedNodes(source)
    } catch {
      /* A source this version cannot read stays listed, so it can be updated or deleted. */
    }
    return {
      source,
      nodes: nodes.map((node) => {
        const id = nodeId(source.id, node.name)
        return { id, key: `${id} ${JSON.stringify(path(node, nodes))}`, node }
      }),
    }
  })
}

// A node and the ones it connects through, in turn.
function path(node: ClashNode, nodes: ClashNode[]) {
  const result = [node]
  for (;;) {
    const dialer = dialerOf(result[result.length - 1])
    const next = dialer && nodes.find((other) => other.name === dialer)
    if (!next || result.includes(next)) return result
    result.push(next)
  }
}

export function nodeId(source: string, name: string) {
  return `${source}:${name}`
}

function byKind(sources: Source[]) {
  return [...sources].sort(
    (a, b) => Number(a.kind === 'standalone') - Number(b.kind === 'standalone'),
  )
}

// Older versions told repeated names apart with a suffix, in this order.
export function legacySelection(profile: Profile): string | undefined {
  const taken = new Set<string>()
  for (const source of byKind(profile.sources)) {
    try {
      for (const { name } of parseNodes(source.yaml))
        if (uniqueName(name, taken) === profile.selectedNode)
          return nodeId(source.id, name)
    } catch {
      /* Listed without nodes by groupNodes. */
    }
  }
  return undefined
}

function dialerOf(node: ClashNode) {
  return text(node['dialer-proxy']) as string | undefined
}

// The core reads an unquoted number as text where it expects text.
function text(value: unknown) {
  return typeof value === 'number' ? String(value) : value
}

// A node can connect through another one of its source, or one of the core's own. If that one is missing,
// as proxy groups are, the core refuses the whole configuration.
function connectable(nodes: ClashNode[], builtin: string[]): ClashNode[] {
  const names = new Set([...builtin, ...nodes.map((node) => node.name)])
  const kept = nodes.filter((node) => {
    const dialer = dialerOf(node)
    return !dialer || names.has(dialer)
  })
  return kept.length === nodes.length ? nodes : connectable(kept, builtin)
}

// Entries of `proxies` that lead to no server. The VPN would show as connected while traffic goes out
// directly or nowhere.
const notNodes = new Set(['direct', 'dns', 'reject', 'rematch'])

// Nodes the saved order doesn't name, such as ones a subscription added, keep their place after it.
export function orderedNodes(source: Source): ClashNode[] {
  const skipped = new Set(source.skipped)
  const all = parseNodes(source.yaml)
  const nodes = connectable(
    all.filter((node) => !skipped.has(node.name) && !notNodes.has(node.type)),
    // In a source with a node of that name, it means the node, also when the core refuses it.
    all.some((node) => node.name === 'DIRECT') ? [] : ['DIRECT'],
  )
  if (!source.order) return nodes
  const rank = new Map(source.order.map((value, index) => [value, index]))
  const at = (node: ClashNode) => rank.get(node.name) ?? rank.size
  return nodes
    .map((node, index) => ({ node, index }))
    .sort((a, b) => at(a.node) - at(b.node) || a.index - b.index)
    .map(({ node }) => node)
}

// Moves a node to where `target` is. Either can be gone if the source changed during the drag.
export function moveNode(
  source: Source,
  name: string | undefined,
  target: string | undefined,
): Source {
  const names = orderedNodes(source).map((node) => node.name)
  const from = names.findIndex((value) => value === name)
  const to = names.findIndex((value) => value === target)
  if (from < 0 || to < 0) return source
  names.splice(to, 0, ...names.splice(from, 1))
  return { ...source, order: names }
}

export function nodesToYaml(nodes: ClashNode[]) {
  return dump({ proxies: nodes }, { noRefs: true, lineWidth: -1 })
}

// Subscriptions often share settings between nodes with `<<`, which the default schema leaves unmerged.
// subconverter writes passwords made of digits as `!<str> 123456`. Whole numbers that JavaScript would round,
// such as long passwords without quotes, stay text.
const schema = CORE_SCHEMA.withTags(
  mergeTag,
  { ...strTag, tagName: 'str' },
  {
    ...intCoreTag,
    resolve: (source, explicit, tag) => {
      const value = intCoreTag.resolve(source, explicit, tag)
      return typeof value === 'number' && !Number.isSafeInteger(value)
        ? source
        : value
    },
  },
)
// The most the app hands to the core, so longer text could never be used.
const maximumText = 4 * 1024 * 1024

export function parseNodes(yaml: string): ClashNode[] {
  let document: unknown
  try {
    document = load(yaml, { schema, maxTotalMergeKeys: 100_000 })
  } catch {
    throw new Error('配置不是有效的 Clash YAML。')
  }
  if (!document || typeof document !== 'object' || Array.isArray(document))
    throw new Error('需要 Clash/Mihomo YAML 配置。')
  const proxies = (document as Record<string, unknown>).proxies
  if (
    !Array.isArray(proxies) ||
    proxies.every((value) =>
      notNodes.has((value as ClashNode | null)?.type ?? ''),
    )
  )
    throw new Error(
      '配置中没有节点。当前原型需要包含 proxies 列表的 Clash 订阅。',
    )
  const names = new Set<string>()
  // A YAML document has no more values than characters, so copying beyond its length
  // means anchors are amplifying it.
  const budget = { left: yaml.length, text: maximumText }
  return proxies.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('节点配置不完整。')
    const node = detach(value, budget, 0, new Set()) as ClashNode
    node.name = text(node.name) as string
    if (
      typeof node.name !== 'string' ||
      !node.name ||
      typeof node.type !== 'string'
    )
      throw new Error('节点缺少有效的名称或协议。')
    if (names.has(node.name)) throw new Error('配置中存在重复的节点名称。')
    names.add(node.name)
    return node
  })
}

// Runtime serialization uses `noRefs`, which would expand shared or cyclic anchors in place.
function detach(
  value: unknown,
  budget: { left: number; text: number },
  depth: number,
  path: Set<object>,
): unknown {
  if (typeof value === 'string') budget.text -= value.length
  if (--budget.left < 0 || budget.text < 0 || depth > 16)
    throw new Error('配置中的 YAML 引用过多或嵌套过深。')
  if (value === null || typeof value !== 'object') return value
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value
  if (path.has(value)) throw new Error('配置中的 YAML 引用存在循环。')
  path.add(value)
  const copy = Array.isArray(value)
    ? value.map((item) => detach(item, budget, depth + 1, path))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          detach(item, budget, depth + 1, path),
        ]),
      )
  path.delete(value)
  return copy
}

const proxyGroup = 'Oneday'
const domesticDNS = [
  'https://223.5.5.5/dns-query',
  'https://1.12.12.12/dns-query',
]
const bootstrapDNS = ['223.5.5.5', '119.29.29.29']
const nodeServerDNS = [...domesticDNS, 'https://1.1.1.1/dns-query']
// The core asks the DNS servers of the network the phone is on.
const networkDNS = ['system']
// Private, shared, link-local, loopback and multicast ranges, and names that resolve into them,
// are reached directly unless an exception says otherwise.
const localRanges = [
  'IP-CIDR,10.0.0.0/8,DIRECT',
  'IP-CIDR,100.64.0.0/10,DIRECT',
  'IP-CIDR,127.0.0.0/8,DIRECT',
  'IP-CIDR,169.254.0.0/16,DIRECT',
  'IP-CIDR,172.16.0.0/12,DIRECT',
  'IP-CIDR,192.168.0.0/16,DIRECT',
  'IP-CIDR,224.0.0.0/4,DIRECT',
  'IP-CIDR6,::1/128,DIRECT',
  'IP-CIDR6,fc00::/7,DIRECT',
  'IP-CIDR6,fe80::/10,DIRECT',
  'IP-CIDR6,ff00::/8,DIRECT',
]

const chinaProviders = {
  'cn-domain': {
    type: 'file',
    behavior: 'domain',
    format: 'mrs',
    path: 'routing/cn-domain.mrs',
  },
  'cn-ip': {
    type: 'file',
    behavior: 'ipcidr',
    format: 'mrs',
    path: 'routing/cn-ip.mrs',
  },
}

// `chinaLists` says whether the app installed the bundled China lists. Their paths are relative to
// the core's working directory, where the app's RoutingData copies them.
export type RuntimeRouting = { rules: CustomRule[]; chinaLists: boolean }

// Outbounds are named by id: a node's own name can repeat, or match one the core defines, such as DIRECT.
function outbounds(groups: Group[]) {
  return groups.flatMap(({ nodes }) => {
    const ids = new Map(nodes.map(({ id, node }) => [node.name, id]))
    return nodes.map(({ id, node }) => {
      const dialer = ids.get(dialerOf(node) ?? '')
      return { ...node, name: id, ...(dialer && { 'dialer-proxy': dialer }) }
    })
  })
}

export function runtimeConfig(
  groups: Group[],
  selected: string,
  routing: RuntimeRouting,
): string {
  const nodes = outbounds(groups)
  if (!nodes.some((node) => node.name === selected))
    throw new Error('请选择有效节点。')
  const { chinaLists } = routing
  // Lookups outside the China list go through the selected node, so they are neither
  // tampered with on the way nor answered with addresses meant for mainland users.
  const proxiedDNS = [
    `https://1.1.1.1/dns-query#${proxyGroup}`,
    `https://8.8.8.8/dns-query#${proxyGroup}`,
  ]
  // Keep each outbound intact: REALITY, TLS and Hysteria2 extensions are core-owned.
  return dump(
    {
      mode: 'rule',
      'log-level': 'warning',
      ipv6: true,
      'allow-lan': false,
      'find-process-mode': 'off',
      'unified-delay': true,
      // Otherwise UDP that reaches a node without UDP support falls through to a direct connection.
      'x-clash-udp-unsupported': 'REJECT',
      tun: {
        enable: true,
        'auto-route': true,
        'auto-detect-interface': true,
        'dns-hijack': ['any:53'],
        mtu: 1400,
      },
      dns: {
        enable: true,
        ipv6: true,
        'enhanced-mode': 'fake-ip',
        'fake-ip-range': '198.18.0.1/16',
        'default-nameserver': bootstrapDNS,
        nameserver: proxiedDNS,
        // The first match counts, so exceptions come before the China list.
        'nameserver-policy': {
          ...Object.fromEntries(
            localDomains.map((domain) => [domain, networkDNS]),
          ),
          ...domainPolicy(routing.rules, {
            direct: networkDNS,
            proxy: proxiedDNS,
          }),
          ...(chinaLists ? { 'rule-set:cn-domain': domesticDNS } : {}),
        },
        // Node servers and direct connections resolve without the tunnel, so neither can loop.
        'proxy-server-nameserver': nodeServerDNS,
        'direct-nameserver': domesticDNS,
        'direct-nameserver-follow-policy': true,
      },
      proxies: nodes,
      'proxy-groups': [
        { name: proxyGroup, type: 'select', proxies: [selected] },
      ],
      ...(chinaLists ? { 'rule-providers': chinaProviders } : {}),
      // Exceptions first, then local networks, then the China lists; anything else uses the node.
      rules: [
        ...ruleLines(routing.rules, proxyGroup),
        ...localRanges,
        ...(chinaLists
          ? ['RULE-SET,cn-domain,DIRECT', 'RULE-SET,cn-ip,DIRECT']
          : []),
        `MATCH,${proxyGroup}`,
      ],
    },
    { noRefs: true, lineWidth: -1 },
  )
}

// Checks run outside the tunnel, so node servers resolve the way they do for the tunnel itself.
export function probeConfig(groups: Group[]): string {
  return dump(
    {
      mode: 'rule',
      'log-level': 'warning',
      ipv6: true,
      'allow-lan': false,
      'find-process-mode': 'off',
      // Without it the URL test times the dial and handshakes, not one round trip as when connected.
      'unified-delay': true,
      dns: {
        enable: true,
        ipv6: true,
        'default-nameserver': bootstrapDNS,
        nameserver: nodeServerDNS,
        'proxy-server-nameserver': nodeServerDNS,
      },
      proxies: outbounds(groups),
      rules: ['MATCH,DIRECT'],
    },
    { noRefs: true, lineWidth: -1 },
  )
}
