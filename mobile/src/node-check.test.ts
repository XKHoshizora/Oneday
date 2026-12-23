import { describe, expect, it } from 'vitest'

import { classifyFailure, liveResults } from './node-check'

const cases: [string, string, string, string][] = [
  [
    "node.example.com:443 connect error: dns resolve failed: couldn't find ip: couldn't find ip",
    'vless',
    'resolve',
    '解析失败',
  ],
  [
    'node.example.com:9 connect error: dial tcp 203.0.113.7:9: connect: connection refused',
    'vless',
    'connect',
    '拒绝连接',
  ],
  [
    '203.0.113.7:443 connect error: context deadline exceeded',
    'vless',
    'connect',
    '超时',
  ],
  [
    '203.0.113.7:443 connect error: context canceled',
    'vless',
    'connect',
    '超时',
  ],
  ['timeout: no recent network activity', 'hysteria2', 'connect', '超时'],
  [
    'Head "https://www.gstatic.com/generate_204": [readLoopPeekFailLocked: ]xhttp packet-up download bad status: 404 Not Found',
    'vless',
    'request',
    '路径不符',
  ],
  [
    'node.example.com:443 connect error: REALITY authentication failed',
    'vless',
    'auth',
    '认证失败',
  ],
  [
    'node.example.com:443 connect error: remote error: tls: internal error',
    'vless',
    'auth',
    '握手失败',
  ],
  [
    'https://www.gstatic.com/generate_204: Head "https://www.gstatic.com/generate_204": EOF',
    'vless',
    'request',
    '无响应',
  ],
  [
    'https://www.gstatic.com/generate_204: Head "https://www.gstatic.com/generate_204": context deadline exceeded',
    'vless',
    'request',
    '无响应',
  ],
  ['context deadline exceeded', 'hysteria2', 'connect', '超时'],
  ['authentication failed, status code: 404', 'hysteria2', 'auth', '认证失败'],
  [
    'CRYPTO_ERROR 0x12a (local): certificate fingerprints do not match',
    'hysteria2',
    'auth',
    '证书不符',
  ],
  [
    'CRYPTO_ERROR 0x12a (local): tls: failed to verify certificate: x509: certificate signed by unknown authority',
    'hysteria2',
    'auth',
    '握手失败',
  ],
  [
    'https://www.gstatic.com/generate_204: Head "https://www.gstatic.com/generate_204": context deadline exceeded',
    'hysteria2',
    'request',
    '无响应',
  ],
  ['something new', 'vless', 'unknown', '失败'],
]

describe('classifyFailure', () => {
  it.each(cases)('classifies %s from %s', (message, type, stage, short) => {
    expect(classifyFailure(message, type)).toMatchObject({ stage, short })
  })

  it('never calls a failure a block', () => {
    for (const [message, type] of cases) {
      const { title, hint } = classifyFailure(message, type)
      expect(title).not.toContain('封')
      expect(hint).not.toContain('封')
    }
  })

  it('shows the raw message when the cause is unknown', () => {
    expect(classifyFailure('something new', 'vless').hint).toContain(
      'something new',
    )
  })

  it('never asks for a UUID on a Hysteria2 node', () => {
    for (const [message, type] of cases)
      if (type === 'hysteria2')
        expect(classifyFailure(message, type).hint).not.toContain('UUID')
  })
})

it('drops only the unfinished checks of a session that has ended', () => {
  const results = {
    finished: { delay: 80, session: 'old' },
    ended: { running: true, session: 'old' },
    current: { running: true, session: 'new' },
    waiting: { running: true },
  }
  expect(Object.keys(liveResults(results, 'new'))).toEqual([
    'finished',
    'current',
    'waiting',
  ])
  expect(Object.keys(liveResults(results, undefined))).toEqual([
    'finished',
    'waiting',
  ])
})
