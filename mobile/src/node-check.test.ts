import { describe, expect, it } from 'vitest'

import { classifyFailure } from './node-check'

const cases: [string, string, string][] = [
  [
    "node.example.com:443 connect error: dns resolve failed: couldn't find ip: couldn't find ip",
    'resolve',
    '解析失败',
  ],
  [
    'node.example.com:9 connect error: dial tcp 203.0.113.7:9: connect: connection refused',
    'connect',
    '拒绝连接',
  ],
  [
    '203.0.113.7:443 connect error: context deadline exceeded',
    'connect',
    '超时',
  ],
  [
    'node.example.com:443 connect error: REALITY authentication failed',
    'auth',
    '认证失败',
  ],
  [
    'node.example.com:443 connect error: remote error: tls: internal error',
    'auth',
    '握手失败',
  ],
  [
    'https://www.gstatic.com/generate_204: Head "https://www.gstatic.com/generate_204": EOF',
    'request',
    '无响应',
  ],
  [
    'https://www.gstatic.com/generate_204: Head "https://www.gstatic.com/generate_204": context deadline exceeded',
    'request',
    '无响应',
  ],
  ['something new', 'unknown', '失败'],
]

describe('classifyFailure', () => {
  it.each(cases)('classifies %s', (message, stage, short) => {
    expect(classifyFailure(message)).toMatchObject({ stage, short })
  })

  it('never calls a failure a block', () => {
    for (const [message] of cases) {
      const { title, hint } = classifyFailure(message)
      expect(title).not.toContain('封')
      expect(hint).not.toContain('封')
    }
  })

  it('shows the raw message when the cause is unknown', () => {
    expect(classifyFailure('something new').hint).toContain('something new')
  })
})
