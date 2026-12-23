import { expect, test } from 'vitest'

import { outageText } from './outage'

const outage = { open: false, reason: 'core refused', seconds: 3 }

test('names an outage only once it lasts', () => {
  expect(outageText(undefined, 'auto')).toBeUndefined()
  expect(outageText({ ...outage, seconds: 2 }, 'strict')).toBeUndefined()
})

test('says whether traffic waits or goes around the tunnel', () => {
  expect(outageText(outage, 'auto')?.detail).toBe(
    '网络暂停中，30 秒内没恢复就先直接上网。',
  )
  expect(outageText(outage, 'strict')?.detail).toBe(
    '网络已暂停，避免流量绕过代理。',
  )
  expect(
    outageText({ ...outage, open: true, seconds: 0 }, 'auto')?.status,
  ).toBe('正在直接上网')
})
