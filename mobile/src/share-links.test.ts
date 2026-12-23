import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

import {
  nodesToYaml,
  parseNodes,
  runtimeConfig,
  groupNodes,
  type Source,
} from './profile'
import { mergeLinks, parseShareLinks } from './share-links'

const reality =
  'vless://00000000-0000-4000-8000-000000000001@203.0.113.7:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.org&fp=chrome&pbk=test-Public_key&sid=0123456789abcdef&type=tcp&headerType=none&spx=%2F#%E8%8A%82%E7%82%B9-Reality'

const plain =
  'vless://00000000-0000-4000-8000-000000000001@node.example.net:443'

describe('share link import', () => {
  it('maps a VLESS REALITY link to the outbound a Clash subscription would provide', () => {
    const yaml = nodesToYaml(parseShareLinks(reality).nodes)
    expect(parseNodes(yaml)).toEqual([
      {
        name: '节点-Reality',
        type: 'vless',
        server: '203.0.113.7',
        port: 443,
        uuid: '00000000-0000-4000-8000-000000000001',
        udp: true,
        network: 'tcp',
        flow: 'xtls-rprx-vision',
        tls: true,
        servername: 'www.example.org',
        'client-fingerprint': 'chrome',
        'reality-opts': {
          'public-key': 'test-Public_key',
          'short-id': '0123456789abcdef',
          'support-x25519mlkem768': true,
        },
      },
    ])
    const source: Source = {
      id: 'standalone',
      kind: 'standalone',
      name: '',
      yaml,
    }
    const runtime = load(
      runtimeConfig(groupNodes([source]), 'standalone:节点-Reality', {
        rules: [],
        chinaLists: true,
      }),
    ) as { proxies: unknown }
    expect(runtime.proxies).toEqual(
      parseNodes(yaml).map((node) => ({
        ...node,
        name: `standalone:${node.name}`,
      })),
    )
  })

  it('reads the links Shadowrocket shares, with base64 addresses and its own keys', () => {
    const address = (id: number, server: string) =>
      btoa(
        `none:00000000-0000-4000-8000-00000000000${id}@${server}:443`,
      ).replace(/=+$/, '')
    const { nodes } = parseShareLinks(
      `vless://${address(2, '203.0.113.8')}?remarks=SR%20Reality&tls=1&peer=www.example.org&udp=1&xtls=2&pbk=test-Public_key&sid=ab12cd ` +
        `vless://${address(3, 'cdn.example.net')}?remarks=SR%20WS&obfs=websocket&obfsParam=cdn.example.net&path=/ray&tls=1&peer=cdn.example.net ` +
        'hy2://fixture@example.net:443?peer=example.net#SR Hy2',
    )
    expect(nodes).toEqual([
      {
        name: 'SR Reality',
        type: 'vless',
        server: '203.0.113.8',
        port: 443,
        uuid: '00000000-0000-4000-8000-000000000002',
        udp: true,
        network: 'tcp',
        flow: 'xtls-rprx-vision',
        tls: true,
        servername: 'www.example.org',
        'client-fingerprint': 'chrome',
        'reality-opts': {
          'public-key': 'test-Public_key',
          'short-id': 'ab12cd',
          'support-x25519mlkem768': true,
        },
      },
      {
        name: 'SR WS',
        type: 'vless',
        server: 'cdn.example.net',
        port: 443,
        uuid: '00000000-0000-4000-8000-000000000003',
        udp: true,
        network: 'ws',
        tls: true,
        servername: 'cdn.example.net',
        'client-fingerprint': 'chrome',
        'ws-opts': { path: '/ray', headers: { Host: 'cdn.example.net' } },
      },
      {
        name: 'SR Hy2',
        type: 'hysteria2',
        server: 'example.net',
        port: 443,
        password: 'fixture',
        udp: true,
        sni: 'example.net',
      },
    ])
  })

  it.each([
    // Shadowrocket's keys only fill in for the standard ones, which other clients also write
    // behind a base64 address.
    [
      'security=tls&type=ws&host=a.test&path=%2Fa&sni=b.test',
      {
        network: 'ws',
        servername: 'b.test',
        'ws-opts': { path: '/a', headers: { Host: 'a.test' } },
      },
    ],
    [
      'obfs=websocket&path=/a&obfsParam=%7B%22Host%22%3A%22a.test%22%7D',
      { 'ws-opts': { path: '/a', headers: { Host: 'a.test' } } },
    ],
    [
      'obfs=http&path=/a&obfsParam=a.test',
      {
        network: 'http',
        'http-opts': { path: ['/a'], headers: { Host: ['a.test'] } },
      },
    ],
  ])('maps %s on a plain or base64 address', (query, expected) => {
    const address = plain.slice('vless://'.length)
    const [first, ...others] = query.split('&')
    for (const link of [
      `${plain}?${query}`,
      `vless://none:${address}?${query}`,
      `vless://${btoa(address)}?${query}`,
      `vless://${btoa(`${address}?${query}`)}`,
      `vless://${btoa(`${address}?${first}`)}?${others.join('&')}`,
    ])
      expect(parseShareLinks(link).nodes[0]).toMatchObject(expected)
  })

  it('maps Hysteria2 port hopping, obfuscation and TLS options', () => {
    expect(
      parseShareLinks(
        'hy2://fixture%2Bpass@example.net:8443,9000-9100/?sni=example.net&insecure=1&obfs=salamander&obfs-password=fixture-obfs#Hy2',
      ).nodes,
    ).toEqual([
      {
        name: 'Hy2',
        type: 'hysteria2',
        server: 'example.net',
        port: 8443,
        password: 'fixture+pass',
        udp: true,
        ports: '8443,9000-9100',
        sni: 'example.net',
        'skip-cert-verify': true,
        obfs: 'salamander',
        'obfs-password': 'fixture-obfs',
      },
    ])
  })

  it.each([
    ['insecure=true', { 'skip-cert-verify': true }],
    [
      `allowInsecure=1&fingerprint=${'ab'.repeat(32)}`,
      { 'skip-cert-verify': true, fingerprint: 'ab'.repeat(32) },
    ],
    [
      `pinSHA256=${'ab'.repeat(32)}&pinSHA256=`,
      { fingerprint: 'ab'.repeat(32) },
    ],
    [
      'obfs=gecko&obfs-password=x&minPacketSize=600&maxPacketSize=1100',
      { 'obfs-min-packet-size': 600, 'obfs-max-packet-size': 1100 },
    ],
    [
      `pinSHA256=${Array(32).fill('AB').join('-')}`,
      { fingerprint: 'ab'.repeat(32) },
    ],
    [
      'ech=AEX%2BDQBB&vcn=a.test',
      {
        'ech-opts': { enable: true, config: 'AEX+DQBB' },
        'name-cert-verify': 'a.test',
      },
    ],
  ])('maps hysteria2 %s', (query, expected) => {
    expect(
      parseShareLinks(`hy2://us@er:pass@node.example.net?${query}`).nodes[0],
    ).toMatchObject({
      server: 'node.example.net',
      password: 'us@er:pass',
      ...expected,
    })
  })

  it.each([
    [`${plain}?security=tls&pcs=${'ab'.repeat(32)},${'cd'.repeat(32)}`, '指纹'],
    [`${plain}?security=tls&pcs=abcd`, '指纹'],
    [`${plain}?security=tls&vcn=a.test,b.test`, '证书域名'],
    [
      `${plain}?fm=${encodeURIComponent('{"tcp":[{"type":"sudoku"}]}')}`,
      'sudoku',
    ],
  ])('refuses %s instead of dropping a setting', (link, message) => {
    expect(() => parseShareLinks(link)).toThrow(message)
  })

  it('splits pasted links, keeps spaced names and skips schemes it cannot map', () => {
    const { nodes, skipped } = parseShareLinks(
      `${reality}${reality} vmess://eyJhZGQiOiJleGFtcGxlLmNvbSJ9 hy2://fixture@example.net:443#Tokyo Hy2 `,
    )
    expect(nodes.map((node) => node.name)).toEqual([
      '节点-Reality',
      '节点-Reality 2',
      'Tokyo Hy2',
    ])
    expect(skipped).toEqual(['vmess:// 链接'])
    expect(
      mergeLinks(
        nodes,
        parseShareLinks(reality.replace('sid=0123456789abcdef', 'sid=ab'))
          .nodes,
      ).map((node) => [
        node.name,
        (node['reality-opts'] as { 'short-id'?: string })?.['short-id'],
      ]),
    ).toEqual([
      ['节点-Reality', 'ab'],
      ['节点-Reality 2', '0123456789abcdef'],
      ['Tokyo Hy2', undefined],
    ])
    expect(() =>
      parseShareLinks('vmess://eyJhZGQiOiJleGFtcGxlLmNvbSJ9'),
    ).toThrow('vmess://')
    expect(() =>
      parseShareLinks(reality.replace('type=tcp', 'type=kcp')),
    ).toThrow('kcp')
  })

  it.each([
    // Transports go by several names: "http" is HTTP/2, or a disguise when it is a TCP header.
    ['type=raw', { network: 'tcp' }],
    ['type=splithttp&path=%2Fa', { network: 'xhttp' }],
    [
      'type=http&host=a.test&path=%2Fa',
      { network: 'h2', 'h2-opts': { path: '/a', host: ['a.test'] } },
    ],
    [
      'type=tcp&headerType=http&host=a.test,b.test&path=%2Fa',
      {
        network: 'http',
        'http-opts': {
          path: ['/a'],
          headers: { Host: ['a.test', 'b.test'] },
        },
      },
    ],
    [
      'type=httpupgrade&host=a.test&path=%2Fa%3Fed%3D2560',
      {
        network: 'ws',
        'ws-opts': {
          path: '/a',
          headers: { Host: 'a.test' },
          'v2ray-http-upgrade': true,
          'v2ray-http-upgrade-fast-open': true,
        },
      },
    ],
    // Without a host the server expects the SNI, then the address; mihomo would make one up.
    ['type=ws', { 'ws-opts': { headers: { Host: 'node.example.net' } } }],
    [
      'type=ws&security=tls&sni=a.test',
      { 'ws-opts': { headers: { Host: 'a.test' } } },
    ],
    // mihomo leaves uTLS out for an unknown name, and REALITY can't connect without it.
    ['security=tls&fp=Firefox', { 'client-fingerprint': 'firefox' }],
    ['security=tls&fp=randomizednoalpn', { 'client-fingerprint': 'chrome' }],
    // Only changes what the client sends, so the node works without it.
    [
      `fm=${encodeURIComponent('{"tcp":[{"type":"fragment"}]}')}`,
      { network: 'tcp' },
    ],
    [
      `fm=${encodeURIComponent('{"udp":[{"type":"salamander"}]}')}`,
      { network: 'tcp' },
    ],
    ['packetEncoding=packet', { 'packet-addr': true }],
    ['security=tls&allowInsecure=true', { 'skip-cert-verify': true }],
    [
      `security=tls&pcs=${encodeURIComponent(btoa('a'.repeat(32)))}&vcn=a.test`,
      { fingerprint: '61'.repeat(32), 'name-cert-verify': 'a.test' },
    ],
    [
      'security=tls&ech=AEX%2BDQBB',
      { 'ech-opts': { enable: true, config: 'AEX+DQBB' } },
    ],
    [
      'security=tls&ech=a.test%2Bhttps%3A%2F%2Fdns.example.net%2Fdns-query',
      { 'ech-opts': { enable: true, 'query-server-name': 'a.test' } },
    ],
    // 3x-ui leaves the name empty by default and shares the server's "tun|multi" pair as is.
    ['type=grpc', { 'grpc-opts': { 'grpc-service-name': '//Tun' } }],
    [
      'type=grpc&serviceName=%2Fa%2Ftun%7Cmulti',
      { 'grpc-opts': { 'grpc-service-name': '/a/tun' } },
    ],
  ])('maps vless %s', (query, expected) => {
    expect(parseShareLinks(`${plain}?${query}`).nodes[0]).toMatchObject(
      expected,
    )
  })

  it('verifies the server when a link says so, whatever its other names for it say', () => {
    for (const link of [
      'hy2://fixture@node.example.net?insecure=0&allowInsecure=1',
      `${plain}?security=tls&insecure=0&allowInsecure=1`,
    ])
      expect(parseShareLinks(link).nodes[0]).not.toHaveProperty(
        'skip-cert-verify',
      )
  })

  it('keeps readable names that contain a bare percent sign', () => {
    const names = parseShareLinks(
      `${plain}#100% 节点 ${plain}#%E8%8A%82%E7%82%B9%20100%`,
    ).nodes.map((node) => node.name)
    expect(names).toEqual(['100% 节点', '节点 100%'])
  })

  it('imports the other links of a paste when one is unsupported', () => {
    const { nodes, skipped } = parseShareLinks(
      `${plain}?type=kcp#KCP ${plain}#TCP`,
    )
    expect(nodes.map((node) => node.name)).toEqual(['TCP'])
    expect(skipped).toEqual(['vless:// 链接（暂不支持 kcp 传输方式）'])
  })

  it('maps XHTTP path, host, mode and extra settings', () => {
    const extra = encodeURIComponent(
      JSON.stringify({
        xPaddingBytes: '100-1000',
        noGRPCHeader: true,
        headers: { 'User-Agent': 'Test Agent' },
        sessionIDPlacement: 'header',
        sessionKey: 'X-Session',
        uplinkHTTPMethod: 'PUT',
        xPaddingObfsMode: true,
        uplinkDataPlacement: 'header',
        uplinkDataKey: '',
        xmux: { maxConcurrency: '16-32', hKeepAlivePeriod: 30 },
      }),
      // Marzban and 3x-ui form-encode the query, so spaces arrive as "+".
    ).replaceAll('%20', '+')
    const link = reality
      .replace('flow=xtls-rprx-vision&', '')
      .replace(
        'type=tcp&headerType=none',
        `type=xhttp&path=%2Fup&host=cdn.example.org&mode=auto&extra=${extra}`,
      )
    expect(parseShareLinks(link).nodes[0]).toMatchObject({
      network: 'xhttp',
      'xhttp-opts': {
        path: '/up',
        host: 'cdn.example.org',
        'x-padding-bytes': '100-1000',
        'no-grpc-header': true,
        headers: { 'User-Agent': 'Test Agent' },
        'session-placement': 'header',
        'session-key': 'X-Session',
        'uplink-http-method': 'PUT',
        // Xray's own defaults, which its links leave out and mihomo doesn't know.
        'x-padding-key': 'x_padding',
        'x-padding-placement': 'queryInHeader',
        'x-padding-method': 'repeat-x',
        'uplink-data-key': 'X-Data',
        'reuse-settings': {
          'max-concurrency': '16-32',
          'h-keep-alive-period': 30,
        },
      },
    })
    expect(parseShareLinks(link).nodes[0]['xhttp-opts']).not.toHaveProperty(
      'mode',
    )
    expect(() =>
      parseShareLinks(
        link.replace(extra, encodeURIComponent('{"downloadSettings":{}}')),
      ),
    ).toThrow('downloadSettings')
  })
})
