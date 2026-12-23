import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

import type { callNative } from './bridge'
import type { ClashNode } from './profile'
import { createStore, editSource, type Saved, withoutNode } from './store'

const node = (name: string, extra = '') =>
  `  - {name: ${name}, type: hysteria2, server: ${name.toLowerCase()}.example, port: 1${extra}}\n`
const yaml = (...nodes: string[]) => `proxies:\n${nodes.join('')}`
const excluded = (saved: Saved): Saved => ({
  ...saved,
  rules: [
    {
      id: 'r',
      kind: 'domain',
      value: 'example.org',
      action: 'direct',
      enabled: true,
    },
  ],
})

// Stands in for the app: keeps the files it is asked to write and answers like the core.
function fakeNative(files: Record<string, unknown> = {}) {
  const downloads = new Map<string, Promise<string>>()
  const fail = new Set<string>()
  const call = async (method: string, args: Record<string, unknown> = {}) => {
    await Promise.resolve()
    if (fail.has(method)) throw new Error(`${method} failed`)
    const proxies = args.configuration
      ? (load(args.configuration as string) as { proxies: ClashNode[] }).proxies
      : []
    if (method === 'getState')
      return {
        status: files.status ?? 'disconnected',
        profile: files.profile,
        routing: files.routing,
      }
    if (method === 'fetchSubscription')
      return { content: await downloads.get(args.url as string) }
    if (method === 'checkNodes') {
      const names = new Set(proxies.map((item) => item.name))
      for (const [index, item] of proxies.entries()) {
        const dialer = item['dialer-proxy'] as string | undefined
        if (item.type === 'nonexistent')
          return {
            error: `clash: parse config: proxy ${index}: unsupport proxy type: nonexistent`,
          }
        if (dialer && !names.has(dialer))
          return {
            error: `clash: parse config: proxy [${item.name}] dialer-proxy [${dialer}] not found`,
          }
      }
      return {}
    }
    if (method === 'deleteProfile') {
      files.profile = undefined
      files.runtime = undefined
    }
    if (method === 'saveProfile') files.profile = args.profile
    if (method === 'saveRouting') files.routing = args.routing
    if (/^(save|apply|connect)/.test(method)) files.runtime = args.configuration
    return true
  }
  return {
    files,
    fail,
    downloads,
    native: call as typeof callNative,
    runtime: () =>
      load((files.runtime as string) ?? '{}') as {
        proxies?: ClashNode[]
        'proxy-groups': { proxies: string[] }[]
        rules: string[]
      },
  }
}

async function opened(...sources: [id: string, yaml: string][]) {
  const app = fakeNative({
    profile: {
      sources: sources.map(([id, text]) => ({
        id,
        kind: 'subscription',
        name: id,
        url: `https://${id}.example/`,
        yaml: text,
      })),
    },
  })
  const store = createStore(app.native)
  await store.load()
  return { ...app, store }
}

describe('saved state', () => {
  it('rewrites the tunnel configuration with every change to the nodes', async () => {
    const { store, runtime, files } = await opened()
    await store.addLinks(
      'hysteria2://p@a.example:1#A\nhysteria2://p@b.example:1#B',
    )
    await store.change((saved) => ({ ...saved, selected: 'standalone:B' }))
    expect(files.profile).toMatchObject({ selected: 'standalone:B' })
    expect(runtime()['proxy-groups'][0].proxies).toEqual(['standalone:B'])
    await store.change(editSource('standalone', withoutNode('B')))
    expect(runtime().proxies?.map(({ name }) => name)).toEqual(['standalone:A'])
    expect(runtime()['proxy-groups'][0].proxies).toEqual(['standalone:A'])
    await store.change((saved) => ({ ...saved, sources: [] }))
    expect(files).toMatchObject({ profile: undefined, runtime: undefined })
  })

  it('keeps edits made while a subscription downloads, and does not bring a deleted one back', async () => {
    const { store, downloads } = await opened(
      ['a', yaml(node('A'))],
      ['b', yaml(node('B'))],
    )
    let finish = (_: string) => {}
    downloads.set(
      'https://a.example/',
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const update = store.addSubscription('https://a.example/', 'a')
    await store.change(editSource('b', () => undefined))
    finish(yaml(node('A'), node('C')))
    await update
    expect(store.get()?.groups.map(({ nodes }) => nodes.length)).toEqual([2])

    const again = [
      store.addSubscription('https://a.example/', 'a'),
      store.addSubscription('https://a.example/'),
    ]
    await store.change((saved) => ({ ...saved, sources: [] }))
    await Promise.all(again)
    expect(store.get()?.sources).toEqual([])
  })

  it('refuses an import until the saved nodes are read, then adds to them', async () => {
    const app = fakeNative({
      profile: {
        sources: [{ id: 'a', kind: 'file', name: 'a', yaml: yaml(node('A')) }],
      },
    })
    const store = createStore(app.native)
    app.fail.add('getState')
    await expect(store.load()).rejects.toThrow()
    await expect(store.addFile('b', yaml(node('B')))).rejects.toThrow(
      '稍后再试',
    )
    expect(app.files.profile).toMatchObject({ sources: [{ id: 'a' }] })
    app.fail.clear()
    await store.load()
    await store.addFile('b', yaml(node('B')))
    expect(store.get()?.sources).toHaveLength(2)
  })

  it('stays on the selected node when another source gains one with its name', async () => {
    const { store, downloads, runtime } = await opened(
      ['a', yaml(node('Tokyo'))],
      ['b', yaml(node('London'))],
    )
    await store.change((saved) => ({ ...saved, selected: 'b:London' }))
    downloads.set(
      'https://a.example/',
      Promise.resolve(yaml(node('Tokyo'), node('London'))),
    )
    await store.addSubscription('https://a.example/', 'a')
    expect(store.get()?.selected).toBe('b:London')
    expect(runtime()['proxy-groups'][0].proxies).toEqual(['b:London'])
  })

  it('leaves out nodes the core refuses, and keeps the old nodes when none is left', async () => {
    const { store, downloads } = await opened(['a', yaml(node('A'))])
    const bad = (name: string) =>
      `  - {name: "${name}", type: nonexistent, server: x.example, port: 1}\n`
    downloads.set(
      'https://a.example/',
      Promise.resolve(
        yaml(
          node('A'),
          bad('A]x'),
          bad('proxy 0: b'),
          node('Chained', ', dialer-proxy: "A]x"'),
          node('Grouped', ', dialer-proxy: 自动选择'),
        ),
      ),
    )
    expect(await store.addSubscription('https://a.example/', 'a')).toEqual([
      'A]x',
      'proxy 0: b',
      'Chained',
      'Grouped',
    ])
    const { groups } = store.get()!
    expect(groups[0].nodes.map(({ node }) => node.name)).toEqual(['A'])

    downloads.set('https://a.example/', Promise.resolve(yaml(bad('Bad'))))
    await expect(
      store.addSubscription('https://a.example/', 'a'),
    ).rejects.toThrow('没有可用的节点：unsupport proxy type: nonexistent')
    expect(store.get()?.groups).toBe(groups)
  })

  it('goes back to what is stored when saving fails, without losing later edits', async () => {
    const { store, fail } = await opened(['a', yaml(node('A'), node('B'))])
    fail.add('saveProfile')
    const failed = store.change((saved) => ({ ...saved, selected: 'a:B' }))
    const later = store.change(excluded)
    await expect(failed).rejects.toThrow()
    await later
    expect(store.get()).toMatchObject({ selected: 'a:A', rules: [{ id: 'r' }] })
  })

  it('connects only with the node and exceptions that were on screen', async () => {
    const { store, fail, runtime } = await opened([
      'a',
      yaml(node('A'), node('B')),
    ])
    for (const [method, edit] of [
      ['saveProfile', (saved: Saved) => ({ ...saved, selected: 'a:B' })],
      ['saveRouting', excluded],
    ] as const) {
      fail.add(method)
      store.change(edit).catch(() => {})
      await Promise.resolve()
      await expect(store.connect(store.get())).rejects.toThrow('已变化')
      fail.clear()
    }
    await store.change(excluded)
    await store.connect(store.get())
    expect(runtime().rules[0]).toBe('DOMAIN,example.org,DIRECT')
  })

  it('brings the tunnel configuration up to date once a starting tunnel settles', async () => {
    const app = fakeNative({
      profile: {
        sources: [{ id: 'a', kind: 'file', name: 'a', yaml: yaml(node('A')) }],
      },
    })
    const store = createStore(app.native)
    await store.load()
    await store.apply('connecting')
    expect(app.files.runtime).toBeUndefined()
    app.fail.add('applyConfiguration')
    await expect(store.apply('connected')).rejects.toThrow()
    app.fail.clear()
    await store.apply('connected')
    expect(app.files.runtime).toBeUndefined()
    await store.apply('disconnected')
    expect(app.runtime()['proxy-groups'][0].proxies).toEqual(['a:A'])
  })

  it('checks what the tunnel runs again after an edit it did not confirm', async () => {
    const { store, fail, files, runtime } = await opened(['a', yaml(node('A'))])
    await store.apply('connected')
    fail.add('saveRouting')
    await expect(store.change(excluded)).rejects.toThrow()
    files.runtime = undefined
    await store.apply('connected')
    expect(runtime()['proxy-groups'][0].proxies).toEqual(['a:A'])
  })

  it('removes a tunnel configuration left behind when no saved node can be used', async () => {
    const { store, files } = await opened([
      'a',
      yaml(node('A', ', dialer-proxy: Group')),
    ])
    files.runtime = 'proxies: []'
    await store.apply('disconnected')
    expect(files.runtime).toBeUndefined()
    expect(store.get()?.sources).toHaveLength(1)
  })
})
