import {
  type CSSProperties,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { callNative, type AppState } from './bridge'
import { DragRow } from './DragRow'
import {
  classifyFailure,
  liveResults,
  type NodeResult,
  stages,
} from './node-check'
import { type Mode, type Outage, outageText } from './outage'
import { Power } from './Power'
import {
  type ClashNode,
  type Group,
  moveNode,
  probeConfig,
  type Source,
} from './profile'
import { Protection } from './Protection'
import { Rules } from './Rules'
import { Sheet } from './Sheet'
import { createStore, editSource, type Saved, withoutNode } from './store'
import { SwipeRow } from './SwipeRow'
import { Verse } from './Verse'

const statusText: Record<string, string> = {
  connected: '已连接',
  connecting: '正在连接',
  reasserting: '正在重连',
  disconnecting: '正在断开',
  disconnected: '未连接',
  invalid: '未连接',
}

function formatRate(bytes: number) {
  if (bytes < 1024) return `${Math.round(bytes)} B/s`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB/s`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB/s`
}

function formatDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  const clock = [Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${clock}` : clock
}

function protocolLabel(node: ClashNode) {
  return node.type === 'vless' && node['reality-opts']
    ? 'VLESS + REALITY'
    : node.type.toUpperCase()
}

const store = createStore(callNative)
const noGroups: Group[] = []
// Results show after each batch, and the app takes at most 500 nodes in one.
const testBatch = 40

const message = (failure: unknown) =>
  failure instanceof Error ? failure.message : String(failure)

const pages = ['连接与节点', '分流']

const motion = (): ScrollBehavior =>
  matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'

function nodeLabel(result: NodeResult | undefined, type: string) {
  if (!result) return null
  if (result.running) return <span className="node-check">…</span>
  if (result.skipped) return <span className="node-check">未测</span>
  if (result.delay !== undefined)
    return <span className="node-check ok">{result.delay} ms</span>
  return (
    <span className="node-check bad">
      {classifyFailure(result.failure ?? '', type).short}
    </span>
  )
}

// The core reports by node id.
function byKey(
  groups: Group[],
  results: Record<string, NodeResult> = {},
  session?: string,
) {
  return Object.fromEntries(
    groups.flatMap(({ nodes }) =>
      nodes.flatMap(({ id, key }) =>
        results[id] ? [[key, { ...results[id], session }]] : [],
      ),
    ),
  ) as Record<string, NodeResult>
}

function groupTitle(source: Source) {
  return source.kind === 'subscription' ? `订阅 · ${source.name}` : source.name
}

export function App() {
  const [state, setState] = useState<AppState>({ status: 'disconnected' })
  const saved = useSyncExternalStore(store.subscribe, store.get)
  const [url, setURL] = useState('')
  const [pending, setPending] = useState(0)
  // Only connect and disconnect spin the power button; imports also set busy.
  const [toggling, setToggling] = useState(false)
  const [error, setError] = useState('')
  // Bumped on each import so the node list replays its entrance.
  const [imports, setImports] = useState(0)
  const listRef = useRef<HTMLElement>(null)
  const [adding, setAdding] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [traffic, setTraffic] = useState({ up: 0, down: 0 })
  const [outage, setOutage] = useState<Outage>()
  // By member key, so results stay with the settings they were measured with.
  const [results, setResults] = useState<Record<string, NodeResult>>({})
  const [session, setSession] = useState<string>()
  const [now, setNow] = useState(() => Date.now())
  const [page, setPage] = useState(0)
  const pageRef = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pagerRef = useRef<HTMLElement>(null)
  const connected =
    state.status === 'connected' || state.status === 'reasserting'
  const transition =
    state.status === 'connecting' || state.status === 'disconnecting'
  const busy = pending > 0
  const locked = busy || connected || transition
  const down = connected ? outageText(outage, state.protection) : undefined
  const statusLabel =
    down?.status ?? (busy ? '请稍候' : statusText[state.status] || '未连接')
  const groups = saved?.groups ?? noGroups
  const members = groups.flatMap((group) => group.nodes)
  const selected = members.find(({ id }) => id === saved?.selected)
  const checks = liveResults(results, connected ? session : undefined)
  const checking = members.some(({ key }) => checks[key]?.running)

  useEffect(() => {
    if (!connected) return
    let active = true
    const poll = async () => {
      const next = await callNative<{
        up?: number
        down?: number
        session?: string
        checks?: Record<string, NodeResult>
        outage?: Outage
      }>('getTraffic').catch(() => ({}) as Record<string, never>)
      if (!active) return
      setTraffic({ up: next.up ?? 0, down: next.down ?? 0 })
      // A poll that got no reply says nothing about the session or an outage.
      if (next.session || next.outage) setOutage(next.outage)
      if (next.session) {
        setSession(next.session)
        const reported = byKey(
          store.get()?.groups ?? noGroups,
          next.checks,
          next.session,
        )
        setResults((current) => ({ ...current, ...reported }))
      }
      setNow(Date.now())
    }
    void poll()
    const timer = window.setInterval(poll, 1000)
    return () => {
      active = false
      window.clearInterval(timer)
      setTraffic({ up: 0, down: 0 })
      setOutage(undefined)
    }
  }, [connected])

  useEffect(() => {
    let active = true
    // The first pass also reads the saved nodes; if it fails, the next one tries again.
    const refresh = async (first = false) => {
      try {
        const next = await store.load()
        if (!active) return
        setState(next)
        store.apply(next.status).catch((failure) => {
          if (active) setError(message(failure))
        })
      } catch (failure) {
        if (active && first) setError(message(failure))
      }
    }
    const visible = () => void refresh()
    void refresh(true)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, 1500)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])

  // Plays the entrance of the list again, unless a row is held: it would vanish under the finger.
  // The rows stay mounted, as one can be collapsing.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!imports || !list || list.querySelector('.lifting')) return
    list.classList.remove('fresh')
    void list.offsetWidth
    list.classList.add('fresh')
  }, [imports])

  // WebKit keeps the old offset when the width changes, such as on rotation, instead of snapping again.
  useEffect(() => {
    const pager = pagerRef.current
    if (!pager) return
    const observer = new ResizeObserver(() => {
      pager.scrollLeft = pageRef.current * pager.clientWidth
    })
    observer.observe(pager)
    return () => observer.disconnect()
  }, [])

  // The keyboard covers the full-height page; sheets rise with it in CSS, and a field on a page is
  // scrolled above it here, as the keyboard starts to move.
  useEffect(() => {
    let covered = 0
    window.onedayKeyboard = (height, duration) => {
      const root = document.documentElement.style
      root.setProperty('--keyboard-duration', `${duration}ms`)
      // Pages give their extra room back with the keyboard, so a page scrolled into it settles with it.
      root.setProperty(
        '--keyboard-closing',
        `${height < covered ? duration : 0}ms`,
      )
      root.setProperty('--keyboard', `${height}px`)
      covered = height
      const field = document.activeElement
      if (!height || !(field instanceof HTMLInputElement)) return
      const page = field.closest('.page')
      if (!page) return
      const over =
        (field.closest('.card') ?? field).getBoundingClientRect().bottom -
        (page.getBoundingClientRect().bottom - height)
      if (over > 0) page.scrollBy({ top: over, behavior: motion() })
    }
    return () => {
      window.onedayKeyboard = undefined
    }
  }, [])

  async function testNodes(names: string[]) {
    if (transition) return
    setError('')
    const tested = groups
    const configuration = probeConfig(tested)
    const all = (ids: string[], result: NodeResult) =>
      Object.fromEntries(ids.map((id) => [id, result]))
    const settle = (settled: Record<string, NodeResult>) =>
      setResults((current) => ({
        ...current,
        ...Object.fromEntries(
          Object.entries(settled).filter(([key]) => current[key]?.running),
        ),
      }))
    const started = byKey(tested, all(names, { running: true }))
    setResults((current) => ({ ...current, ...started }))
    let rest = names
    try {
      while (rest.length > 0) {
        const batch = rest.slice(0, testBatch)
        // The app returns the results; a tunnel only says which session took the checks, and reports them later.
        const reply = await callNative<{
          results?: Record<string, NodeResult>
          session?: string
          stopped?: boolean
        }>('testNodes', { configuration, names: batch })
        if (reply.session) setSession(reply.session)
        const pending = reply.session ? { running: true } : { skipped: true }
        settle(
          byKey(
            tested,
            { ...all(batch, pending), ...reply.results },
            reply.session,
          ),
        )
        rest = rest.slice(testBatch)
        // The app stops testing when the VPN connects.
        if (reply.stopped) {
          settle(byKey(tested, all(rest, { skipped: true })))
          return
        }
      }
    } catch (failure) {
      setError(message(failure))
      const waiting = byKey(tested, all(rest, { running: true }))
      setResults((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([key, result]) => !(result.running && key in waiting),
          ),
        ),
      )
    }
  }

  function checkLine() {
    const result = selected && checks[selected.key]
    if (!result || result.skipped) return null
    const failure =
      result.failure === undefined
        ? undefined
        : classifyFailure(result.failure, selected.node.type)
    const failed = stages.findIndex((item) => item.stage === failure?.stage)
    return (
      <div className="check">
        {result.running ? (
          <p>正在检测节点…</p>
        ) : failure ? (
          <>
            <p className="bad">节点无响应 · {failure.title}</p>
            {failed >= 0 && (
              <p className="stages">
                {stages.map((item, index) => (
                  <span key={item.stage}>
                    {item.label}{' '}
                    {index < failed ? '✓' : index === failed ? '✗' : '–'}
                  </span>
                ))}
              </p>
            )}
            <p className="hint">{failure.hint}</p>
          </>
        ) : (
          <p className="ok">节点可用 · {result.delay} ms</p>
        )}
        <button
          className="text-button"
          disabled={busy || transition || result.running}
          onClick={() => void testNodes([selected.id])}
        >
          重新检测
        </button>
      </div>
    )
  }

  async function action(task: () => Promise<void>) {
    setPending((count) => count + 1)
    setError('')
    try {
      await task()
    } catch (failure) {
      setError(message(failure))
    } finally {
      setPending((count) => count - 1)
    }
  }

  // Quick edits don't hold up the rest of the page.
  async function edit(change: (saved: Saved) => Saved) {
    setError('')
    await store.change(change).catch((failure) => setError(message(failure)))
  }

  function imported(skipped: string[]) {
    setURL('')
    setAdding(false)
    setClearing(false)
    setImports((count) => count + 1)
    if (skipped.length === 0) return
    const named = skipped.slice(0, 3).join('、')
    const more = skipped.length > 3 ? ` 等 ${skipped.length} 项` : ''
    setError(`已跳过无法使用的 ${named}${more}。`)
  }

  async function importInput(input: string) {
    await action(async () =>
      imported(
        await (/^https?:\/\//i.test(input)
          ? store.addSubscription(input)
          : store.addLinks(input)),
      ),
    )
  }

  function remove(change: (saved: Saved) => Saved) {
    if (connected || transition) setError('断开连接后才能删除节点。')
    else return edit(change)
  }

  async function protect(mode: Mode) {
    setError('')
    try {
      await callNative('setProtection', { mode })
      setState((current) => ({ ...current, protection: mode }))
    } catch (failure) {
      setError(message(failure))
    }
  }

  async function toggle() {
    setToggling(true)
    await action(async () => {
      if (connected) {
        await callNative('disconnect')
        setState((current) => ({ ...current, status: 'disconnecting' }))
        return
      }
      if (!selected) return
      await store.connect(saved)
      setState((current) => ({
        ...current,
        status: 'connecting',
        lastError: undefined,
      }))
    })
    setToggling(false)
  }

  function turn(index: number) {
    const pager = pagerRef.current
    pager?.scrollTo({ left: index * pager.clientWidth, behavior: motion() })
  }

  async function dismiss() {
    if (error) return setError('')
    const shown = state.lastError
    await callNative('clearError', { error: shown })
    // Only now, as a status read before it was cleared may still have brought it back.
    setState((current) =>
      current.lastError === shown
        ? { ...current, lastError: undefined }
        : current,
    )
  }

  function openAdding(open: boolean) {
    setError('')
    setAdding(open)
  }

  // Each page carries the banner so an error is seen on the page that raised it. The sheet for
  // adding nodes covers the banner and shows the error itself.
  function banner(index: number) {
    const shown = (!adding && error) || state.lastError
    return (
      shown && (
        <div
          className="error"
          role={page === index ? 'alert' : undefined}
          inert={page !== index}
        >
          {shown}
          <button onClick={() => void dismiss()} aria-label="关闭提示">
            ×
          </button>
        </div>
      )
    )
  }

  function addForm() {
    return (
      <>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (url.trim()) void importInput(url.trim())
          }}
        >
          <label className="sr-only" htmlFor="subscription">
            订阅链接或节点链接
          </label>
          <input
            id="subscription"
            type="text"
            inputMode="url"
            placeholder="粘贴订阅或节点链接"
            value={url}
            onChange={(event) => setURL(event.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={locked}
          />
          <button className="import-button" disabled={locked || !url.trim()}>
            导入
          </button>
        </form>
        <div className="import-options">
          <button
            className="text-button"
            disabled={locked}
            onClick={() => void scan()}
          >
            扫描二维码
          </button>
          <button
            className="text-button"
            disabled={locked}
            onClick={() => fileInputRef.current?.click()}
          >
            或从文件导入 ↗
          </button>
        </div>
      </>
    )
  }

  async function scan() {
    try {
      const { text } = await callNative<{ text?: string }>('scanCode')
      if (text) await importInput(text.trim())
    } catch (failure) {
      setError(message(failure))
    }
  }

  return (
    <>
      <main
        ref={pagerRef}
        className="pager"
        onScroll={(event) => {
          const pager = event.currentTarget
          pageRef.current = Math.round(
            pager.scrollLeft / Math.max(1, pager.clientWidth),
          )
          setPage(pageRef.current)
        }}
      >
        <section className="page" aria-label={pages[0]}>
          <div className="page-body">
            <header>
              <div className="wordmark">
                <span className="sun" aria-hidden="true" />
                有朝<span className="roman">Oneday</span>
              </div>
            </header>
            <section className="connection">
              <Verse />
              <Power
                connected={connected && !down}
                pending={toggling || transition || Boolean(down)}
                disabled={
                  toggling || transition || (!connected && (busy || !selected))
                }
                rate={traffic.up + traffic.down}
                label={connected ? '断开连接' : '连接 VPN'}
                onToggle={toggle}
              />
              <div className="connection-status" role="status">
                <span
                  className={`dot ${down ? 'waiting' : connected ? 'on' : ''}`}
                />
                <span key={statusLabel} className="status-text">
                  {statusLabel}
                </span>
              </div>
              {state.tunnelAvailable === false && (
                <p className="route-label">
                  模拟器模式 · 可测试订阅
                  <br />
                  VPN 连接需在 iPhone 上验证
                </p>
              )}
              {down && (
                <div className="check">
                  <p>{down.detail}</p>
                  {outage?.reason && (
                    <p className="hint">原因：{outage.reason}</p>
                  )}
                  {down.disconnect && (
                    <button
                      className="text-button disconnect"
                      disabled={toggling}
                      onClick={() => void toggle()}
                    >
                      {down.disconnect}
                    </button>
                  )}
                </div>
              )}
              {connected && !down && (
                <>
                  <p className="speed">
                    <span>
                      <span className="speed-arrow">↓</span>{' '}
                      {formatRate(traffic.down)}
                    </span>
                    <span>
                      <span className="speed-arrow">↑</span>{' '}
                      {formatRate(traffic.up)}
                    </span>
                  </p>
                  {saved && (
                    <p className="route-label">
                      {saved.routingData ? '智能分流' : '全部代理'} ·{' '}
                      {selected?.node.name}
                      {state.connectedAt
                        ? ` · ${formatDuration(now - state.connectedAt)}`
                        : ''}
                    </p>
                  )}
                </>
              )}
              {!down && checkLine()}
            </section>

            {banner(0)}

            {!saved ? null : groups.length === 0 ? (
              <section className="card">
                <div className="section-title">
                  <h2>添加节点</h2>
                </div>
                <p className="muted">
                  添加 Clash / Mihomo 订阅，或粘贴 vless:// 与 hysteria2://
                  节点链接。
                </p>
                {!adding && addForm()}
              </section>
            ) : (
              <section ref={listRef} className="card nodes">
                <div className="section-title">
                  <h2>选择节点</h2>
                  <span className="section-actions">
                    <button
                      className="text-button"
                      disabled={
                        busy || transition || checking || Boolean(outage)
                      }
                      onClick={() =>
                        void testNodes(members.map(({ id }) => id))
                      }
                    >
                      测速
                    </button>
                    <span className="muted">{members.length}</span>
                    <button
                      className="add-button"
                      aria-label="添加节点"
                      disabled={locked}
                      onClick={(event) => {
                        event.currentTarget.focus()
                        openAdding(true)
                      }}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                    </button>
                  </span>
                </div>
                {groups.map(({ source, nodes }) => (
                  <div key={source.id} className="group">
                    <SwipeRow
                      label={
                        source.kind === 'subscription' ? '删除订阅' : '全部删除'
                      }
                      name={source.name}
                      locked={connected || transition}
                      onDelete={() =>
                        remove(editSource(source.id, () => undefined))
                      }
                    >
                      <div className="group-head">
                        <span>{groupTitle(source)}</span>
                        <span>
                          {nodes.length}
                          {source.url && (
                            <button
                              className="text-button"
                              disabled={locked}
                              onClick={() =>
                                void action(async () =>
                                  imported(
                                    await store.addSubscription(
                                      source.url as string,
                                      source.id,
                                    ),
                                  ),
                                )
                              }
                            >
                              更新
                            </button>
                          )}
                        </span>
                      </div>
                    </SwipeRow>
                    {nodes.map(({ id, key, node }, index) => {
                      const row = (
                        <button
                          className={`node ${selected?.id === id ? 'selected' : ''}`}
                          style={{ '--i': Math.min(index, 8) } as CSSProperties}
                          aria-pressed={selected?.id === id}
                          disabled={locked}
                          onClick={() => {
                            void edit((current) =>
                              current.selected === id
                                ? current
                                : { ...current, selected: id },
                            )
                            if (!checks[key]?.running) void testNodes([id])
                          }}
                        >
                          <span className="node-symbol" aria-hidden="true">
                            {node.type === 'hysteria2' ? '≈' : '↗'}
                          </span>
                          <span className="node-info">
                            <strong>{node.name}</strong>
                            <small>{protocolLabel(node)}</small>
                          </span>
                          {nodeLabel(checks[key], node.type)}
                          <span className="radio" />
                        </button>
                      )
                      const move = (from: number, to: number) =>
                        connected || transition
                          ? setError('断开连接后才能调整顺序。')
                          : edit(
                              editSource(source.id, (item) =>
                                moveNode(
                                  item,
                                  nodes[from]?.node.name,
                                  nodes[to]?.node.name,
                                ),
                              ),
                            )
                      return (
                        <DragRow key={id} index={index} onMove={move}>
                          {source.kind === 'standalone' ? (
                            <SwipeRow
                              label="删除"
                              name={node.name}
                              locked={connected || transition}
                              onDelete={() =>
                                remove(
                                  editSource(source.id, withoutNode(node.name)),
                                )
                              }
                            >
                              {row}
                            </SwipeRow>
                          ) : (
                            row
                          )}
                        </DragRow>
                      )
                    })}
                  </div>
                ))}
              </section>
            )}

            {groups.length > 0 && (
              <div className="clear-all">
                {clearing ? (
                  <p className="clear-confirm">
                    清除所有订阅和独立节点？
                    <button
                      className="text-button"
                      onClick={() => setClearing(false)}
                    >
                      取消
                    </button>
                    <button
                      className="danger-button"
                      onClick={() => {
                        setClearing(false)
                        remove((current) => ({ ...current, sources: [] }))
                      }}
                    >
                      清除
                    </button>
                  </p>
                ) : (
                  <button
                    className="text-button danger-text"
                    onClick={() =>
                      connected || transition
                        ? setError('断开连接后才能删除节点。')
                        : setClearing(true)
                    }
                  >
                    清除全部节点
                  </button>
                )}
              </div>
            )}

            <footer>
              <strong>有朝 · Oneday · いつか</strong>
            </footer>
          </div>
        </section>
        <section className="page" aria-label={pages[1]}>
          <div className="page-body">
            {saved ? (
              <Rules
                rules={saved.rules}
                routingData={saved.routingData}
                onSave={(change) =>
                  store.change((current) => ({
                    ...current,
                    rules: change(current.rules),
                  }))
                }
                onError={setError}
                locked={busy || transition}
                banner={banner(1)}
              >
                {state.protection && (
                  <Protection mode={state.protection} onSave={protect} />
                )}
              </Rules>
            ) : (
              <>
                <header>
                  <h2 className="page-title">{pages[1]}</h2>
                </header>
                {banner(1)}
              </>
            )}
          </div>
        </section>
      </main>

      <nav className="pager-dots" aria-label="页面">
        {pages.map((label, index) => (
          <button
            key={label}
            aria-label={label}
            aria-current={page === index ? 'page' : undefined}
            onClick={() => turn(index)}
          />
        ))}
      </nav>

      <input
        ref={fileInputRef}
        className="sr-only"
        type="file"
        accept=".yaml,.yml,text/yaml,application/yaml"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file)
            void action(async () => {
              if (file.size > 4 * 1024 * 1024)
                throw new Error('配置文件不能超过 4 MB。')
              imported(await store.addFile(file.name, await file.text()))
            })
          event.target.value = ''
        }}
      />

      {adding && (
        <Sheet label="添加节点" onClose={() => openAdding(false)}>
          <p className="muted">订阅会单独成组，节点链接加入「独立节点」。</p>
          {addForm()}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </Sheet>
      )}
    </>
  )
}
