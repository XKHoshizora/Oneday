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
  parseNodes,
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
  // Whether the tunnel's file matches `saved`, and the status in which it was last brought up to date.
  let applied = false
  let tried: string | undefined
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

  // Empty when there is no node to run, which removes the tunnel's file.
  function runtime({ groups, selected, rules, routingData }: Saved) {
    if (selected === undefined) return {}
    const routing = { rules, chinaLists: Boolean(routingData) }
    return { configuration: runtimeConfig(groups, selected, routing) }
  }

  // Also the status poll. Until the saved state has been read, edits are refused rather than replace it.
  async function load(): Promise<AppState> {
    const state = await native<AppState>('getState')
    if (!saved) set(read(state))
    return state
  }

  // An update can change what is generated from the same saved state, and older versions could leave a file
  // that names a deleted node. A tunnel that is starting or stopping can't take it, so each status it
  // settles in is another chance. After a failed edit the tunnel may run either configuration.
  async function apply(status: string): Promise<void> {
    if (applied || status === tried) return
    tried = status
    if (status === 'connecting' || status === 'disconnecting') return
    await enqueue(async () => {
      if (!saved || applied) return
      await native('applyConfiguration', runtime(saved))
      applied = true
    })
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
        applied = true
      } catch (failure) {
        set(before)
        applied = false
        tried = undefined
        throw failure
      }
    })
  }

  // `shown` is what was on screen. An edit still being saved then can have changed it since, or changed it
  // back by failing.
  function connect(shown: Saved | undefined): Promise<void> {
    return enqueue(async () => {
      if (saved?.selected !== shown?.selected || saved?.rules !== shown?.rules)
        throw new Error('节点或分流已变化，请确认后再连接。')
      if (saved) await native('connect', runtime(saved))
    })
  }

  // Leaves out the nodes the core refuses, and returns their names with the source.
  async function usable(source: Source): Promise<[Source, string[]]> {
    const refused: string[] = []
    let reason = '它们要经过的节点不在配置中。'
    for (;;) {
      const next = refused.length ? { ...source, skipped: refused } : source
      const nodes = orderedNodes(next)
      if (nodes.length === 0) break
      // Numbered, so that no name can be mistaken for a part of the core's message.
      const numbered = nodes.map((node, index) => ({
        id: String(index),
        key: '',
        node,
      }))
      const { error } = await native<{ error?: string }>('checkNodes', {
        configuration: probeConfig([{ source: next, nodes: numbered }]),
      })
      if (!error) {
        const kept = new Set(nodes.map((node) => node.name))
        const names = parseNodes(source.yaml).map((node) => node.name)
        return [next, names.filter((name) => !kept.has(name))]
      }
      const [prefix = '', index, unsupported] =
        error.match(/^.*?proxy \[?(\d+)\]?:? (unsupport proxy type)?/) ?? []
      reason = error.slice(prefix.length - (unsupported?.length ?? 0))
      const bad = nodes[Number(index)]
      if (!bad) break
      for (const node of nodes)
        if (node === bad || (unsupported && node.type === bad.type))
          refused.push(node.name)
    }
    throw new Error(`没有可用的节点：${reason}`)
  }

  // `id` updates that subscription; a new link is added, or updates the one with the same address.
  async function subscribe(
    url: string,
    id = saved?.sources.find((source) => source.url === url)?.id,
  ): Promise<string[]> {
    const { content } = await native<{ content: string }>('fetchSubscription', {
      url,
    })
    const [{ skipped }, unusable] = await usable({
      id: '',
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
    return unusable
  }

  async function addFile(name: string, yaml: string): Promise<string[]> {
    const [source, unusable] = await usable({
      id: `file-${Date.now()}`,
      kind: 'file',
      name,
      yaml,
    })
    await change((current) => ({
      ...current,
      sources: [...current.sources, source],
    }))
    return unusable
  }

  async function addLinks(text: string): Promise<string[]> {
    const { nodes, skipped } = parseShareLinks(text)
    const [source, unusable] = await usable(standaloneSource(nodes))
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
    return [...skipped.map((scheme) => `${scheme} 链接`), ...unusable]
  }

  return {
    get: () => saved,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    load,
    apply,
    change,
    connect,
    addSubscription: subscribe,
    addFile,
    addLinks,
  }
}

function read(state: AppState): Saved {
  const profile = normalizeProfile(state.profile) ?? { sources: [] }
  return complete({
    sources: profile.sources,
    selected: profile.selected ?? legacySelection(profile),
    rules: normalizeRouting(state.routing).rules,
    groups: groupNodes(profile.sources),
    routingData: state.routingData,
  })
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
