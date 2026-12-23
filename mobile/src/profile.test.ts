import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

import {
  type ClashNode,
  groupNodes,
  legacySelection,
  moveNode,
  normalizeProfile,
  orderedNodes,
  parseNodes,
  probeConfig,
  runtimeConfig,
  type Source,
} from './profile'

const file = (id: string, yaml: string): Source => ({
  id,
  kind: 'file',
  name: id,
  yaml,
})

const fixture = `proxies:
  - name: Reality
    type: vless
    server: example.com
    port: 443
    uuid: 00000000-0000-4000-8000-000000000001
    tls: true
    flow: xtls-rprx-vision
    servername: www.example.org
    client-fingerprint: chrome
    reality-opts:
      public-key: test-public-key
      short-id: "0123456789abcdef"
  - name: Hy2
    type: hysteria2
    server: example.net
    port: 8443
    password: fixture-password
    sni: example.net
    obfs: salamander
    obfs-password: fixture-obfs
    ports: 8443-8450
    skip-cert-verify: false
`

describe('Clash subscription import', () => {
  it('preserves REALITY, Vision and Hysteria2 options through runtime generation', () => {
    const result = load(
      runtimeConfig(groupNodes([file('a', fixture)]), 'a:Hy2', {
        rules: [],
        chinaLists: true,
      }),
    ) as Record<string, unknown>
    expect(result.proxies).toEqual(
      parseNodes(fixture).map((node) => ({ ...node, name: `a:${node.name}` })),
    )
    expect(result['proxy-groups']).toEqual([
      { name: 'Oneday', type: 'select', proxies: ['a:Hy2'] },
    ])
    expect(result.rules).toContain('MATCH,Oneday')
    expect(result).not.toHaveProperty('external-controller')
  })

  it('rejects cyclic or exponentially shared YAML aliases before runtime generation', () => {
    const node = 'type: vless\n    server: example.com\n    port: 443'
    const shared = `tls: &tls {servername: example.org}\nproxies:\n  - name: A\n    ${node}\n    opts: *tls\n  - name: B\n    ${node}\n    opts: *tls\n`
    expect(parseNodes(shared).map((item) => item.opts)).toEqual([
      { servername: 'example.org' },
      { servername: 'example.org' },
    ])
    expect(() =>
      parseNodes(
        `proxies:\n  - &loop\n    name: Loop\n    ${node}\n    self: *loop\n`,
      ),
    ).toThrow('引用')
    const levels = Array.from(
      { length: 30 },
      (_, index) => `l${index + 1}: &l${index + 1} [*l${index}, *l${index}]`,
    ).join('\n')
    const bomb = `l0: &l0 [x]\n${levels}\nproxies:\n  - name: Bomb\n    ${node}\n    extra: *l30\n`
    const started = performance.now()
    expect(() => parseNodes(bomb)).toThrow('引用')
    expect(performance.now() - started).toBeLessThan(500)
    const long = `text: &text ${'x'.repeat(100_000)}\nproxies:\n  - name: Long\n    ${node}\n    extra: [${Array(100).fill('*text').join(', ')}]\n`
    expect(() => parseNodes(long)).toThrow('引用')
  })

  it('merges settings that nodes share with `<<`', () => {
    const [node] = parseNodes(
      'shared: &shared {tls: true, port: 1}\nproxies:\n  - {name: A, type: vless, server: example.com, port: 443, <<: *shared}\n',
    )
    expect(node).toMatchObject({ tls: true, port: 443 })
    expect(node).not.toHaveProperty('<<')
  })

  it('reads numbers the way the core does, and passwords the way subconverter marks them', () => {
    const yaml =
      'proxies:\n  - {name: 11, type: trojan, server: example.com, port: 443, password: !<str> 0123}\n  - {name: Chained, type: trojan, server: example.com, port: 443, password: 12345678901234567, dialer-proxy: 11}\n'
    const [{ nodes }] = groupNodes([file('a', yaml)])
    expect(nodes.map(({ node }) => [node.name, node.password])).toEqual([
      ['11', '0123'],
      ['Chained', '12345678901234567'],
    ])
  })

  it('lists nodes with only a port range, but not entries that lead to no server', () => {
    const [{ nodes }] = groupNodes([
      {
        id: 'a',
        kind: 'file',
        name: 'a',
        yaml: 'proxies:\n  - {name: Direct, type: direct}\n  - {name: Hop, type: hysteria2, server: example.com, ports: 1-9}\n',
      },
    ])
    expect(nodes.map(({ node }) => node.name)).toEqual(['Hop'])
  })

  it('migrates single-source profiles and the selection older versions saved by shown name', () => {
    const links = normalizeProfile({ name: '节点链接', yaml: fixture })
    const subscription = normalizeProfile({
      name: '我的订阅',
      yaml: fixture,
      sourceURL: 'https://example.com/sub',
      selectedNode: 'Hy2',
    })
    expect(links?.sources[0]).toMatchObject({
      kind: 'standalone',
      name: '独立节点',
    })
    expect(subscription).toMatchObject({
      selectedNode: 'Hy2',
      sources: [{ kind: 'subscription', url: 'https://example.com/sub' }],
    })
    const sources = [...links!.sources, ...subscription!.sources]
    expect(groupNodes(sources).map((group) => group.source.kind)).toEqual([
      'subscription',
      'standalone',
    ])
    expect(legacySelection({ sources, selectedNode: 'Hy2' })).toBe(
      'subscription-1:Hy2',
    )
    expect(legacySelection({ sources, selectedNode: 'Hy2 2' })).toBe(
      'standalone:Hy2',
    )
  })

  it('keeps chained and oddly named nodes apart from other sources and the core', () => {
    const chained = `proxies:
  - {name: Oneday, type: hysteria2, server: example.com, port: 1}
  - {name: DIRECT, type: hysteria2, server: example.com, port: 1, dialer-proxy: Oneday}
`
    const groups = groupNodes([file('a', chained), file('b', chained)])
    const { proxies } = load(probeConfig(groups)) as { proxies: ClashNode[] }
    expect(proxies.map((node) => [node.name, node['dialer-proxy']])).toEqual([
      ['a:Oneday', undefined],
      ['a:DIRECT', 'a:Oneday'],
      ['b:Oneday', undefined],
      ['b:DIRECT', 'b:Oneday'],
    ])
  })

  it('never sends a node around the one it connects through', () => {
    const chained = `proxies:
  - {name: A, type: hysteria2, server: example.com, port: 1, dialer-proxy: DIRECT}
  - {name: B, type: hysteria2, server: example.com, port: 1}
`
    const names = (source: Source) =>
      orderedNodes(source).map((node) => node.name)
    expect(names(file('a', chained))).toEqual(['A', 'B'])
    const named = file(
      'a',
      `${chained}  - {name: DIRECT, type: other, server: example.com, port: 1}\n`,
    )
    expect(names({ ...named, skipped: ['DIRECT'] })).toEqual(['B'])
  })

  it('tells a node apart by every node on its way', () => {
    const key = (port: number) =>
      groupNodes([
        file(
          'a',
          `proxies:
  - {name: A, type: hysteria2, server: example.com, port: 1, dialer-proxy: B}
  - {name: B, type: hysteria2, server: example.com, port: 1, dialer-proxy: C}
  - {name: C, type: hysteria2, server: example.com, port: ${port}, dialer-proxy: B}
`,
        ),
      ])[0].nodes[0].key
    expect(key(1)).toBe(key(1))
    expect(key(1)).not.toBe(key(2))
  })

  it('rejects unsupported containers and invalid selections before native connection', () => {
    expect(() => parseNodes('<html>not a subscription</html>')).toThrow()
    expect(() => parseNodes('proxy-providers: {}')).toThrow()
    expect(() =>
      runtimeConfig(groupNodes([file('a', fixture)]), 'missing', {
        rules: [],
        chinaLists: true,
      }),
    ).toThrow()
  })

  it('keeps a moved node in place when its subscription adds and drops nodes', () => {
    const moved = moveNode(file('s', fixture), 'Hy2', 'Reality')
    const names = (yaml: string) =>
      orderedNodes({ ...moved, yaml }).map((node) => node.name)
    expect(names(fixture)).toEqual(['Hy2', 'Reality'])
    const added = fixture.replace(
      'proxies:',
      'proxies:\n  - {name: New, type: hysteria2, server: example.net, port: 1}',
    )
    expect(names(added)).toEqual(['Hy2', 'Reality', 'New'])
    expect(names(added.replace(/ {2}- name: Hy2[\s\S]*$/, ''))).toEqual([
      'Reality',
      'New',
    ])
  })
})
