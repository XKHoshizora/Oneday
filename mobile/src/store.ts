import type { AppState, callNative } from './bridge'
import {
  type ClashNode,
  type Group,
  groupNodes,
  legacySelection,
  nodeId,
  nodesToYaml,
  normalizeProfile,
  orderedNodes,
  probeConfig,
  runtimeConfig,
  type Source,
  standaloneName,
  uniqueName,
} from './profile'
import { type CustomRule, normalizeRouting } from './routing'
import { mergeLinks, parseShareLinks } from './share-links'

export type Saved = {
  sources: Source[]
  selected?: string
  rules: CustomRule[]
  // Derived from `sources`.
  groups: Group[]
  routingData?: string
}

export type Store = ReturnType<typeof createStore>

const standalone = 'standalone'

// The node list, the exceptions and the tunnel's file describe one state. Edits run one at a time, each on
// the outcome of the one before it, so nothing that waits, such as a download, can write back an old copy.
export function createStore(native: typeof callNative) {
  let saved: Saved | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<() => void>()

  function set(next: Saved) {
    saved = next
    for (const listener of listeners) listener()
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }

  // Empty when there is no node to run.
  function runtime({ groups, selected, rules, routingData }: Saved) {
    if (selected === undefined) return {}
    const routing = { rules, chinaLists: Boolean(routingData) }
    return { configuration: runtimeConfig(groups, selected, routing) }
  }

  // Also the status poll. Until the saved state has been read, edits are refused rather than replace it.
  async function load(): Promise<AppState> {
    const state = await native<AppState>('getState')
    if (!saved)
      await enqueue(async () => {
        if (saved) return
        const profile = normalizeProfile(state.profile) ?? { sources: [] }
        const initial = complete({
          sources: profile.sources,
          selected: profile.selected ?? legacySelection(profile),
          rules: normalizeRouting(state.routing).rules,
          groups: groupNodes(profile.sources),
          routingData: state.routingData,
        })
        set(initial)
        // An update can change what is generated from the same saved state.
        if (state.status === 'connecting' || state.status === 'disconnecting')
          return
        const file = runtime(initial)
        if (file.configuration) await native('applyConfiguration', file)
      })
    return state
  }

  function change(edit: (saved: Saved) => Saved): Promise<void> {
    return enqueue(async () => {
      if (!saved) throw new Error('还没有读取到已保存的节点，请稍后再试。')
      const before = saved
      const edited = edit(before)
      if (edited === before) return
      const next = complete(
        edited.sources === before.sources
          ? edited
          : { ...edited, groups: groupNodes(edited.sources) },
      )
      set(next)
      try {
        if (next.rules !== before.rules)
          await native('saveRouting', {
            routing: { rules: next.rules },
            ...runtime(next),
          })
        else if (next.sources.length === 0) await native('deleteProfile')
        else
          await native('saveProfile', {
            profile: { sources: next.sources, selected: next.selected },
            ...runtime(next),
          })
      } catch (failure) {
        set(before)
        throw failure
      }
    })
  }

  function connect(): Promise<void> {
    return enqueue(async () => {
      const file = saved && runtime(saved)
      if (file?.configuration) await native('connect', file)
    })
  }

  // Returns the source without the nodes the core refuses, and their names.
  async function usable(source: Source): Promise<Source> {
    const skipped: string[] = []
    const nodes = orderedNodes(source)
    let reason = ''
    while (skipped.length < nodes.length) {
      const next = skipped.length ? { ...source, skipped } : source
      const [group] = groupNodes([next])
      const { error } = await native<{ error?: string }>('checkNodes', {
        configuration: probeConfig([group]),
      })
      if (!error) return next
      reason = error
      const refused =
        group.nodes[Number(error.match(/proxy (\d+): /)?.[1] ?? -1)] ??
        group.nodes.find(({ id }) => error.includes(`proxy [${id}]`))
      if (!refused) break
      const unsupported = error.includes('unsupport proxy type')
      for (const { node } of group.nodes)
        if (
          node === refused.node ||
          (unsupported && node.type === refused.node.type)
        )
          skipped.push(node.name)
    }
    throw new Error(
      `没有可用的节点：${reason.replace(/^.*parse config: (proxy \d+: )?/, '')}`,
    )
  }

  // `id` updates that subscription; a new link is added, or updates the one with the same address.
  async function subscribe(url: string, id?: string): Promise<string[]> {
    const { content } = await native<{ content: string }>('fetchSubscription', {
      url,
    })
    const { skipped } = await usable({
      id: id ?? 'new',
      kind: 'subscription',
      name: '',
      yaml: content,
    })
    await change((current) => {
      const { sources } = current
      const known = sources.find((source) =>
        id ? source.id === id : source.url === url,
      )
      // Deleted while it was downloading.
      if (id && !known) return current
      const names = new Set(sources.map((source) => source.name))
      return {
        ...current,
        sources: known
          ? sources.map((source) =>
              source === known ? { ...source, yaml: content, skipped } : source,
            )
          : [
              ...sources,
              {
                id: `subscription-${Date.now()}`,
                kind: 'subscription',
                name: names.has('我的订阅')
                  ? uniqueName('订阅', names.add('订阅'))
                  : '我的订阅',
                url,
                yaml: content,
                skipped,
              },
            ],
      }
    })
    return skipped ?? []
  }

  async function addFile(name: string, yaml: string): Promise<string[]> {
    const source = await usable({
      id: `file-${Date.now()}`,
      kind: 'file',
      name,
      yaml,
    })
    await change((current) => ({
      ...current,
      sources: [...current.sources, source],
    }))
    return source.skipped ?? []
  }

  async function addLinks(text: string): Promise<string[]> {
    const { nodes, skipped } = parseShareLinks(text)
    const source = await usable(standaloneSource(nodes))
    const added = orderedNodes(source)
    await change((current) => {
      const known = current.sources.find((item) => item.id === standalone)
      const next = standaloneSource(
        mergeLinks(known ? orderedNodes(known) : [], added),
      )
      return {
        ...current,
        sources: known
          ? current.sources.map((item) => (item === known ? next : item))
          : [...current.sources, next],
        selected: nodeId(standalone, added[0].name),
      }
    })
    return [
      ...skipped.map((scheme) => `${scheme} 链接`),
      ...(source.skipped ?? []),
    ]
  }

  return {
    get: () => saved,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    load,
    change,
    connect,
    addSubscription: subscribe,
    addFile,
    addLinks,
  }
}

// A selection whose node is gone falls back to the first one.
function complete(saved: Saved): Saved {
  const members = saved.groups.flatMap((group) => group.nodes)
  return members.some(({ id }) => id === saved.selected)
    ? saved
    : { ...saved, selected: members[0]?.id }
}

function standaloneSource(nodes: ClashNode[]): Source {
  return {
    id: standalone,
    kind: 'standalone',
    name: standaloneName,
    yaml: nodesToYaml(nodes),
  }
}

export function editSource(
  id: string,
  edit: (source: Source) => Source | undefined,
) {
  return (saved: Saved): Saved => {
    const sources = saved.sources.flatMap((source) =>
      source.id === id ? (edit(source) ?? []) : source,
    )
    return sources.length === saved.sources.length &&
      sources.every((source, index) => source === saved.sources[index])
      ? saved
      : { ...saved, sources }
  }
}

export function withoutNode(name: string) {
  return (source: Source): Source | undefined => {
    const nodes = orderedNodes(source).filter((node) => node.name !== name)
    return nodes.length ? standaloneSource(nodes) : undefined
  }
}
