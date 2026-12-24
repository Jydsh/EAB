import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { LibraryInstallInput, MarketItem, MarketMeta, MyConnector, MyExpert, MyPlugin, MyPluginPage, MySkill, PluginTool, PluginToolProperty } from './api'
import { createClient } from './api'
import { desktopBridge } from './desktop'
import { Icon } from './Icons'
import { InlinePage, type InlinePageTab } from './InlinePage'
import { PageSkeleton, useDelayedLoading } from './Skeleton'
import { tablistKeyDown } from './tablist'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'
import { ExpertImportDialog } from './ExpertImportDialog'

type Client = ReturnType<typeof createClient>
type LibraryKind = 'plugin' | 'skill' | 'expert' | 'connector'
type PluginTab = 'overview' | 'pages' | 'tools' | 'versions' | 'settings'
type InstallSource = 'browser-dir' | 'npm' | 'github' | 'url' | 'archive'

interface LibraryPageProps {
  client: Client
  personName?: string
  onClose: () => void
  onOpenWeb?: () => void
}

interface PluginPermissions {
  install: boolean
  configure: boolean
  uninstall: boolean
  invokeTools: boolean
}

interface SkillPermissions {
  install: boolean
  configure: boolean
  uninstall: boolean
}

const PLUGIN_SOURCE_LABEL: Record<string, string> = {
  'browser-dir': '本机文件夹',
  npm: 'npm 包',
  github: 'GitHub 仓库',
  archive: '压缩包',
  catalog: '服务器插件目录',
}

const SKILL_LEVEL_LABEL: Record<string, string> = {
  L0: 'L0 纯提示词',
  L1: 'L1 只读工具',
  L2: 'L2 写入工具',
  L3: 'L3 页面 / 后台',
}

const SKILL_RISK_LABEL: Record<string, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
  critical: '严重风险',
}

/** 专家市场每页条数：与服务端默认一致，翻页按已加载的外部候选数取 offset。 */
const EXPERT_PAGE = 60

export function LibraryPage(props: LibraryPageProps) {  const [plugins, setPlugins] = useState<MyPlugin[]>([])
  const [skills, setSkills] = useState<MySkill[]>([])
  const [internalExperts, setInternalExperts] = useState<MyExpert[]>([])
  const [remoteExperts, setRemoteExperts] = useState<MyExpert[]>([])
  const [expertTemplates, setExpertTemplates] = useState<MarketItem[]>([])
  const [expertMarketMeta, setExpertMarketMeta] = useState<MarketMeta | null>(null)
  const [expertQuery, setExpertQuery] = useState('')
  const [expertMoreBusy, setExpertMoreBusy] = useState(false)
  const [expertImportOpen, setExpertImportOpen] = useState(false)
  const [expertImportBusy, setExpertImportBusy] = useState(false)
  const [expertImportError, setExpertImportError] = useState('')
  const [connectors, setConnectors] = useState<MyConnector[]>([])
  const [selectedConnectorKey, setSelectedConnectorKey] = useState('')
  const [revokeTarget, setRevokeTarget] = useState<{ connector: MyConnector; accountId: string } | null>(null)
  const [revokeBusy, setRevokeBusy] = useState(false)
  const [pluginStats, setPluginStats] = useState({ installed: 0, enabled: 0, tools: 0 })
  const [skillStats, setSkillStats] = useState({ installed: 0, enabled: 0, valid: 0, blocked: 0 })
  const [companyId, setCompanyId] = useState('')
  const [pluginPermissions, setPluginPermissions] = useState<PluginPermissions>({ install: false, configure: false, uninstall: false, invokeTools: false })
  const [skillPermissions, setSkillPermissions] = useState<SkillPermissions>({ install: false, configure: false, uninstall: false })
  const [kind, setKind] = useState<LibraryKind>('plugin')
  const kindTabsRef = useRef<HTMLDivElement | null>(null)
  const [selectedPluginId, setSelectedPluginId] = useState('')
  const [selectedSkillId, setSelectedSkillId] = useState('')
  const [selectedExpertKey, setSelectedExpertKey] = useState('')
  const [pluginTab, setPluginTab] = useState<PluginTab>('overview')
  const [pluginHistoryOpen, setPluginHistoryOpen] = useState(false)
  const [pluginHistoryVersion, setPluginHistoryVersion] = useState(0)
  const pluginHistoryTrigger = useRef<HTMLElement | null>(null)
  const pluginHistoryOpenButton = useRef<HTMLButtonElement | null>(null)
  const [toolFocus, setToolFocus] = useState<{ toolId: string; key: number } | null>(null)
  const [pageKey, setPageKey] = useState('')
  const [inlinePage, setInlinePage] = useState<{
    pageId: string
    title: string
    url: string
    pageKey: string
    pluginId: string
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [installOpen, setInstallOpen] = useState(false)
  const [installKind, setInstallKind] = useState<'plugin' | 'skill' | 'expert'>('plugin')
  const [source, setSource] = useState<InstallSource>('browser-dir')
  const sourceTabsRef = useRef<HTMLDivElement | null>(null)
  const [installRepo, setInstallRepo] = useState('')
  const [installRef, setInstallRef] = useState('')
  const [installSubdir, setInstallSubdir] = useState('')
  const [npmName, setNpmName] = useState('')
  const [npmVersion, setNpmVersion] = useState('')
  const [npmRegistry, setNpmRegistry] = useState('')
  const [installUrl, setInstallUrl] = useState('')
  const [installOverwrite, setInstallOverwrite] = useState(false)
  const [folderFiles, setFolderFiles] = useState<File[]>([])
  const [folderName, setFolderName] = useState('')
  const [installError, setInstallError] = useState('')
  const [installBusy, setInstallBusy] = useState(false)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<{ kind: 'plugin' | 'skill'; id: string; name: string } | null>(null)
  const [marketItems, setMarketItems] = useState<MarketItem[]>([])
  const [marketMeta, setMarketMeta] = useState<MarketMeta | null>(null)
  const [marketQuery, setMarketQuery] = useState('')
  const [marketLoading, setMarketLoading] = useState(false)
  const installTriggerRef = useRef<HTMLElement | null>(null)
  const uninstallTriggerRef = useRef<HTMLElement | null>(null)

  function closeInstall() {
    setInstallOpen(false)
    restoreOverlayTrigger(installTriggerRef.current)
  }

  function closeUninstall() {
    setUninstallTarget(null)
    restoreOverlayTrigger(uninstallTriggerRef.current)
  }
  const [uninstallBusy, setUninstallBusy] = useState(false)

  async function load() {
    const results = await Promise.allSettled([
      props.client.listMyPlugins(),
      props.client.listMySkills(),
      props.client.listExperts(),
      props.client.listConnectors(),
      props.client.listMarket('expert', '', { limit: EXPERT_PAGE, offset: 0 }),
    ])
    const failures: string[] = []
    if (results[0].status === 'fulfilled') {
      const data = results[0].value
      setPlugins(data.plugins || [])
      setPluginStats(data.stats || { installed: data.plugins?.length || 0, enabled: 0, tools: 0 })
      setPluginPermissions({
        install: data.permissions?.install === true,
        configure: data.permissions?.configure === true,
        uninstall: data.permissions?.uninstall === true,
        invokeTools: data.permissions?.invokeTools === true,
      })
      if (data.companyId) setCompanyId(String(data.companyId))
      setSelectedPluginId((current) => (current && (data.plugins || []).some((item) => item.id === current) ? current : (data.plugins?.[0]?.id || '')))
    } else failures.push(`插件：${(results[0].reason as Error).message}`)
    if (results[1].status === 'fulfilled') {
      const data = results[1].value
      setSkills(data.skills || [])
      setSkillStats(data.stats || { installed: data.skills?.length || 0, enabled: 0, valid: 0, blocked: 0 })
      setSkillPermissions({
        install: data.permissions?.install === true,
        configure: data.permissions?.configure === true,
        uninstall: data.permissions?.uninstall === true,
      })
      setSelectedSkillId((current) => (current && (data.skills || []).some((item) => item.id === current) ? current : (data.skills?.[0]?.id || '')))
    } else failures.push(`技能：${(results[1].reason as Error).message}`)
    if (results[2].status === 'fulfilled') {
      const data = results[2].value
      setInternalExperts(data.experts?.internal || [])
      setRemoteExperts(data.experts?.remote || [])
    } else failures.push(`伙伴：${(results[2].reason as Error).message}`)
    if (results[3].status === 'fulfilled') {
      const data = results[3].value
      setConnectors(data.connectors || [])
    } else failures.push(`连接器：${(results[3].reason as Error).message}`)
    if (results[4].status === 'fulfilled') {
      const data = results[4].value
      setExpertTemplates(data.items || [])
      setExpertMarketMeta(data.meta ?? null)
    }
    setError(failures.join(' · '))
    setLoading(false)
  }

  async function refreshExperts() {
    const [expertRes, marketRes] = await Promise.allSettled([
      props.client.listExperts(),
      props.client.listMarket('expert', expertQuery, { limit: EXPERT_PAGE, offset: 0 }),
    ])
    if (expertRes.status === 'fulfilled') {
      setInternalExperts(expertRes.value.experts?.internal || [])
      setRemoteExperts(expertRes.value.experts?.remote || [])
    }
    if (marketRes.status === 'fulfilled') {
      setExpertTemplates(marketRes.value.items || [])
      setExpertMarketMeta(marketRes.value.meta ?? null)
    }
  }

  /** 专家市场按关键词重新搜索（第一页）；输入防抖在 ExpertRail 内做，这里只负责请求。 */
  async function searchExperts(q: string) {
    setExpertQuery(q)
    try {
      const data = await props.client.listMarket('expert', q, { limit: EXPERT_PAGE, offset: 0 })
      setExpertTemplates(data.items || [])
      setExpertMarketMeta(data.meta ?? null)
    } catch {
      setExpertTemplates([])
      setExpertMarketMeta(null)
    }
  }

  /** 专家市场翻页：只追加外部候选，按已加载条数取 offset。 */
  async function loadMoreExperts() {
    const loaded = expertTemplates.filter((item) => item.source === 'expert-catalog').length
    setExpertMoreBusy(true)
    try {
      const data = await props.client.listMarket('expert', expertQuery, { limit: EXPERT_PAGE, offset: loaded })
      const more = data.items || []
      setExpertTemplates((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...more.filter((item) => !seen.has(item.id))]
      })
      setExpertMarketMeta(data.meta ?? null)
    } catch {
      setNotice('加载更多失败')
    } finally {
      setExpertMoreBusy(false)
    }
  }

  async function adoptExpertTemplate(item: MarketItem) {
    const key = item.sourceRef || ''
    try {
      // 外部索引候选用条目 id 让服务端回索引取提示词；内置模板仍按 templateKey 采用。
      if (item.source === 'expert-catalog') await props.client.adoptCatalogExpert(item.id)
      else if (key) await props.client.adoptExpertTemplate(key)
      else return
      await refreshExperts()
    } catch {
      setNotice('采用专家模板失败')
    }
  }

  async function adoptExpertBatch(ids: string[]) {
    if (!ids.length) return
    try {
      const res = await props.client.adoptCatalogBatch(ids)
      const skipped = res?.skipped || []
      const already = skipped.filter((item) => item.reason === 'already').length
      setNotice(`已收录 ${res?.count ?? 0} 位专家${already ? `，${already} 位已存在` : ''}`)
      await refreshExperts()
    } catch {
      setNotice('批量收录失败')
    }
  }

  async function refreshExpertCatalog(item: MarketItem) {
    try {
      const res = await props.client.refreshCatalogExperts([item.id])
      setNotice(res?.count ? '已更新为索引当前版本' : '索引版本未变')
      await refreshExperts()
    } catch {
      setNotice('更新专家失败')
    }
  }

  async function removeExpertTemplate(item: MarketItem) {
    const key = item.sourceRef || ''
    if (!key) return
    try {
      await props.client.removeExpertTemplate(key)
      await refreshExperts()
    } catch {
      setNotice('解除专家模板失败')
    }
  }

  async function importExpertTemplate(payload: Record<string, unknown>) {
    setExpertImportBusy(true)
    setExpertImportError('')
    try {
      const result = await props.client.importExpertTemplate(payload)
      setExpertImportOpen(false)
      const count = Number((result as { count?: number } | null)?.count ?? 1)
      setNotice(count > 1 ? `已导入 ${count} 位专家` : '已导入 1 位专家')
      await refreshExperts()
    } catch (error) {
      // 解析失败的具体原因由服务端给出（哪一行不是 JSON、表格只有表头等），直接透出。
      setExpertImportError(error instanceof Error && error.message ? error.message : '导入失败，请检查模板内容')
    } finally {
      setExpertImportBusy(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 连接器 OAuth 经 eab:// 自定义协议回跳壳内：connected 刷新目录并提示，error 展示失败原因。
  useEffect(() => {
    const bridge = desktopBridge()
    if (!bridge?.onConnectorOauth) return
    const off = bridge.onConnectorOauth((payload) => {
      if (payload.status === 'connected') {
        setNotice('连接成功')
        void load()
      } else if (payload.status === 'error') {
        setError(payload.msg || '授权连接失败')
      }
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!folderInputRef.current) return
    folderInputRef.current.setAttribute('webkitdirectory', '')
    folderInputRef.current.setAttribute('directory', '')
  }, [])

  useEffect(() => {
    if (installOpen) return
    setFolderFiles([])
    setFolderName('')
    setInstallError('')
  }, [installOpen])

  const plugin = useMemo(() => plugins.find((item) => item.id === selectedPluginId) || null, [plugins, selectedPluginId])
  const pluginHistoryEntries = useMemo(
    () => (pluginHistoryOpen ? pluginToolHistoryOverview(plugins) : []),
    [pluginHistoryOpen, plugins, pluginHistoryVersion],
  )
  const skill = useMemo(() => skills.find((item) => item.id === selectedSkillId) || null, [skills, selectedSkillId])
  const experts = useMemo(() => [...internalExperts, ...remoteExperts], [internalExperts, remoteExperts])
  const expert = useMemo(() => {
    if (!experts.length) return null
    return experts.find((item) => (item.agentKey || item.id || item.name) === selectedExpertKey) || experts[0]
  }, [experts, selectedExpertKey])
  const connector = useMemo(() => {
    if (!connectors.length) return null
    return connectors.find((item) => item.id === selectedConnectorKey) || connectors[0]
  }, [connectors, selectedConnectorKey])

  function switchKind(next: LibraryKind) {
    setKind(next)
    setNotice('')
    setError('')
    setMarketItems([])
    setMarketQuery('')
    if (next === 'plugin') setPluginTab('overview')
  }

  function openPluginHistory() {
    const active = document.activeElement
    pluginHistoryTrigger.current =
      active instanceof HTMLElement && active !== document.body ? active : pluginHistoryOpenButton.current
    setPluginHistoryOpen(true)
  }

  function closePluginHistory() {
    setPluginHistoryOpen(false)
    const target = pluginHistoryTrigger.current || pluginHistoryOpenButton.current
    window.setTimeout(() => target?.focus(), 0)
  }

  function clearRunHistory(matched: (toolId: string) => boolean, since = 0) {
    for (const toolId of Array.from(pluginToolRunHistory.keys())) {
      if (!matched(toolId)) continue
      if (!since) {
        pluginToolRunHistory.delete(toolId)
        continue
      }
      const kept = (pluginToolRunHistory.get(toolId) || []).filter((record) => record.at < since)
      if (kept.length) pluginToolRunHistory.set(toolId, kept)
      else pluginToolRunHistory.delete(toolId)
    }
    persistPluginToolRunHistory()
    setPluginHistoryVersion((current) => current + 1)
  }

  function clearPluginHistory(pluginId: string | null, since = 0) {
    const knownToolIds = new Set<string>()
    for (const item of plugins) {
      for (const tool of item.tools || []) knownToolIds.add(tool.id)
    }
    const targetToolIds = pluginId
      ? new Set(plugins.find((item) => item.id === pluginId)?.tools?.map((tool) => tool.id) || [])
      : null
    clearRunHistory(
      (toolId) => targetToolIds ? targetToolIds.has(toolId) : !knownToolIds.has(toolId),
      since,
    )
  }

  function clearAllHistory(since = 0) {
    clearRunHistory(() => true, since)
  }

  function deletePluginToolRecord(toolId: string, recordKey: string) {
    const records = pluginToolRunHistory.get(toolId)
    if (!records) return
    const kept = records.filter((record) => pluginToolRunKey(record) !== recordKey)
    if (kept.length) pluginToolRunHistory.set(toolId, kept)
    else pluginToolRunHistory.delete(toolId)
    persistPluginToolRunHistory()
    setPluginHistoryVersion((current) => current + 1)
  }

  function previewPluginHistoryImport(groups: PluginToolImportGroup[]): PluginToolImportPreview {
    const existingTools = new Set(
      Array.from(pluginToolRunHistory.entries())
        .filter(([, records]) => records.length > 0)
        .map(([toolId]) => toolId),
    )
    const incomingTools = new Set(groups.map((group) => group.toolId))
    const newToolCount = Array.from(incomingTools).filter((toolId) => !existingTools.has(toolId)).length
    const blocked = existingTools.size + newToolCount > PLUGIN_TOOL_HISTORY_TOOL_LIMIT
    let total = 0
    let added = 0
    let duplicate = 0
    let overflow = 0
    for (const group of groups) {
      const current = pluginToolRunHistory.get(group.toolId) || []
      const currentKeys = new Set(current.map(pluginToolRunKey))
      const mergedKeys = new Set(pluginToolMergeHistory(current, group.records).map(pluginToolRunKey))
      const seen = new Set(currentKeys)
      for (const record of group.records) {
        total += 1
        const key = pluginToolRunKey(record)
        if (seen.has(key)) {
          duplicate += 1
          continue
        }
        seen.add(key)
        if (mergedKeys.has(key)) added += 1
        else overflow += 1
      }
    }
    return { total, added, duplicate, overflow, tools: incomingTools.size, blocked }
  }

  function importPluginHistory(groups: PluginToolImportGroup[]) {
    const preview = previewPluginHistoryImport(groups)
    if (preview.blocked) throw new Error(`导入后工具数超过上限 ${PLUGIN_TOOL_HISTORY_TOOL_LIMIT}`)
    for (const group of groups) {
      const merged = pluginToolMergeHistory(pluginToolRunHistory.get(group.toolId) || [], group.records)
      pluginToolRunHistory.set(group.toolId, merged)
    }
    persistPluginToolRunHistory()
    setPluginHistoryVersion((current) => current + 1)
    return {
      records: preview.added,
      tools: preview.tools,
    }
  }

  function openPluginPage(key: string) {
    setPluginTab('pages')
    setPageKey(key)
  }

  function openPluginTool(pluginId: string, toolId: string) {
    setPluginHistoryOpen(false)
    setKind('plugin')
    setSelectedPluginId(pluginId)
    setPluginTab('tools')
    setPageKey('')
    setInlinePage(null)
    setToolFocus({ toolId, key: Date.now() })
  }

  async function launchPluginPage(page: MyPluginPage, sourcePlugin: MyPlugin | null = plugin) {
    if (!sourcePlugin) return
    const url = pluginPageUrl(props.client.serverOrigin(), companyId, sourcePlugin, page)
    const title = page.title || sourcePlugin.name || sourcePlugin.id
    const key = pageFileKey(page)
    const bridge = desktopBridge()
    if (bridge?.openPluginPage) {
      setError('')
      const result = await bridge.openPluginPage(url, title)
      if (result?.ok === false) {
        setError(result.error || '打不开插件页面')
        return
      }
      if (!result?.pageId) {
        setError('打不开插件页面')
        return
      }
      setPageKey(key)
      setInlinePage({
        pageId: result.pageId,
        title: result.title || title,
        url: result.url || url,
        pageKey: key,
        pluginId: sourcePlugin.id,
      })
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  function switchInlinePage(key: string) {
    if (!inlinePage || key === inlinePage.pageKey) return
    const source = plugins.find((item) => item.id === inlinePage.pluginId)
    const page = (source?.pages || []).find((item) => pageFileKey(item) === key)
    if (!page) return
    void launchPluginPage(page, source)
  }

  function openInstall(kindToInstall: 'plugin' | 'skill') {
    setInstallKind(kindToInstall)
    setSource('browser-dir')
    setInstallRepo('')
    setInstallRef('')
    setInstallSubdir('')
    setNpmName('')
    setNpmVersion('')
    setNpmRegistry('')
    setInstallUrl('')
    setInstallOverwrite(false)
    setFolderFiles([])
    setFolderName('')
    setInstallError('')
    installTriggerRef.current = captureOverlayTrigger()
    setInstallOpen(true)
  }

  async function searchMarket(keyword: string) {
    if (kind === 'expert') return
    setMarketQuery(keyword)
    const q = keyword.trim()
    setMarketLoading(true)
    try {
      const marketKind = kind === 'connector' ? 'connector' : kind
      const data = await props.client.listMarket(marketKind, q)
      setMarketItems(data.items || [])
      setMarketMeta(data.meta ?? null)
    } catch {
      setMarketItems([])
      setMarketMeta(null)
    } finally {
      setMarketLoading(false)
    }
  }

  async function installMarketMcp(item: MarketItem) {
    if (!item.endpoint) { setNotice('该服务暂不支持直接接入'); return }
    try {
      await props.client.installPersonalMcp({
        name: item.title || item.name,
        transport: item.transport || 'http',
        endpoint: item.endpoint,
        authType: item.authType || 'none',
      })
      setNotice('已接入')
      const data = await props.client.listConnectors()
      setConnectors(data.connectors || [])
    } catch (failed) {
      setNotice((failed as Error).message || '接入失败')
    }
  }

  async function installFromMarket(item: MarketItem) {
    if (item.kind === 'connector') {
      await installMarketMcp(item)
      return
    }
    setInstallKind(item.kind)
    setInstallRepo('')
    setInstallRef('')
    setInstallSubdir('')
    setNpmName('')
    setNpmVersion('')
    setNpmRegistry('')
    setInstallUrl('')
    setInstallOverwrite(false)
    setFolderFiles([])
    setFolderName('')
    setInstallError('')
    if (item.source === 'npm') {
      setSource('npm')
      setNpmName(item.sourceRef)
    } else if (item.source === 'github') {
      setSource('github')
      setInstallRepo(item.sourceRef)
    }
    installTriggerRef.current = captureOverlayTrigger()
    setInstallOpen(true)
  }

  async function togglePlugin(target: MyPlugin, enabled: boolean) {
    if (busy) return
    setBusy(target.id)
    setNotice('')
    try {
      await props.client.setPluginEnabled(target.id, enabled)
      setPlugins((current) => current.map((item) => (
        item.id === target.id ? { ...item, enabled, lifecycle: enabled ? 'enabled' : 'disabled' } : item
      )))
      setNotice(enabled ? '已启用个人插件' : '已停用个人插件')
    } catch (failed) {
      setError((failed as Error).message || '插件状态更新失败')
    } finally {
      setBusy('')
    }
  }

  async function toggleSkill(target: MySkill, enabled: boolean) {
    if (busy) return
    setBusy(target.id)
    setNotice('')
    try {
      await props.client.setSkillEnabled(target.id, enabled)
      setSkills((current) => current.map((item) => (item.id === target.id ? { ...item, enabled } : item)))
      setNotice(enabled ? '已启用个人技能' : '已停用个人技能')
    } catch (failed) {
      setError((failed as Error).message || '技能状态更新失败')
    } finally {
      setBusy('')
    }
  }

  async function refreshHost(target: MyPlugin) {
    if (busy) return
    setBusy(target.id)
    try {
      const result = await props.client.refreshPluginHost(target.id)
      setPlugins((current) => current.map((item) => (item.id === target.id ? { ...item, host: result.status } : item)))
      setNotice('宿主状态已刷新')
    } catch (failed) {
      setError((failed as Error).message || '刷新宿主状态失败')
    } finally {
      setBusy('')
    }
  }

  function chooseFolder() {
    folderInputRef.current?.click()
  }

  function applyFolder(files: FileList | null) {
    const list = Array.from(files || []).filter((file) => {
      const path = file.webkitRelativePath || file.name
      return !path.split('/').some((part) => part === 'node_modules' || part === '.git')
    })
    if (!list.length) {
      setFolderFiles([])
      setFolderName('')
      return
    }
    const root = (list[0].webkitRelativePath || list[0].name).split('/')[0] || list[0].name
    setFolderFiles(list)
    setFolderName(root)
    setInstallError('')
  }

  async function submitInstall() {
    if (installBusy) return
    const label = installKind === 'plugin' ? '插件' : '技能'
    let payload: LibraryInstallInput
    if (source === 'browser-dir') {
      if (!folderFiles.length) {
        setInstallError('请选择插件文件夹后再安装')
        return
      }
      setInstallBusy(true)
      setInstallError('')
      try {
        const files = await Promise.all(folderFiles.map(async (file) => ({
          path: file.webkitRelativePath || file.name,
          data: await readFileBase64(file),
        })))
        payload = { source, files, overwrite: installOverwrite }
        await finishInstall(payload, label)
      } catch (failed) {
        setInstallError((failed as Error).message || '读取插件文件失败')
      } finally {
        setInstallBusy(false)
      }
      return
    }
    if (source === 'npm') {
      if (!npmName.trim()) {
        setInstallError('请填写 npm 包名')
        return
      }
      payload = {
        source,
        packageName: npmName.trim(),
        package: npmName.trim(),
        version: npmVersion.trim(),
        registry: npmRegistry.trim(),
        overwrite: installOverwrite,
      }
    } else if (source === 'url') {
      if (!installUrl.trim()) {
        setInstallError('请填写技能压缩包 URL')
        return
      }
      payload = {
        source,
        url: installUrl.trim(),
        overwrite: installOverwrite,
      }
    } else if (source === 'archive') {
      if (!installUrl.trim()) {
        setInstallError('请填写插件压缩包链接（.tgz / .tar.gz）')
        return
      }
      payload = {
        source: 'archive',
        url: installUrl.trim(),
        overwrite: installOverwrite,
      }
    } else {
      if (!installRepo.trim()) {
        setInstallError('请填写 GitHub 仓库，例如 owner/repo')
        return
      }
      payload = {
        source,
        repo: installRepo.trim(),
        ref: installRef.trim(),
        subdir: installSubdir.trim(),
        overwrite: installOverwrite,
      }
    }
    setInstallBusy(true)
    setInstallError('')
    try {
      await finishInstall(payload, label)
    } catch (failed) {
      setInstallError((failed as Error).message || '安装失败')
    } finally {
      setInstallBusy(false)
    }
  }

  async function finishInstall(payload: LibraryInstallInput, label: string) {
    if (installKind === 'plugin') {
      const result = await props.client.installPlugin(payload)
      closeInstall()
      setKind('plugin')
      setPluginTab('overview')
      await load()
      setSelectedPluginId(result.plugin.id)
      setNotice(result.replaced ? `已覆盖安装插件「${result.plugin.name}」` : `已安装插件「${result.plugin.name}」`)
    } else {
      const result = await props.client.installSkill(payload)
      closeInstall()
      setKind('skill')
      await load()
      setSelectedSkillId(result.skill.id)
      setNotice(result.replaced ? `已覆盖安装技能「${result.skill.name}」` : `已安装技能「${result.skill.name}」`)
    }
    setError('')
    void label
  }

  async function confirmUninstall() {
    if (!uninstallTarget || uninstallBusy) return
    setUninstallBusy(true)
    setError('')
    try {
      if (uninstallTarget.kind === 'plugin') {
        await props.client.uninstallPlugin(uninstallTarget.id)
        setPlugins((current) => current.filter((item) => item.id !== uninstallTarget.id))
        setSelectedPluginId((current) => (current === uninstallTarget.id ? '' : current))
      } else {
        await props.client.uninstallSkill(uninstallTarget.id)
        setSkills((current) => current.filter((item) => item.id !== uninstallTarget.id))
        setSelectedSkillId((current) => (current === uninstallTarget.id ? '' : current))
      }
      setNotice(`已卸载个人${uninstallTarget.kind === 'plugin' ? '插件' : '技能'}`)
      closeUninstall()
    } catch (failed) {
      setError((failed as Error).message || '卸载失败')
    } finally {
      setUninstallBusy(false)
    }
  }

  function closeRevoke() {
    setRevokeTarget(null)
  }

  async function confirmRevokeConnector() {
    if (!revokeTarget || !revokeTarget.accountId || revokeBusy) return
    setRevokeBusy(true)
    setError('')
    try {
      await props.client.revokeConnectorConnection(revokeTarget.accountId)
      const data = await props.client.listConnectors()
      setConnectors(data.connectors || [])
      setNotice('已解绑')
      closeRevoke()
    } catch (failed) {
      setError((failed as Error).message || '解绑失败')
    } finally {
      setRevokeBusy(false)
    }
  }

  async function removeMcpConnector(connector: MyConnector) {
    try {
      await props.client.removePersonalMcp(connector.id)
      const data = await props.client.listConnectors()
      setConnectors(data.connectors || [])
      setNotice('已解绑')
    } catch (failed) {
      setError((failed as Error).message || '解绑失败')
    }
  }

  async function connectConnector(connector: MyConnector) {
    setError('')
    try {
      const data = await props.client.authorizeConnector(connector.id)
      const url = data?.authorizeUrl
      if (!url) { setError('未取得授权地址'); return }
      const bridge = desktopBridge()
      if (bridge) void bridge.open(url)
      else window.open(url, '_blank', 'noopener')
      setNotice('请在授权页完成连接')
    } catch (failed) {
      setError((failed as Error).message || '发起连接失败')
    }
  }

  const inlineSource = inlinePage
    ? plugins.find((item) => item.id === inlinePage.pluginId) || null
    : null
  const inlinePageTabs: InlinePageTab[] = (inlineSource?.pages || []).map((page) => ({
    key: pageFileKey(page),
    title: page.title || page.id || pageFileKey(page),
  }))

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="library" />
      : <section className="workbench-page page-hold" aria-busy="true" aria-label="正在加载个人能力" />
  }

  const activeKindLabel = kind === 'plugin' ? '插件' : kind === 'skill' ? '技能' : kind === 'connector' ? '连接器' : '伙伴'
  const installAllowed = installKind === 'plugin' ? pluginPermissions.install : skillPermissions.install

  return (
    <section className="workbench-page plugins-stage" aria-label="插件·技能·伙伴">
      <header className="page-stage-head">
        <button className="page-stage-back" type="button" onClick={props.onClose}>
          <Icon name="back" />返回
        </button>
        <div className="page-stage-copy">
          <span className="page-stage-title">插件 · 技能 · 伙伴</span>
        </div>
        <span className="page-stage-spacer" />
        {(error || notice) && <span className={`plugins-alert${error ? ' is-error' : ''}`}>{error || notice}</span>}
        <button className="page-stage-refresh" type="button" onClick={() => void load()}>
          <Icon name="refresh" />刷新
        </button>
      </header>

      <div className="plugins-stage-body">
        <div className="plugins-page-inner">
          <div className="plugins-lead">
            <div className="plugins-lead-copy">
              <h2>{activeKindLabel}</h2>
            </div>
            <div className="plugins-switch" role="tablist" aria-label="能力类型" ref={kindTabsRef} onKeyDown={(event) => tablistKeyDown(event, kindTabsRef.current)}>
              {([
                ['plugin', '插件'],
                ['skill', '技能'],
                ['expert', '伙伴'],
                ['connector', '连接器'],
              ] as Array<[LibraryKind, string]>).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={kind === value}
                  tabIndex={kind === value ? 0 : -1}
                  className={`plugins-switch-btn${kind === value ? ' is-active' : ''}`}
                  onClick={() => switchKind(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="plugins-lead-actions">
              <button
                className="plugin-btn ghost sm plugins-history-open"
                type="button"
                ref={pluginHistoryOpenButton}
                onClick={openPluginHistory}
              >
                <Icon name="clock" />运行记录
              </button>
              {kind !== 'expert' && (
                <span className="workspace-scope-badge" >
                  仅本人可见
                </span>
              )}
            </div>
          </div>

          <div className="workspace-shell">
            <aside className="ws-plugin-rail" aria-label="个人能力列表">
              {kind === 'plugin' ? (
                <PluginRail
                  personName={props.personName}
                  plugins={plugins}
                  stats={pluginStats}
                  selectedId={selectedPluginId}
                  canInstall={pluginPermissions.install}
                  onInstall={() => openInstall('plugin')}
                  onSelect={(id) => { setSelectedPluginId(id); setPluginTab('overview'); setPageKey('') }}
                />
              ) : kind === 'skill' ? (
                <SkillRail
                  personName={props.personName}
                  skills={skills}
                  stats={skillStats}
                  selectedId={selectedSkillId}
                  canInstall={skillPermissions.install}
                  onInstall={() => openInstall('skill')}
                  onSelect={setSelectedSkillId}
                />
              ) : kind === 'connector' ? (
                <ConnectorRail
                  connectors={connectors}
                  selectedKey={connector ? connector.id : ''}
                  onSelect={setSelectedConnectorKey}
                />
              ) : (
                <ExpertRail
                  personName={props.personName}
                  experts={experts}
                  templates={expertTemplates}
                  marketMeta={expertMarketMeta}
                  query={expertQuery}
                  moreBusy={expertMoreBusy}
                  selectedKey={expert ? expertKey(expert) : ''}
                  onSelect={setSelectedExpertKey}
                  onQuery={(q) => void searchExperts(q)}
                  onLoadMore={() => void loadMoreExperts()}
                  onAdopt={(item) => void adoptExpertTemplate(item)}
                  onAdoptBatch={(ids) => void adoptExpertBatch(ids)}
                  onRefresh={(item) => void refreshExpertCatalog(item)}
                  onRemove={(item) => void removeExpertTemplate(item)}
                  onImport={() => setExpertImportOpen(true)}
                />
              )}
              {kind !== 'expert' && (
                <MarketRail
                  items={marketItems}
                  meta={marketMeta}
                  loading={marketLoading}
                  query={marketQuery}
                  canInstall={kind === 'connector' ? true : pluginPermissions.install || skillPermissions.install}
                  onSearch={searchMarket}
                  onInstall={installFromMarket}
                />
              )}
            </aside>

            <main className="ws-plugin-main" aria-live="polite">
              {kind === 'plugin' && (
                plugin ? (
                  <PluginDetail
                    plugin={plugin}
                    client={props.client}
                    serverOrigin={props.client.serverOrigin()}
                    companyId={companyId}
                    tab={pluginTab}
                    pageKey={pageKey}
                    focusTool={toolFocus}
                    historyVersion={pluginHistoryVersion}
                    onHistoryChange={() => setPluginHistoryVersion((version) => version + 1)}
                    permissions={pluginPermissions}
                    busy={busy === plugin.id}
                    onTab={(next) => {
                      setPluginTab(next)
                      if (next === 'pages' && !pageKey && plugin.pages?.length) setPageKey(pageFileKey(plugin.pages[0]))
                    }}
                    onSelectPage={openPluginPage}
                    onLaunchPage={(page) => void launchPluginPage(page)}
                    onToggle={(enabled) => void togglePlugin(plugin, enabled)}
                    onUninstall={() => { uninstallTriggerRef.current = captureOverlayTrigger(); setUninstallTarget({ kind: 'plugin', id: plugin.id, name: plugin.name }) }}
                    onRefreshHost={() => void refreshHost(plugin)}
                  />
                ) : (
                  <PluginWelcome
                    stats={pluginStats}
                    canInstall={pluginPermissions.install}
                    onInstall={() => openInstall('plugin')}
                  />
                )
              )}
              {kind === 'skill' && (
                skill ? (
                  <SkillDetail
                    skill={skill}
                    permissions={skillPermissions}
                    busy={busy === skill.id}
                    onToggle={(enabled) => void toggleSkill(skill, enabled)}
                    onUninstall={() => { uninstallTriggerRef.current = captureOverlayTrigger(); setUninstallTarget({ kind: 'skill', id: skill.id, name: skill.name }) }}
                  />
                ) : (
                  <SkillWelcome
                    stats={skillStats}
                    canInstall={skillPermissions.install}
                    onInstall={() => openInstall('skill')}
                  />
                )
              )}
              {kind === 'expert' && (
                expert ? <ExpertDetail expert={expert} isRemote={remoteExperts.includes(expert)} /> : <ExpertWelcome />
              )}
              {kind === 'connector' && (
                connector ? <ConnectorDetail connector={connector} onRevokeAccount={(accountId) => setRevokeTarget({ connector, accountId })} onConnect={() => void connectConnector(connector)} onRevokeMcp={() => void removeMcpConnector(connector)} /> : <ConnectorWelcome />
              )}
            </main>
          </div>
        </div>
      </div>

      {installOpen && (
        <div
          className="plugin-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="plugin-install-title"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !installBusy) closeInstall() }}
          onKeyDown={(event) => { if (!installBusy && closeOverlayOnEscape(event, closeInstall, installTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}
        >
          <div className="plugin-modal plugin-install-modal">
            <div className="plugin-modal-head">
              <div>
                <span className="install-eyebrow">个人{installKind === 'plugin' ? '插件' : '技能'}</span>
                <div className="install-title-row">
                  <h3 id="plugin-install-title">安装个人{installKind === 'plugin' ? '插件' : '技能'}</h3>
                  <span className="install-badge" >仅自己可见</span>
                </div>
                <p className="install-sub">装到「{props.personName || '个人空间'}」的个人工作台 · 已装 {installKind === 'plugin' ? plugins.length : skills.length} 个</p>
              </div>
              <button className="plugin-modal-x" type="button" aria-label="关闭" disabled={installBusy} onClick={() => closeInstall()}>×</button>
            </div>

            <div className="install-source-tabs" role="tablist" aria-label="安装来源" ref={sourceTabsRef} onKeyDown={(event) => tablistKeyDown(event, sourceTabsRef.current)}>
              {(installKind === 'plugin' ? ([
                ['browser-dir', '本机文件夹', '上传安装', '推荐'],
                ['npm', 'npm 包', '包名直装', '联网'],
                ['github', 'GitHub', '公开仓库直装', '联网'],
                ['archive', '压缩包', '.tgz / .tar.gz 直链', '联网'],
              ] as Array<[InstallSource, string, string, string]>) : ([
                ['browser-dir', '本机文件夹', '上传安装', '推荐'],
                ['github', 'GitHub', '公开仓库直装', '联网'],
                ['url', '压缩包 URL', '直链下载', '联网'],
              ] as Array<[InstallSource, string, string, string]>)).map(([value, title, desc, badge]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={source === value}
                  tabIndex={source === value ? 0 : -1}
                  className={`install-source-tab${source === value ? ' is-active' : ''}`}
                  disabled={installBusy}
                  autoFocus={source === value}
                  onClick={() => { setSource(value); setInstallError('') }}
                >
                  <span className="install-source-icon"><Icon name={value === 'github' || value === 'url' || value === 'archive' ? 'layers' : value === 'npm' ? 'grid' : 'folder'} /></span>
                  <span><strong>{title}<em className="install-badge">{badge}</em></strong><small>{desc}</small></span>
                </button>
              ))}
            </div>

            {source === 'browser-dir' && (
              <div className="install-panel">
                <div className="install-section-head">
                  <strong>从我的电脑选择{installKind === 'plugin' ? '插件' : '技能'}文件夹</strong>
                  <span className="install-tab-badge">本机上传</span>
                </div>
                <input
                  ref={folderInputRef}
                  className="install-folder-input"
                  type="file"
                  multiple
                  onChange={(event) => { applyFolder(event.target.files); event.target.value = '' }}
                />
                <div className="install-folder-row">
                  <button className="plugin-btn ghost" type="button" disabled={installBusy} onClick={chooseFolder}>
                    <Icon name="folder" />选择{installKind === 'plugin' ? '插件' : '技能'}文件夹…
                  </button>
                  {folderFiles.length > 0 && (
                    <span className="install-folder-state">
                      <strong>{folderName}</strong>
                      <small>{folderFiles.length} 个文件 · {formatBytes(folderFiles.reduce((sum, file) => sum + file.size, 0))}</small>
                    </span>
                  )}
                </div>
              </div>
            )}

            {source === 'npm' && (
              <div className="install-panel">
                <div className="install-grid">
                  <label className="install-field install-span-2">
                    <span>npm 包名</span>
                    <input className="mono" value={npmName} onChange={(event) => setNpmName(event.target.value)} placeholder="eab-plugin-oncall 或 @scope/eab-plugin-x" disabled={installBusy} />
                  </label>
                  <label className="install-field">
                    <span>版本</span>
                    <input value={npmVersion} onChange={(event) => setNpmVersion(event.target.value)} placeholder="latest（可留空）" disabled={installBusy} />
                  </label>
                  <label className="install-field">
                    <span>Registry</span>
                    <input className="mono" value={npmRegistry} onChange={(event) => setNpmRegistry(event.target.value)} placeholder="默认 registry（可留空）" disabled={installBusy} />
                  </label>
                </div>
              </div>
            )}

            {(source === 'url' || source === 'archive') && (
              <div className="install-panel">
                <label className="install-field">
                  <span>{source === 'archive' ? '插件压缩包链接' : '技能压缩包 URL'}</span>
                  <input className="mono" value={installUrl} onChange={(event) => setInstallUrl(event.target.value)} placeholder={source === 'archive' ? 'https://example.com/plugin-oncall.tgz' : 'https://…/skill.zip'} disabled={installBusy} autoFocus />
                </label>
              </div>
            )}

            {source === 'github' && (
              <div className="install-panel">
                <div className="install-grid">
                  <label className="install-field install-span-2">
                    <span>GitHub 仓库</span>
                    <input className="mono" value={installRepo} onChange={(event) => setInstallRepo(event.target.value)} placeholder="owner/repo，例如 your-name/eab-plugin-oncall" disabled={installBusy} autoFocus />
                  </label>
                  <label className="install-field">
                    <span>分支或 Tag</span>
                    <input value={installRef} onChange={(event) => setInstallRef(event.target.value)} placeholder="默认分支（可留空）" disabled={installBusy} />
                  </label>
                  <label className="install-field">
                    <span>子目录</span>
                    <input value={installSubdir} onChange={(event) => setInstallSubdir(event.target.value)} placeholder="仓库根目录（可留空）" disabled={installBusy} />
                  </label>
                </div>
              </div>
            )}

            <div className="install-meta-row">
              <label className="install-overwrite-inline">
                <input type="checkbox" checked={installOverwrite} disabled={installBusy} onChange={(event) => setInstallOverwrite(event.target.checked)} />
                <span>覆盖同名{installKind === 'plugin' ? '插件' : '技能'}</span>
              </label>
              <span className="install-source-note">{SOURCE_NOTE[source]}</span>
            </div>

            {installBusy && (
              <div className="install-progress" aria-live="polite">
                <div className="install-progress-track"><span /></div>
                <span>正在安装…</span>
              </div>
            )}
            {installError && <div className="plugin-inline-error" role="alert">{installError}</div>}
            {!installAllowed && <div className="plugin-inline-error" role="alert">当前账号的角色没有安装个人{installKind === 'plugin' ? '插件' : '技能'}权限。</div>}

            <div className="plugin-modal-actions">
              <button className="plugin-btn ghost" type="button" disabled={installBusy} onClick={() => closeInstall()}>取消</button>
              <button className="plugin-btn primary" type="button" disabled={installBusy || !installAllowed} onClick={() => void submitInstall()}>
                {installBusy ? '安装中…' : '安装' + (installKind === 'plugin' ? '插件' : '技能')}
              </button>
            </div>
          </div>
        </div>
      )}

      {uninstallTarget && (
        <div
          className="plugin-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="plugin-uninstall-title"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !uninstallBusy) closeUninstall() }}
          onKeyDown={(event) => { if (!uninstallBusy && closeOverlayOnEscape(event, closeUninstall, uninstallTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}
        >
          <div className="plugin-modal plugin-uninstall-modal">
            <div className="plugin-modal-head">
              <div>
                <h3 id="plugin-uninstall-title">卸载「{uninstallTarget.name}」</h3>
                <p className="install-sub">只解除你自己的个人安装</p>
              </div>
              <button className="plugin-modal-x" type="button" aria-label="关闭" disabled={uninstallBusy} onClick={() => closeUninstall()}>×</button>
            </div>
            <div className="plugin-uninstall-note">
              <div className="plugin-uninstall-head"><span className="plugin-uninstall-icon">!</span><strong>确认从个人工作台卸载？</strong><span className="plugin-uninstall-scope">仅本人</span></div>
              <div className="plugin-uninstall-grid">
                <div className="plugin-uninstall-row"><span className="plugin-uninstall-key">影响范围</span><p className="plugin-uninstall-copy">{uninstallTarget.kind === 'plugin' ? '插件' : '技能'}文件不会被删除，公司级安装和别人的工作台不受影响；之后可以重新安装。</p></div>
                <div className="plugin-uninstall-row"><span className="plugin-uninstall-key">恢复方式</span><p className="plugin-uninstall-copy">重新安装同一来源即可恢复</p></div>
              </div>
            </div>
            {uninstallBusy && <div className="install-progress" aria-live="polite"><div className="install-progress-track"><span /></div><span>正在卸载…</span></div>}
            {error && <div className="plugin-inline-error" role="alert">{error}</div>}
            <div className="plugin-modal-actions">
              <button className="plugin-btn ghost" type="button" autoFocus disabled={uninstallBusy} onClick={() => closeUninstall()}>取消</button>
              <button className="plugin-btn danger" type="button" disabled={uninstallBusy} onClick={() => void confirmUninstall()}>{uninstallBusy ? '卸载中…' : '卸载'}</button>
            </div>
          </div>
        </div>
      )}

      {revokeTarget && (
        <div
          className="plugin-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connector-revoke-title"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !revokeBusy) closeRevoke() }}
          onKeyDown={(event) => { if (!revokeBusy && closeOverlayOnEscape(event, closeRevoke)) return; trapOverlayTab(event, event.currentTarget) }}
        >
          <div className="plugin-modal plugin-uninstall-modal">
            <div className="plugin-modal-head">
              <div>
                <h3 id="connector-revoke-title">解绑「{revokeTarget.connector.name}」</h3>
                <p className="install-sub">只解除你自己的连接</p>
              </div>
              <button className="plugin-modal-x" type="button" aria-label="关闭" disabled={revokeBusy} onClick={() => closeRevoke()}>×</button>
            </div>
            <div className="plugin-uninstall-note">
              <div className="plugin-uninstall-head"><span className="plugin-uninstall-icon">!</span><strong>确认解绑当前连接？</strong><span className="plugin-uninstall-scope">仅本人</span></div>
              <div className="plugin-uninstall-grid">
                <div className="plugin-uninstall-row"><span className="plugin-uninstall-key">影响范围</span><p className="plugin-uninstall-copy">解绑后当前账号不再使用该连接器，公司级配置和其他人的连接不受影响。</p></div>
                <div className="plugin-uninstall-row"><span className="plugin-uninstall-key">恢复方式</span><p className="plugin-uninstall-copy">需要时可重新发起连接</p></div>
              </div>
            </div>
            {revokeBusy && <div className="install-progress" aria-live="polite"><div className="install-progress-track"><span /></div><span>正在解绑…</span></div>}
            {error && <div className="plugin-inline-error" role="alert">{error}</div>}
            <div className="plugin-modal-actions">
              <button className="plugin-btn ghost" type="button" autoFocus disabled={revokeBusy} onClick={() => closeRevoke()}>取消</button>
              <button className="plugin-btn danger" type="button" disabled={revokeBusy} onClick={() => void confirmRevokeConnector()}>{revokeBusy ? '解绑中…' : '解绑'}</button>
            </div>
          </div>
        </div>
      )}
      {pluginHistoryOpen && (
        <PluginHistoryPanel
          entries={pluginHistoryEntries}
          onClose={closePluginHistory}
          onJump={openPluginTool}
          onClearPlugin={clearPluginHistory}
          onClearAll={clearAllHistory}
          onDeleteRecord={deletePluginToolRecord}
          onPreview={previewPluginHistoryImport}
          onImport={importPluginHistory}
        />
      )}
      {expertImportOpen && (
        <ExpertImportDialog
          busy={expertImportBusy}
          error={expertImportError}
          onClose={() => setExpertImportOpen(false)}
          onImport={(payload) => void importExpertTemplate(payload)}
        />
      )}
      {inlinePage && (
        <InlinePage
          pageId={inlinePage.pageId}
          title={inlinePage.title}
          pages={inlinePageTabs}
          activeKey={inlinePage.pageKey}
          onSelectPage={switchInlinePage}
          onClose={() => setInlinePage(null)}
        />
      )}
    </section>
  )
}

function PluginRail(props: {
  personName?: string
  plugins: MyPlugin[]
  stats: { installed: number; enabled: number; tools: number }
  selectedId: string
  canInstall: boolean
  onInstall: () => void
  onSelect: (id: string) => void
}) {
  const stats = {
    installed: props.stats.installed ?? props.plugins.length,
    enabled: props.stats.enabled ?? props.plugins.filter((item) => item.enabled).length,
    tools: props.stats.tools ?? props.plugins.reduce((sum, item) => sum + (item.tools?.length || 0), 0),
  }
  return (
    <>
      <div className="plugin-rail-top">
        <div className="plugin-scope-block">
          <span className="plugin-scope-eyebrow">个人空间</span>
          <strong>{props.personName || '个人空间'}</strong>
        </div>
        <div className="plugin-rail-metrics">
          <div><strong>{stats.installed}</strong><span>已装</span></div>
          <div><strong>{stats.enabled}</strong><span>启用</span></div>
          <div><strong>{stats.tools}</strong><span>工具</span></div>
        </div>
        <div className="plugin-rail-actions">
          <button className="plugin-btn primary sm" type="button" disabled={!props.canInstall} onClick={props.onInstall}>＋ 安装插件</button>
        </div>
      </div>
      <div className="plugin-rail-head">已安装 <span>{props.plugins.length}</span></div>
      <div className="plugin-rail-list">
        {props.plugins.length ? props.plugins.map((plugin) => {
          const status = pluginStatusOf(plugin)
          return (
            <button
              key={plugin.id}
              type="button"
              className={`plugin-rail-item${plugin.id === props.selectedId ? ' is-active' : ''}${plugin.enabled ? '' : ' is-muted'}`}
              onClick={() => props.onSelect(plugin.id)}
            >
              <span className={`plugin-rail-avatar${plugin.enabled ? '' : ' ghost'}`}>{(plugin.name || plugin.id).slice(0, 1).toUpperCase()}</span>
              <span className="plugin-rail-text">
                <strong>{plugin.name || plugin.id}</strong>
                <small>{plugin.format === 'dsh' ? 'DSH' : 'EAB'} · v{plugin.version || '—'} · {status.label}</small>
              </span>
              <span className={`plugin-rail-dot ${status.tone}`} aria-hidden="true" />
            </button>
          )
        }) : <div className="plugin-empty">还没有个人插件</div>}
      </div>
    </>
  )
}

function SkillRail(props: {
  personName?: string
  skills: MySkill[]
  stats: { installed: number; enabled: number; valid: number; blocked: number }
  selectedId: string
  canInstall: boolean
  onInstall: () => void
  onSelect: (id: string) => void
}) {
  const stats = {
    installed: props.stats.installed ?? props.skills.length,
    enabled: props.stats.enabled ?? props.skills.filter((item) => item.enabled).length,
    blocked: props.stats.blocked ?? props.skills.filter((item) => !item.valid).length,
  }
  return (
    <>
      <div className="plugin-rail-top">
        <div className="plugin-scope-block">
          <span className="plugin-scope-eyebrow">个人技能</span>
          <strong>{props.personName || '个人空间'}</strong>
          <small>只显示你自己安装的技能</small>
        </div>
        <div className="plugin-rail-metrics">
          <div><strong>{stats.installed}</strong><span>已装</span></div>
          <div><strong>{stats.enabled}</strong><span>启用</span></div>
          <div><strong>{stats.blocked}</strong><span>拦截</span></div>
        </div>
        <div className="plugin-rail-actions">
          <button className="plugin-btn primary sm" type="button" disabled={!props.canInstall} onClick={props.onInstall}>＋ 安装技能</button>
        </div>
      </div>
      <div className="plugin-rail-head">已安装 <span>{props.skills.length}</span></div>
      <div className="plugin-rail-list">
        {props.skills.length ? props.skills.map((skill) => {
          const status = skillStatusOf(skill)
          return (
            <button
              key={skill.id}
              type="button"
              className={`plugin-rail-item${skill.id === props.selectedId ? ' is-active' : ''}${skill.enabled && skill.valid ? '' : ' is-muted'}`}
              onClick={() => props.onSelect(skill.id)}
            >
              <span className={`plugin-rail-avatar${skill.enabled && skill.valid ? '' : ' ghost'}`}>{(skill.name || skill.id).slice(0, 1).toUpperCase()}</span>
              <span className="plugin-rail-text">
                <strong>{skill.name || skill.id}</strong>
                <small>{skill.level || 'L0'} · v{skill.version || '—'} · {status.label}</small>
              </span>
              <span className={`plugin-rail-dot ${status.tone}`} aria-hidden="true" />
            </button>
          )
        }) : <div className="plugin-empty">还没有个人技能</div>}
      </div>
    </>
  )
}

function ExpertRail(props: {
  personName?: string
  experts: MyExpert[]
  templates: MarketItem[]
  marketMeta: MarketMeta | null
  query: string
  moreBusy: boolean
  selectedKey: string
  onSelect: (key: string) => void
  onQuery: (q: string) => void
  onLoadMore: () => void
  onAdopt: (item: MarketItem) => void
  onAdoptBatch: (ids: string[]) => void
  onRefresh: (item: MarketItem) => void
  onRemove: (item: MarketItem) => void
  onImport: () => void
}) {
  // 内置模板（tmpl:）+ 外部提示词索引候选（expert-catalog）；后者采用后同样是本人个人级模板。
  const templateRows = props.templates.filter((item) => item.id.startsWith('tmpl:') || item.source === 'expert-catalog')
  // 批量收录只针对"当前列表里还没采用的外部候选"，上限与服务端单批一致。
  const bulkIds = templateRows
    .filter((item) => item.source === 'expert-catalog' && !item.installed)
    .map((item) => item.id)
    .slice(0, 50)
  const total = Number(props.marketMeta?.total ?? 0)
  const externalLoaded = templateRows.filter((item) => item.source === 'expert-catalog').length
  // 搜索框防抖：只在这里收敛输入节奏，请求由上层发；卸载时清掉未触发的定时器。
  const timer = useRef<number | null>(null)
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current) }, [])
  const onQueryChange = (value: string) => {
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => props.onQuery(value), 300)
  }
  return (
    <>
      <div className="plugin-rail-top">
        <div className="plugin-scope-block">
          <span className="plugin-scope-eyebrow">企业伙伴</span>
          <strong>{props.personName || '个人空间'}</strong>
          <small>由企业统一发现，不需要个人安装</small>
        </div>
        <div className="plugin-rail-metrics">
          <div><strong>{props.experts.length}</strong><span>伙伴</span></div>
          <div><strong>{props.experts.reduce((sum, item) => sum + item.skills.length, 0)}</strong><span>技能</span></div>
        </div>
      </div>
      <div className="plugin-rail-head">可协作 <span>{props.experts.length}</span></div>
      <div className="plugin-rail-list">
        {props.experts.length ? props.experts.map((item) => {
          const key = expertKey(item)
          const healthy = item.health === 'healthy' || item.health === 'online'
          return (
            <button
              key={key}
              type="button"
              className={`plugin-rail-item${key === props.selectedKey ? ' is-active' : ''}`}
              onClick={() => props.onSelect(key)}
            >
              <span className={`plugin-rail-avatar${healthy ? '' : ' ghost'}`}>{item.name.slice(0, 1).toUpperCase()}</span>
              <span className="plugin-rail-text">
                <strong>{item.name}</strong>
                <small>{healthy ? '在线' : '降级'} · {item.skills.length} 项技能</small>
              </span>
              <span className={`plugin-rail-dot ${healthy ? 'ok' : 'warn'}`} aria-hidden="true" />
            </button>
          )
        }) : <div className="plugin-empty">还没有可协作伙伴</div>}
      </div>
      <div className="plugins-history-search conn-searchbar">
        <Icon name="search" />
        <input
          defaultValue={props.query}
          aria-label="搜索专家模板"
          placeholder="搜索专家模板"
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </div>
      {templateRows.length > 0 && (
        <>
          <div className="plugin-rail-head expert-templates-head">
            <span>专家模板 <span>{templateRows.length}</span></span>
            <span className="plugin-rail-acts">
              {bulkIds.length > 0 && (
                <button type="button" className="plugin-btn ghost sm" onClick={() => props.onAdoptBatch(bulkIds)}>批量收录</button>
              )}
              <button type="button" className="plugin-btn ghost sm" onClick={props.onImport}>导入模板</button>
            </span>
          </div>
          <div className="plugin-rail-list">
            {templateRows.map((item) => {
              const isCatalog = item.source === 'expert-catalog'
              const isPersonal = item.id.startsWith('tmpl:u:')
              return (
                <div key={item.id} className="plugin-rail-item">
                  <span className="plugin-rail-avatar">{item.name.slice(0, 1).toUpperCase()}</span>
                  <span className="plugin-rail-text">
                    <strong>{item.name}</strong>
                    <small>{item.author || (isCatalog ? '外部索引' : '内置模板')}</small>
                  </span>
                  {isPersonal || (isCatalog && item.installed) ? (
                    <>
                      {isCatalog && item.updateAvailable && (
                        <button type="button" className="plugin-btn primary sm" onClick={() => props.onRefresh(item)}>更新</button>
                      )}
                      <button type="button" className="plugin-btn ghost sm" onClick={() => props.onRemove(item)}>解除</button>
                    </>
                  ) : item.installed ? (
                    <span className="plugin-pill ok">已采用</span>
                  ) : (
                    <button type="button" className="plugin-btn primary sm" onClick={() => props.onAdopt(item)}>采用</button>
                  )}
                </div>
              )
            })}
          </div>
          {total > 0 && (
            <div className="plugin-market-more">
              <span>已显示 {externalLoaded} / {total}</span>
              {props.marketMeta?.hasMore && (
                <button
                  type="button"
                  className="plugin-btn ghost sm"
                  disabled={props.moreBusy}
                  onClick={props.onLoadMore}
                >
                  {props.moreBusy ? '加载中…' : '加载更多'}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </>
  )
}

function PluginDetail(props: {
  plugin: MyPlugin
  client: Client
  serverOrigin: string
  companyId: string
  tab: PluginTab
  pageKey: string
  focusTool: { toolId: string; key: number } | null
  historyVersion: number
  onHistoryChange: () => void
  permissions: PluginPermissions
  busy: boolean
  onTab: (tab: PluginTab) => void
  onSelectPage: (key: string) => void
  onLaunchPage: (page: MyPluginPage) => void
  onToggle: (enabled: boolean) => void
  onUninstall: () => void
  onRefreshHost: () => void
}) {
  const plugin = props.plugin
  const status = pluginStatusOf(plugin)
  const pages = plugin.pages || []
  const tools = plugin.tools || []
  const scopes = plugin.scopes || []
  const tabs: Array<[PluginTab, string, number | null]> = [
    ['overview', '概览', null],
    ['pages', '页面', pages.length],
    ['tools', '工具', tools.length],
    ['versions', '版本', null],
    ['settings', '设置', null],
  ]
  const detailTabsRef = useRef<HTMLDivElement | null>(null)
  const locked = [
    props.permissions.configure ? '' : '启停个人插件',
    props.permissions.uninstall ? '' : '卸载个人插件',
  ].filter(Boolean)
  const activePage = pages.find((page) => pageFileKey(page) === props.pageKey) || pages[0]
  const toolExecution = plugin.host?.toolExecution === 'process'
    ? '独立 worker'
    : plugin.host?.toolExecution === 'inline'
      ? '主进程内联'
      : plugin.host?.toolExecution === 'none'
        ? '无 host 入口'
        : '未加载'

  return (
    <section className="plugin-detail">
      <div className="plugin-detail-head">
        <div className="plugin-title">
          <span className={`plugin-avatar${plugin.enabled ? '' : ' ghost'}`}>{(plugin.name || plugin.id).slice(0, 1).toUpperCase()}</span>
          <div className="plugin-title-text">
            <div className="plugin-title-row">
              <h2>{plugin.name || plugin.id}</h2>
              <span className={`plugin-format-badge${plugin.format === 'dsh' ? ' dsh' : ''}`}>{plugin.format === 'dsh' ? 'DSH' : 'EAB'}</span>
              <span className={`plugin-pill ${status.tone}`}>{status.label}</span>
            </div>
            <div className="plugin-subline">
              <span>v{plugin.version || '—'}</span>
              <span>{plugin.author || '未知作者'}</span>
              <span>个人安装</span>
            </div>
          </div>
        </div>
        <div className="plugin-detail-actions">
          {pages.length > 0 && (
            <button className="plugin-btn ghost sm" type="button" disabled={!plugin.enabled} onClick={() => props.onLaunchPage(pages[0])}>打开页面</button>
          )}
          <button className="plugin-btn ghost sm" type="button" disabled={props.busy || !props.permissions.configure} onClick={() => props.onToggle(!plugin.enabled)}>
            {plugin.enabled ? '停用' : '启用'}
          </button>
          <button className="plugin-btn ghost sm danger-text" type="button" disabled={props.busy || !props.permissions.uninstall} onClick={props.onUninstall}>卸载…</button>
        </div>
      </div>
      {locked.length > 0 && <PermissionNote actions={locked} />}
      <div
        className="plugin-tabs"
        role="tablist"
        aria-label="插件信息页签"
        ref={detailTabsRef}
        onKeyDown={(event) => tablistKeyDown(event, detailTabsRef.current)}
      >
        {tabs.map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`plugin-tab-${key}`}
            aria-selected={props.tab === key}
            aria-controls={`plugin-tabpanel-${key}`}
            tabIndex={props.tab === key ? 0 : -1}
            className={`plugin-tab${props.tab === key ? ' is-active' : ''}`}
            onClick={() => props.onTab(key)}
          >
            {label}{count !== null && <span className="plugin-tab-count">{count}</span>}
          </button>
        ))}
      </div>
      <div
        className="plugin-tab-body"
        id={`plugin-tabpanel-${props.tab}`}
        role="tabpanel"
        aria-labelledby={`plugin-tab-${props.tab}`}
      >
        {props.tab === 'pages' ? (
          <PluginPagesBody
            plugin={plugin}
            activePage={activePage}
            permissions={props.permissions}
            busy={props.busy}
            onSelectPage={props.onSelectPage}
            onLaunchPage={props.onLaunchPage}
            onToggle={() => props.onToggle(true)}
          />
        ) : props.tab === 'tools' ? (
          <PluginToolsBody client={props.client} plugin={plugin} permissions={props.permissions} busy={props.busy} focusTool={props.focusTool} historyVersion={props.historyVersion} onHistoryChange={props.onHistoryChange} onEnable={() => props.onToggle(true)} />
        ) : props.tab === 'versions' ? (
          <PluginVersionsBody plugin={plugin} />
        ) : props.tab === 'settings' ? (
          <PluginSettingsBody
            plugin={plugin}
            permissions={props.permissions}
            busy={props.busy}
            onToggle={() => props.onToggle(!plugin.enabled)}
            onUninstall={props.onUninstall}
            onRefreshHost={props.onRefreshHost}
          />
        ) : (
          <PluginOverviewBody plugin={plugin} pages={pages} tools={tools} scopes={scopes} toolExecution={toolExecution} onOpenPage={props.onLaunchPage} />
        )}
      </div>
    </section>
  )
}

function PluginOverviewBody(props: { plugin: MyPlugin; pages: MyPluginPage[]; tools: MyPlugin['tools']; scopes: string[]; toolExecution: string; onOpenPage: (page: MyPluginPage) => void }) {
  const plugin = props.plugin
  return (
    <div className="plugin-overview">
      <section className="plugin-block">
        <h3>插件概况</h3>
        <div className="plugin-kv">
          <div><span>版本</span><strong>v{plugin.version || '—'}</strong></div>
          <div><span>格式</span><strong>{plugin.format === 'dsh' ? 'DSH 插件' : 'EAB 插件'}</strong></div>
          <div><span>作者</span><strong>{plugin.author || '未知作者'}</strong></div>
          <div><span>许可证</span><strong>{plugin.license || '未声明'}</strong></div>
          <div><span>关键词</span><strong>{(plugin.keywords || []).join('、') || '—'}</strong></div>
          <div><span>权限需求</span><strong>{props.scopes.length ? props.scopes.join('、') : '未声明 · 继承服务权限'}</strong></div>
        </div>
        <div className="plugin-page-list">
          <span>贡献页面</span>
          <div>{props.pages.length ? props.pages.map((page) => (
            <button key={pageFileKey(page)} className="plugin-btn ghost sm" type="button" disabled={!plugin.enabled} onClick={() => props.onOpenPage(page)}>{page.title || page.id || pageFileKey(page)}</button>
          )) : <span className="plugin-muted">没有页面入口</span>}</div>
        </div>
      </section>
      <section className="plugin-block">
        <h3>安装与归属</h3>
        <div className="plugin-kv">
          <div><span>归属</span><strong>个人安装（只影响我）</strong></div>
          <div><span>安装方式</span><strong>{sourceLabel(plugin)}</strong></div>
          <div><span>安装时间</span><strong>{formatDate(plugin.install?.installedAt)}</strong></div>
          <div><span>最近更新</span><strong>{formatDate(plugin.install?.updatedAt)}</strong></div>
          <div><span>校验和</span><span className="plugin-mono">{plugin.install?.checksum || plugin.checksum || '—'}</span></div>
        </div>
        <div className="plugin-inject-row">
          <span>工具</span>
          <div>{props.tools.length ? props.tools.map((tool) => <span key={tool.id} className="plugin-chip">{tool.name}</span>) : <span className="plugin-muted">没有注册工具</span>}</div>
        </div>
      </section>
      <section className="plugin-block">
        <h3>运行状态</h3>
        <div className="plugin-kv">
          <div><span>启用状态</span><strong>{pluginStatusOf(plugin).label}</strong></div>
          <div><span>对话模型</span><strong>{props.tools.length ? `${props.tools.length} 个工具 · ${props.tools.filter((tool) => tool.available).length} 个已授权` : '没有工具，只提供页面'}</strong></div>
          <div><span>DSH 宿主</span><strong>{plugin.format === 'dsh' ? (plugin.host?.loaded ? '已运行' : plugin.host?.error || '未运行') : '不需要'}</strong></div>
          <div><span>工具执行</span><strong>{props.toolExecution}</strong></div>
          {plugin.host?.toolExecution === 'process' && <div><span>执行边界</span><strong>继承服务权限 · 仅项目命令走 OS 沙箱</strong></div>}
        </div>
        
      </section>
    </div>
  )
}

function PluginPagesBody(props: {
  plugin: MyPlugin
  activePage: MyPluginPage | undefined
  permissions: PluginPermissions
  busy: boolean
  onSelectPage: (key: string) => void
  onLaunchPage: (page: MyPluginPage) => void
  onToggle: () => void
}) {
  const plugin = props.plugin
  const pages = plugin.pages || []
  if (!plugin.valid) {
    return <div className="plugin-page-blocked"><strong>插件清单无效</strong><span>{plugin.error || '无法读取插件页面'}</span></div>
  }
  if (!plugin.enabled) {
    return (
      <>
        <div className="plugin-page-blocked">
          <div><strong>插件已停用</strong></div>
          <button className="plugin-btn primary sm" type="button" disabled={props.busy || !props.permissions.configure} onClick={props.onToggle}>启用插件</button>
        </div>
        {!props.permissions.configure && <PermissionNote actions={['启停个人插件']} />}
      </>
    )
  }
  if (!pages.length) {
    return 
  }
  const active = props.activePage || pages[0]
  return (
    <>
      {pages.length > 1 && (
        <div className="plugin-page-switch">
          {pages.map((page) => (
            <button
              key={pageFileKey(page)}
              className={`plugin-page-tab${pageFileKey(page) === pageFileKey(active) ? ' is-active' : ''}`}
              type="button"
              onClick={() => props.onSelectPage(pageFileKey(page))}
            >
              {page.title || page.id || pageFileKey(page)}
            </button>
          ))}
        </div>
      )}
      <div className="plugin-page-launch">
        <span className="plugin-page-launch-mark">{(active.title || plugin.name || 'P').slice(0, 1).toUpperCase()}</span>
        <div className="plugin-page-launch-copy">
          <strong>{active.title || active.id || pageFileKey(active)}</strong>
          <span>{active.kind === 'dsh-client' ? 'DSH 页面' : 'EAB 页面'} · 服务端渲染</span>
        </div>
        <button className="plugin-btn primary sm" type="button" onClick={() => props.onLaunchPage(active)}>打开页面</button>
      </div>
      <div className="plugin-page-address">
        <span>页面地址</span>
        <code>{active.kind === 'dsh-client' ? `plugin-kernel.html · ${pageFileKey(active)}` : `/plugins/assets/${plugin.id}/${pageFileKey(active)}`}</code>
      </div>
    </>
  )
}

function PluginToolsBody(props: { client: Client; plugin: MyPlugin; permissions: PluginPermissions; busy: boolean; focusTool: { toolId: string; key: number } | null; historyVersion: number; onHistoryChange: () => void; onEnable: () => void }) {
  const tools = props.plugin.tools || []
  const [openToolId, setOpenToolId] = useState('')
  function runnerTarget(index: number) {
    const article = document.getElementById(`plugin-tool-${index}`)
    if (!article) return null
    const runner = article.querySelector<HTMLElement>('.plugin-tool-runner')
    return runner?.querySelector<HTMLElement>('input:not([disabled]),textarea:not([disabled]),select:not([disabled])')
      || runner?.querySelector<HTMLElement>('button[type="submit"]:not([disabled])')
      || article.querySelector<HTMLElement>('.ws-tool-run')
      || null
  }
  useEffect(() => {
    if (!props.focusTool) return
    const index = tools.findIndex((tool) => tool.id === props.focusTool?.toolId)
    if (index < 0) return
    setOpenToolId(props.focusTool.toolId)
    const timer = window.setTimeout(() => {
      const article = document.getElementById(`plugin-tool-${index}`)
      if (!article) {
        document.querySelector<HTMLElement>('.plugin-page-blocked button:not([disabled])')?.focus({ preventScroll: true })
        return
      }
      article.scrollIntoView({ block: 'center' })
      runnerTarget(index)?.focus({ preventScroll: true })
    }, 80)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusTool?.key])
  useEffect(() => {
    if (!props.plugin.enabled || !openToolId) return
    const index = tools.findIndex((tool) => tool.id === openToolId)
    if (index < 0) return
    const timer = window.setTimeout(() => runnerTarget(index)?.focus({ preventScroll: true }), 0)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.plugin.enabled])
  if (!props.plugin.enabled) {
    return (
      <>
        <div className="plugin-page-blocked">
          <div><strong>插件已停用</strong></div>
          <button className="plugin-btn primary sm" type="button" disabled={props.busy || !props.permissions.configure} onClick={props.onEnable}>启用插件</button>
        </div>
        {!props.permissions.configure && <PermissionNote actions={['启停个人插件']} />}
      </>
    )
  }
  if (!tools.length) {
    return 
  }
  return (
    <>
      
      {!props.permissions.invokeTools && <PermissionNote actions={['调用插件工具']} />}
      <div className="ws-tool-list">
        {tools.map((tool, index) => {
          const properties = tool.input?.properties && typeof tool.input.properties === 'object' ? tool.input.properties : {}
          const required = Array.isArray(tool.input?.required) ? tool.input.required : []
          const open = openToolId === tool.id
          const canRun = props.permissions.invokeTools && tool.available
          return (
            <article id={`plugin-tool-${index}`} className={`ws-tool-row${open ? ' is-open' : ''}`} key={tool.id}>
              <div className="ws-tool-main">
                <div className="ws-tool-head">
                  <code>{tool.name}</code>
                  {(() => {
                    const blockedLabel = !props.permissions.invokeTools ? '角色无调用权限' : !tool.available ? '工具不可用' : ''
                    return <span className={`plugin-pill ${blockedLabel ? 'warn' : 'ok'}`}>{blockedLabel || '本人可用'}</span>
                  })()}
                  <button
                    className="plugin-btn ghost sm ws-tool-run"
                    type="button"
                    aria-expanded={open}
                    aria-controls={`plugin-tool-runner-${index}`}
                    disabled={props.busy || !canRun}
                    title={!props.permissions.invokeTools ? '当前角色没有调用插件工具的权限' : !tool.available ? '当前账号不可使用这个工具' : undefined}
                    onClick={() => setOpenToolId((current) => current === tool.id ? '' : tool.id)}
                  >{open ? '收起' : '运行'}</button>
                </div>
                <p>{tool.description || '没有描述'}</p>
                {!open && <div className="ws-tool-params">
                  {Object.keys(properties).length ? Object.keys(properties).map((name) => (
                    <span className="plugin-chip" key={name}>{name}{required.includes(name) ? ' · 必填' : ''}</span>
                  )) : <span className="plugin-muted">无参数</span>}
                </div>}
              </div>
              <span className="ws-tool-id plugin-mono">{tool.id}</span>
              <PluginToolRunner id={`plugin-tool-runner-${index}`} client={props.client} tool={tool} hidden={!open} historyVersion={props.historyVersion} onHistoryChange={props.onHistoryChange} />
            </article>
          )
        })}
      </div>
    </>
  )
}

interface PluginToolRunRecord {
  id: string
  at: number
  durationMs: number
  mode: 'form' | 'json'
  args: Record<string, unknown>
  values: Record<string, string>
  jsonText: string
  status: 'done' | 'failed'
  error: string
  result: unknown
}

interface PluginToolHistoryEntry {
  toolId: string
  pluginId: string
  pluginName: string
  toolName: string
  record: PluginToolRunRecord
}

interface PluginToolImportGroup {
  toolId: string
  records: PluginToolRunRecord[]
}

interface PluginToolImportPreview {
  total: number
  added: number
  duplicate: number
  overflow: number
  tools: number
  blocked: boolean
}

const PLUGIN_TOOL_RUN_LIMIT = 5
const PLUGIN_TOOL_HISTORY_TOOL_LIMIT = 200
interface PluginToolRunSearchField {
  label: string
  text: string
}
interface PluginToolRunSearchIndex {
  text: string
  fields: PluginToolRunSearchField[]
}
const pluginToolRunSearchCache = new WeakMap<PluginToolRunRecord, PluginToolRunSearchIndex>()
const pluginToolRunHistory = new Map<string, PluginToolRunRecord[]>()

function pluginToolRunFieldText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

function pluginToolRunSearchFieldText(record: PluginToolRunRecord, field: 'args' | 'error' | 'result'): string {
  if (field === 'args') return pluginToolRunFieldText(record.args)
  if (field === 'error') return pluginToolRunFieldText(record.error)
  return pluginToolRunFieldText(record.result)
}

function pluginToolRunSearchIndex(record: PluginToolRunRecord): PluginToolRunSearchIndex {
  const cached = pluginToolRunSearchCache.get(record)
  if (cached) return cached
  const fields: PluginToolRunSearchField[] = []
  const addField = (label: string, value: string) => {
    const text = value.trim().toLowerCase()
    if (text) fields.push({ label, text })
  }
  addField('参数', [pluginToolRunFieldText(record.args), pluginToolRunFieldText(record.values)].filter(Boolean).join(' '))
  addField('错误', pluginToolRunFieldText(record.error))
  addField('结果', pluginToolRunFieldText(record.result))
  addField('JSON', record.jsonText)
  const index: PluginToolRunSearchIndex = {
    fields,
    text: [
      record.status === 'failed' ? '失败' : '完成',
      record.mode === 'form' ? '表单' : 'JSON',
      ...fields.map((field) => field.text),
    ].join(' ').toLowerCase(),
  }
  pluginToolRunSearchCache.set(record, index)
  return index
}

function pluginToolRunSearchText(record: PluginToolRunRecord): string {
  return pluginToolRunSearchIndex(record).text
}

function pluginToolRunHiddenHitFields(record: PluginToolRunRecord, tokens: string[], visibleText: string): string {
  const visible = visibleText.toLowerCase()
  const missing = tokens.filter((token) => !visible.includes(token))
  if (!missing.length) return ''
  const labels = new Set<string>()
  for (const field of pluginToolRunSearchIndex(record).fields) {
    if (missing.some((token) => field.text.includes(token))) labels.add(field.label)
  }
  const modeLabel = record.mode === 'form' ? '表单' : 'JSON'
  if (missing.some((token) => modeLabel.toLowerCase().includes(token))) labels.add(modeLabel)
  return Array.from(labels).join(' · ')
}

function pluginToolSearchHighlight(text: string, tokens: string[]): ReactNode {
  if (!tokens.length || !text) return text
  const lower = text.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (const token of tokens) {
    let from = 0
    while (ranges.length < 200) {
      const at = lower.indexOf(token, from)
      if (at < 0) break
      ranges.push([at, at + token.length])
      from = at + token.length
    }
  }
  if (!ranges.length) return text
  ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1])
  const merged: Array<[number, number]> = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) nodes.push(text.slice(cursor, start))
    nodes.push(<mark className="plugins-history-hit" key={`hit-${start}`}>{text.slice(start, end)}</mark>)
    cursor = end
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return nodes
}

function pluginToolScrollDetailHit(detail: HTMLElement, mark: HTMLElement) {
  const code = mark.closest<HTMLElement>('.plugins-history-detail-code')
  if (code) {
    const codeRect = code.getBoundingClientRect()
    const markRect = mark.getBoundingClientRect()
    const offset = markRect.top - codeRect.top + code.scrollTop
    const target = offset - (code.clientHeight - markRect.height) / 2
    code.scrollTop = Math.min(Math.max(0, target), Math.max(0, code.scrollHeight - code.clientHeight))
  }
  const list = detail.closest<HTMLElement>('.plugins-history-list')
  const item = detail.closest<HTMLElement>('.plugins-history-item')
  if (list && item && item.getBoundingClientRect().height <= list.clientHeight) {
    item.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  } else {
    mark.closest<HTMLElement>('.plugins-history-detail-section')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}
let pluginToolHistoryHydration: Promise<void> | null = null
let pluginToolHistorySaveChain: Promise<void> = Promise.resolve()

export function hydratePluginToolRunHistory(): Promise<void> {
  if (pluginToolHistoryHydration) return pluginToolHistoryHydration
  const bridge = desktopBridge()
  if (!bridge?.loadRunHistory) return Promise.resolve()
  pluginToolHistoryHydration = bridge.loadRunHistory()
    .then((loaded) => {
      if (!loaded?.ok) {
        if (loaded?.error) console.warn('[EAB] load plugin run history failed', loaded.error)
        return
      }
      for (const entry of Array.isArray(loaded.entries) ? loaded.entries : []) {
        if (!entry || typeof entry.toolId !== 'string' || !entry.toolId.trim()) continue
        if (!Array.isArray(entry.records)) continue
        const records = entry.records
          .map((value, index) => pluginToolStoredRecord(value, index))
          .filter((record): record is PluginToolRunRecord => Boolean(record))
          .slice(0, PLUGIN_TOOL_RUN_LIMIT)
        if (records.length) pluginToolRunHistory.set(entry.toolId, records)
      }
    })
    .catch((error) => console.warn('[EAB] load plugin run history failed', error))
  return pluginToolHistoryHydration
}

function persistPluginToolRunHistory() {
  const bridge = desktopBridge()
  if (!bridge?.saveRunHistory) return
  const entries = Array.from(pluginToolRunHistory.entries())
    .filter(([, records]) => records.length > 0)
    .map(([toolId, records]) => ({ toolId, records: records.slice(0, PLUGIN_TOOL_RUN_LIMIT) }))
    .slice(0, PLUGIN_TOOL_HISTORY_TOOL_LIMIT)
  const payload = { version: 1 as const, entries }
  pluginToolHistorySaveChain = pluginToolHistorySaveChain
    .catch(() => undefined)
    .then(async () => {
      const saved = await bridge.saveRunHistory?.(payload)
      if (saved && saved.ok === false && saved.error) {
        console.warn('[EAB] save plugin run history failed', saved.error)
      }
    })
    .catch((error) => console.warn('[EAB] save plugin run history failed', error))
}

function PluginHistoryPanel(props: {
  entries: PluginToolHistoryEntry[]
  onClose: () => void
  onJump: (pluginId: string, toolId: string) => void
  onClearPlugin: (pluginId: string | null, since: number) => void
  onClearAll: (since: number) => void
  onDeleteRecord: (toolId: string, recordKey: string) => void
  onPreview: (groups: PluginToolImportGroup[]) => PluginToolImportPreview
  onImport: (groups: PluginToolImportGroup[]) => { records: number; tools: number }
}) {
  const [query, setQuery] = useState('')
  const [searchField, setSearchField] = useState<'all' | 'args' | 'error' | 'result'>('all')
  const [status, setStatus] = useState<'all' | 'done' | 'failed'>('all')
  const [pluginFilter, setPluginFilter] = useState('all')
  const [timeRange, setTimeRange] = useState<'all' | 'today' | 'week'>('all')
  const [sortBy, setSortBy] = useState<'time' | 'duration'>('time')
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmAllClear, setConfirmAllClear] = useState(false)
  const [exportState, setExportState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [exportMessage, setExportMessage] = useState('')
  const [exportPath, setExportPath] = useState('')
  const [importState, setImportState] = useState<'idle' | 'importing' | 'preview' | 'done' | 'failed'>('idle')
  const [importMessage, setImportMessage] = useState('')
  const [pendingImport, setPendingImport] = useState<PluginToolImportGroup[] | null>(null)
  const [importPreview, setImportPreview] = useState<PluginToolImportPreview | null>(null)
  const [expandedRecord, setExpandedRecord] = useState('')
  const [detailCopy, setDetailCopy] = useState<{ key: string; field: 'all' | 'args' | 'error' | 'result'; state: 'copied' | 'failed' } | null>(null)
  const [deleteRecordKey, setDeleteRecordKey] = useState('')
  const [detailHitNav, setDetailHitNav] = useState<{ key: string; index: number; total: number } | null>(null)
  const exportTimer = useRef<number | undefined>(undefined)
  const importTimer = useRef<number | undefined>(undefined)
  const detailTimer = useRef<number | undefined>(undefined)
  const searchRef = useRef<HTMLInputElement>(null)
  const importRef = useRef<HTMLButtonElement>(null)
  const exportRef = useRef<HTMLButtonElement>(null)
  const revealRef = useRef<HTMLButtonElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const recordToggleRefs = useRef(new Map<string, HTMLButtonElement>())
  const searchHitOpen = useRef(false)
  const pluginOptions = new Map<string, { key: string; name: string; count: number }>()
  for (const entry of props.entries) {
    const key = entry.pluginId || '__orphan__'
    const current = pluginOptions.get(key)
    if (current) current.count += 1
    else pluginOptions.set(key, { key, name: entry.pluginId ? entry.pluginName : '插件已移除', count: 1 })
  }
  const rangeStart = timeRange === 'today'
    ? new Date().setHours(0, 0, 0, 0)
    : timeRange === 'week'
      ? Date.now() - 7 * 24 * 60 * 60 * 1000
      : 0
  const scoped = props.entries.filter((entry) => {
    if (pluginFilter !== 'all') {
      if (pluginFilter === '__orphan__' ? entry.pluginId : entry.pluginId !== pluginFilter) return false
    }
    return entry.record.at >= rangeStart
  })
  useEffect(() => {
    if (pluginFilter !== 'all' && !pluginOptions.has(pluginFilter)) setPluginFilter('all')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.entries, pluginFilter])
  useEffect(() => {
    setConfirmClear(false)
    setConfirmAllClear(false)
    setExportMessage('')
    setExportPath('')
    setExpandedRecord('')
    setDetailCopy(null)
    setDeleteRecordKey('')
    setDetailHitNav(null)
  }, [query, status, pluginFilter, timeRange, sortBy, searchField])
  useEffect(() => () => {
    if (exportTimer.current) window.clearTimeout(exportTimer.current)
    if (importTimer.current) window.clearTimeout(importTimer.current)
    if (detailTimer.current) window.clearTimeout(detailTimer.current)
  }, [])
  useEffect(() => {
    searchRef.current?.focus()
  }, [])
  useEffect(() => {
    if (importState !== 'preview') return
    const frame = window.requestAnimationFrame(() => {
      const actions = previewRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])')
      actions?.[actions.length - 1]?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [importState])
  useEffect(() => {
    function focusables() {
      const panel = panelRef.current
      if (!panel) return []
      return Array.from(panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])',
      )).filter((node) => node.offsetParent !== null)
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Tab') {
        const list = focusables()
        if (!list.length) return
        const active = document.activeElement as HTMLElement | null
        const inside = Boolean(active && panelRef.current?.contains(active))
        if (event.shiftKey) {
          if (!inside || active === list[0]) {
            event.preventDefault()
            list[list.length - 1].focus()
          }
        } else if (!inside || active === list[list.length - 1]) {
          event.preventDefault()
          list[0].focus()
        }
        return
      }
      if (event.key !== 'Escape') return
      if (event.isComposing) return
      event.preventDefault()
      if (importState === 'preview') {
        cancelImportPreview()
        window.requestAnimationFrame(() => importRef.current?.focus())
        return
      }
      if (deleteRecordKey) {
        setDeleteRecordKey('')
        return
      }
      if (confirmAllClear) {
        setConfirmAllClear(false)
        return
      }
      if (confirmClear) {
        setConfirmClear(false)
        return
      }
      if (expandedRecord) {
        const key = expandedRecord
        const fromSearch = searchHitOpen.current
        searchHitOpen.current = false
        if (detailTimer.current) window.clearTimeout(detailTimer.current)
        setExpandedRecord('')
        setDetailCopy(null)
        setDetailHitNav(null)
        requestAnimationFrame(() => {
          if (fromSearch) searchRef.current?.focus()
          else recordToggleRefs.current.get(key)?.focus()
        })
        return
      }
      if (query.trim()) {
        searchHitOpen.current = false
        setQuery('')
        focusOverviewSearch()
        return
      }
      props.onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [props.onClose, confirmAllClear, confirmClear, deleteRecordKey, expandedRecord, query, importState])
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const searchKey = tokens.join(' ')
  const searched = scoped.filter((entry) => {
    if (!tokens.length) return true
    if (searchField !== 'all') {
      const fieldText = pluginToolRunSearchFieldText(entry.record, searchField).toLowerCase()
      return tokens.every((token) => fieldText.includes(token))
    }
    const haystack = `${entry.toolName} ${entry.pluginName} ${entry.toolId} ${pluginToolRunSearchText(entry.record)}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
  const done = searched.filter((entry) => entry.record.status === 'done').length
  const failed = searched.length - done
  useEffect(() => {
    if (!expandedRecord || !searchKey) return
    const frame = window.requestAnimationFrame(() => {
      const detail = detailRef.current
      if (!detail) return
      const marks = Array.from(detail.querySelectorAll<HTMLElement>('.plugins-history-hit'))
      if (!marks.length) {
        setDetailHitNav(null)
        return
      }
      setDetailHitNav(marks.length > 1 ? { key: expandedRecord, index: 0, total: marks.length } : null)
      pluginToolScrollDetailHit(detail, marks[0])
    })
    return () => window.cancelAnimationFrame(frame)
  }, [expandedRecord, searchKey])
  useEffect(() => {
    const detail = detailRef.current
    if (!detail || !detailHitNav || detailHitNav.key !== expandedRecord) return
    const marks = Array.from(detail.querySelectorAll<HTMLElement>('.plugins-history-hit'))
    marks.forEach((mark, index) => mark.classList.toggle('is-current', index === detailHitNav.index))
  }, [detailHitNav, expandedRecord])
  useEffect(() => {
    if (!detailHitNav || detailHitNav.key !== expandedRecord || detailHitNav.total < 2) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      event.stopPropagation()
      moveDetailHit(event.key === 'ArrowDown' ? 1 : -1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [detailHitNav, expandedRecord])
  const visible = searched.filter((entry) => {
    if (status !== 'all' && entry.record.status !== status) return false
    return true
  }).sort((a, b) => sortBy === 'duration'
    ? (b.record.durationMs - a.record.durationMs) || (b.record.at - a.record.at)
    : b.record.at - a.record.at)
  const hasActiveFilter = Boolean(query.trim()) || searchField !== 'all' || status !== 'all' || pluginFilter !== 'all' || timeRange !== 'all'
  const selectedOption = pluginFilter === 'all' ? null : pluginOptions.get(pluginFilter)
  const importPreviewSummary = importPreview
    ? importPreview.blocked
      ? `导入后工具数超过上限 ${PLUGIN_TOOL_HISTORY_TOOL_LIMIT}`
      : importPreview.added > 0
        ? [
            `新增 ${importPreview.added} 条`,
            importPreview.duplicate > 0 ? `重复 ${importPreview.duplicate} 条` : '',
            importPreview.overflow > 0 ? `超限 ${importPreview.overflow} 条` : '',
          ].filter(Boolean).join(' · ')
        : '没有可新增的记录'
    : ''
  function focusOverviewSearch() {
    window.requestAnimationFrame(() => searchRef.current?.focus())
  }

  function openSearchHit(direction: 1 | -1) {
    if (!query.trim() || !visible.length) return
    const currentIndex = visible.findIndex((entry) => `${entry.toolId}-${pluginToolRunKey(entry.record)}` === expandedRecord)
    const nextIndex = currentIndex === -1
      ? direction > 0 ? 0 : visible.length - 1
      : (currentIndex + direction + visible.length) % visible.length
    const entry = visible[nextIndex]
    if (detailTimer.current) window.clearTimeout(detailTimer.current)
    searchHitOpen.current = true
    setDetailCopy(null)
    setDetailHitNav(null)
    setDeleteRecordKey('')
    setConfirmClear(false)
    setConfirmAllClear(false)
    setExpandedRecord(`${entry.toolId}-${pluginToolRunKey(entry.record)}`)
  }

  function clearSearch() {
    setQuery('')
    focusOverviewSearch()
  }

  function resetOverviewFilters() {
    setQuery('')
    setSearchField('all')
    setStatus('all')
    setPluginFilter('all')
    setTimeRange('all')
    focusOverviewSearch()
  }

  function clearSelectedPlugin() {
    if (!selectedOption) return
    if (!confirmClear) {
      setConfirmClear(true)
      setConfirmAllClear(false)
      setDeleteRecordKey('')
      return
    }
    props.onClearPlugin(selectedOption.key === '__orphan__' ? null : selectedOption.key, rangeStart)
    setPluginFilter('all')
    setTimeRange('all')
    setConfirmClear(false)
    setExpandedRecord('')
    setDetailCopy(null)
    setDeleteRecordKey('')
    focusOverviewSearch()
  }

  function clearAllRecords() {
    if (!scoped.length) return
    if (!confirmAllClear) {
      setConfirmAllClear(true)
      setConfirmClear(false)
      setDeleteRecordKey('')
      return
    }
    props.onClearAll(rangeStart)
    setTimeRange('all')
    setStatus('all')
    setQuery('')
    setSearchField('all')
    setConfirmAllClear(false)
    setConfirmClear(false)
    setExportMessage('')
    setExportPath('')
    setExpandedRecord('')
    setDetailCopy(null)
    setDeleteRecordKey('')
    focusOverviewSearch()
  }

  function overviewExportFileName() {
    const now = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    const statusLabel = status === 'all' ? '全部' : status === 'done' ? '完成' : '失败'
    return `EAB-运行总览-${statusLabel}-${stamp}.json`
  }

  async function exportOverview() {
    if (!visible.length || exportState === 'saving') return
    const bridge = desktopBridge()
    if (!bridge?.saveTextFile) {
      setExportState('failed')
      setExportMessage('当前环境不支持系统另存为')
      window.requestAnimationFrame(() => exportRef.current?.focus())
      return
    }
    setExportState('saving')
    setExportMessage('')
    setExportPath('')
    try {
      const saved = await bridge.saveTextFile({
        text: JSON.stringify({
          version: 1,
          scope: {
            plugin: selectedOption?.key === '__orphan__' ? 'orphan' : selectedOption?.key || 'all',
            pluginName: selectedOption?.name || '全部插件',
            range: timeRange,
            rangeStart: rangeStart ? new Date(rangeStart).toISOString() : null,
            status,
            query: query.trim(),
          },
          exportedAt: new Date().toISOString(),
          records: visible.map((entry) => pluginToolOverviewRecord(entry)),
        }, null, 2),
        defaultName: overviewExportFileName(),
      })
      if (saved?.canceled) {
        setExportState('idle')
        window.requestAnimationFrame(() => exportRef.current?.focus())
        return
      }
      if (!saved?.ok || !saved.path) {
        setExportState('failed')
        setExportMessage(saved?.error || '写入文件失败')
        window.requestAnimationFrame(() => exportRef.current?.focus())
        return
      }
      setExportPath(saved.path)
      setExportState('saved')
      if (exportTimer.current) window.clearTimeout(exportTimer.current)
      exportTimer.current = window.setTimeout(() => setExportState('idle'), 1600)
      window.requestAnimationFrame(() => revealRef.current?.focus())
    } catch (failed) {
      setExportState('failed')
      setExportMessage((failed as Error).message || '导出运行记录失败')
      window.requestAnimationFrame(() => exportRef.current?.focus())
    }
  }

  async function revealOverviewExport() {
    if (!exportPath) return
    const bridge = desktopBridge()
    if (!bridge?.revealPath) {
      setExportMessage('当前环境不支持在文件夹中显示')
      return
    }
    setExportMessage('')
    try {
      const shown = await bridge.revealPath(exportPath)
      if (!shown?.ok) setExportMessage(shown?.error || '无法打开文件夹')
    } catch (failed) {
      setExportMessage((failed as Error).message || '无法打开文件夹')
    }
  }

  async function importOverview() {
    if (importState === 'importing' || importState === 'preview') return
    const bridge = desktopBridge()
    if (!bridge?.openTextFile) {
      setImportState('failed')
      setImportMessage('当前环境不支持导入运行记录')
      return
    }
    if (importTimer.current) window.clearTimeout(importTimer.current)
    setImportState('importing')
    setImportMessage('')
    try {
      const picked = await bridge.openTextFile()
      if (picked?.canceled) {
        setImportState('idle')
        return
      }
      if (!picked?.ok || !picked.text) throw new Error(picked?.error || '无法读取运行记录文件')
      const groups = pluginToolOverviewImport(picked.text)
      const preview = props.onPreview(groups)
      setPendingImport(groups)
      setImportPreview(preview)
      setImportState('preview')
    } catch (failed) {
      setImportState('failed')
      setImportMessage((failed as Error).message || '导入运行记录失败')
    }
  }

  function cancelImportPreview() {
    if (importTimer.current) window.clearTimeout(importTimer.current)
    setPendingImport(null)
    setImportPreview(null)
    setImportState('idle')
    setImportMessage('')
  }

  function confirmImportPreview() {
    if (!pendingImport || !importPreview || importPreview.blocked || importPreview.added <= 0) return
    if (importTimer.current) window.clearTimeout(importTimer.current)
    setImportState('importing')
    setImportMessage('')
    try {
      const imported = props.onImport(pendingImport)
      setQuery('')
      setStatus('all')
      setPluginFilter('all')
      setTimeRange('all')
      setConfirmClear(false)
      setExpandedRecord('')
      setDetailCopy(null)
      setDeleteRecordKey('')
      setDetailHitNav(null)
      setPendingImport(null)
      setImportPreview(null)
      setImportState('done')
      setImportMessage(`已新增 ${imported.records} 条记录，涉及 ${imported.tools} 个工具`)
      importTimer.current = window.setTimeout(() => {
        setImportState('idle')
        setImportMessage('')
      }, 2400)
      window.requestAnimationFrame(() => searchRef.current?.focus())
    } catch (failed) {
      setPendingImport(null)
      setImportPreview(null)
      setImportState('failed')
      setImportMessage((failed as Error).message || '导入运行记录失败')
      window.requestAnimationFrame(() => importRef.current?.focus())
    }
  }

  async function copyDetailText(key: string, field: 'all' | 'args' | 'error' | 'result', text: string) {
    if (detailTimer.current) window.clearTimeout(detailTimer.current)
    try {
      await pluginToolCopyText(text)
      setDetailCopy({ key, field, state: 'copied' })
    } catch {
      setDetailCopy({ key, field, state: 'failed' })
    }
    detailTimer.current = window.setTimeout(() => setDetailCopy(null), 1600)
  }
  function copyRecordDetail(key: string, entry: PluginToolHistoryEntry) {
    return copyDetailText(key, 'all', pluginToolOverviewRecordJson(entry))
  }
  function toggleRecordDetail(key: string, open: boolean) {
    if (detailTimer.current) window.clearTimeout(detailTimer.current)
    searchHitOpen.current = false
    setDetailCopy(null)
    setDeleteRecordKey('')
    setDetailHitNav(null)
    setExpandedRecord(open ? '' : key)
  }

  function moveDetailHit(direction: -1 | 1) {
    const detail = detailRef.current
    if (!detail || !detailHitNav || detailHitNav.key !== expandedRecord) return
    const marks = Array.from(detail.querySelectorAll<HTMLElement>('.plugins-history-hit'))
    if (marks.length < 2) return
    const index = (detailHitNav.index + direction + marks.length) % marks.length
    setDetailHitNav({ key: expandedRecord, index, total: marks.length })
    pluginToolScrollDetailHit(detail, marks[index])
  }

  function deleteRecord(key: string, entry: PluginToolHistoryEntry) {
    if (deleteRecordKey !== key) {
      setDeleteRecordKey(key)
      setConfirmClear(false)
      setConfirmAllClear(false)
      return
    }
    props.onDeleteRecord(entry.toolId, pluginToolRunKey(entry.record))
    setDeleteRecordKey('')
    setExpandedRecord('')
    setDetailCopy(null)
    setDetailHitNav(null)
    if (detailTimer.current) window.clearTimeout(detailTimer.current)
    const index = visible.findIndex((item) => `${item.toolId}-${pluginToolRunKey(item.record)}` === key)
    const neighbour = visible[index + 1] ?? visible[index - 1]
    const nextKey = neighbour ? `${neighbour.toolId}-${pluginToolRunKey(neighbour.record)}` : ''
    window.requestAnimationFrame(() => {
      if (nextKey) recordToggleRefs.current.get(nextKey)?.focus()
      else searchRef.current?.focus()
    })
  }
  return (
    <div
      className="plugins-history-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="plugins-history-title"
      onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose() }}
      onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}
    >
      <div className="plugins-history-panel" ref={panelRef}>
        <span className="sr-only" role="status" aria-live="polite">{detailCopy
          ? detailCopy.state === 'copied'
            ? `已复制${detailCopy.field === 'all' ? '整条记录' : detailCopy.field === 'args' ? '参数' : detailCopy.field === 'error' ? '错误' : '结果'}`
            : '复制失败'
          : ''}</span>
        <div className="plugins-history-head">
          <div className="plugins-history-head-copy">
            <h3 id="plugins-history-title">运行记录</h3>
            <span>{searched.length} 条</span>
          </div>
          <button
            className="plugins-history-import"
            ref={importRef}
            type="button"
            disabled={importState === 'importing' || importState === 'preview'}
            title="导入运行总览 JSON 文件"
            onClick={importOverview}
          >{importState === 'importing' ? '导入中' : '导入'}</button>
          <button className="plugin-btn ghost sm plugins-history-close" type="button" aria-label="关闭运行记录" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </div>
        <div className="plugins-history-toolbar">
          <div className="plugins-history-search">
            <Icon name="search" />
            <input
              ref={searchRef}
              value={query}
              aria-label="搜索工具、插件或记录内容"
              placeholder="搜索工具、插件或记录内容"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                event.preventDefault()
                openSearchHit(event.shiftKey ? -1 : 1)
              }}
            />
            {query && (
              <button
                className="plugins-history-search-clear"
                type="button"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={clearSearch}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
          <select
            className="plugins-history-field"
            value={searchField}
            aria-label="搜索字段"
            onChange={(event) => setSearchField(event.target.value as 'all' | 'args' | 'error' | 'result')}
          >
            <option value="all">全部字段</option>
            <option value="args">参数</option>
            <option value="error">错误</option>
            <option value="result">结果</option>
          </select>
          <div className="plugins-history-tabs" role="group" aria-label="运行状态筛选">
            {([['all', '全部', searched.length], ['done', '完成', done], ['failed', '失败', failed]] as const).map(([value, label, count]) => (
              <button
                className={`plugins-history-tab${status === value ? ' is-active' : ''}`}
                type="button"
                key={value}
                aria-pressed={status === value}
                onClick={() => setStatus(value)}
              >{label} {count}</button>
            ))}
          </div>
        </div>
        {importState === 'preview' && importPreview && (
          <div className="plugins-history-import-preview" ref={previewRef}>
            <span aria-live="polite">{importPreviewSummary}</span>
            <div className="plugins-history-import-preview-actions">
              <button className="plugin-btn ghost sm" type="button" onClick={cancelImportPreview}>取消</button>
              {importPreview.added > 0 && !importPreview.blocked && (
                <button className="plugin-btn primary sm" type="button" onClick={confirmImportPreview}>导入 {importPreview.added} 条</button>
              )}
            </div>
          </div>
        )}
        {importMessage && (
          <div
            className={`plugins-history-import-note${importState === 'failed' ? ' is-error' : ''}`}
            role={importState === 'failed' ? 'alert' : 'status'}
          >{importMessage}</div>
        )}
        {props.entries.length > 0 && (
          <div className="plugins-history-scope">
            <select
              value={pluginFilter}
              aria-label="按插件筛选运行记录"
              onChange={(event) => setPluginFilter(event.target.value)}
            >
              <option value="all">全部插件</option>
              {Array.from(pluginOptions.values()).map((option) => (
                <option key={option.key} value={option.key}>{option.name} ({option.count})</option>
              ))}
            </select>
            <select
              className="plugins-history-range"
              value={timeRange}
              aria-label="按时间范围筛选运行记录"
              onChange={(event) => setTimeRange(event.target.value as 'all' | 'today' | 'week')}
            >
              <option value="all">全部时间</option>
              <option value="today">今天</option>
              <option value="week">近 7 天</option>
            </select>
            <select
              className="plugins-history-sort"
              value={sortBy}
              aria-label="运行记录排序"
              onChange={(event) => setSortBy(event.target.value as 'time' | 'duration')}
            >
              <option value="time">最新在前</option>
              <option value="duration">耗时最长在前</option>
            </select>
            {(visible.length > 0 || scoped.length > 0) && (
              <div className="plugins-history-actions">
                {visible.length > 0 && (
                  <button
                    className="plugins-history-export"
                    ref={exportRef}
                    type="button"
                    disabled={exportState === 'saving'}
                    aria-live="polite"
                    title={exportPath || '导出当前筛选记录为 JSON 文件'}
                    onClick={exportOverview}
                  >{exportState === 'saving' ? '导出中' : exportState === 'saved' ? '已导出' : exportState === 'failed' ? '导出失败' : '导出'}</button>
                )}
                {!selectedOption && scoped.length > 0 && (
                  <button
                    className={`plugins-history-clear${confirmAllClear ? ' is-confirming' : ''}`}
                    type="button"
                    title="清空当前时间范围内的全部运行记录"
                    onClick={clearAllRecords}
                    onBlur={() => setConfirmAllClear(false)}
                  >{confirmAllClear ? `确认清空 ${scoped.length} 条` : `清空全部 ${scoped.length} 条`}</button>
                )}
                {selectedOption && scoped.length > 0 && (
                  <button
                    className={`plugins-history-clear${confirmClear ? ' is-confirming' : ''}`}
                    type="button"
                    onClick={clearSelectedPlugin}
                    onBlur={() => setConfirmClear(false)}
                  >{confirmClear ? `确认清空 ${scoped.length} 条` : selectedOption.key === '__orphan__' ? `清空移除记录 ${scoped.length} 条` : `清空此插件 ${scoped.length} 条`}</button>
                )}
              </div>
            )}
          </div>
        )}
        {exportPath && (
          <div className="plugins-history-export-note is-file" role="status">
            <span className="plugin-tool-history-file" title={exportPath}>{pluginToolSavedFileName(exportPath)}</span>
            <button className="plugin-tool-history-file-action" ref={revealRef} type="button" onClick={revealOverviewExport}>打开文件夹</button>
          </div>
        )}
        {exportMessage && <div className="plugins-history-export-note is-error" role="alert">{exportMessage}</div>}
        <div className="plugins-history-list">
          {visible.map((entry) => {
            const key = `${entry.toolId}-${pluginToolRunKey(entry.record)}`
            const detailOpen = expandedRecord === key
            const statusLabel = entry.record.status === 'done' ? '完成' : '失败'
            const argsText = pluginToolRunArgs(entry.record.args)
            const metaTokens = searchField === 'all' ? tokens : []
            const argsTokens = searchField === 'all' || searchField === 'args' ? tokens : []
            const errorTokens = searchField === 'all' || searchField === 'error' ? tokens : []
            const resultTokens = searchField === 'all' || searchField === 'result' ? tokens : []
            const visibleHitText = [entry.toolName, entry.pluginName, statusLabel, argsText].join(' ')
            const hiddenHitFields = tokens.length
              ? searchField === 'all'
                ? pluginToolRunHiddenHitFields(entry.record, tokens, visibleHitText)
                : searchField === 'args'
                  ? (tokens.every((token) => argsText.toLowerCase().includes(token)) ? '' : '参数')
                  : searchField === 'error' ? '错误' : '结果'
              : ''
            return (
              <div className={`plugins-history-item${detailOpen ? ' is-open' : ''}`} key={key}>
                <div className="plugins-history-row-wrap">
                  <button
                    className={`plugins-history-row is-${entry.record.status}`}
                    type="button"
                    disabled={!entry.pluginId}
                    title={entry.pluginId ? '打开这个工具的运行记录' : '插件已移除'}
                    onClick={() => props.onJump(entry.pluginId, entry.toolId)}
                  >
                    <span className="plugins-history-main">
                      <span className="plugins-history-title">
                        <strong>{pluginToolSearchHighlight(entry.toolName, metaTokens)}</strong>
                        <span className={`plugin-pill ${entry.record.status === 'done' ? 'ok' : 'warn'}`}>{pluginToolSearchHighlight(statusLabel, metaTokens)}</span>
                        {hiddenHitFields && <span className="plugins-history-hit-field">{hiddenHitFields}</span>}
                      </span>
                      <span className="plugins-history-meta">
                        {pluginToolSearchHighlight(entry.pluginName, metaTokens)} · {pluginToolRunDateTime(entry.record.at)} · {pluginToolRunDuration(entry.record.durationMs)} · {pluginToolSearchHighlight(argsText, argsTokens)}
                      </span>
                    </span>
                    {entry.pluginId && <Icon name="forward" className="plugins-history-jump" />}
                  </button>
                  <button
                    className="plugins-history-detail-toggle"
                    type="button"
                    ref={(node) => {
                      if (node) recordToggleRefs.current.set(key, node)
                      else recordToggleRefs.current.delete(key)
                    }}
                    aria-expanded={detailOpen}
                    aria-label={detailOpen ? '收起运行详情' : '查看运行详情'}
                    title={detailOpen ? '收起参数与结果' : '查看参数与结果'}
                    onClick={() => toggleRecordDetail(key, detailOpen)}
                  >
                    <Icon name="chevron" />
                  </button>
                </div>
                {detailOpen && (
                  <div className="plugins-history-detail" ref={detailRef}>
                    <div className="plugins-history-detail-section">
                      <div className="plugins-history-detail-head">
                        <span className="plugins-history-detail-label">参数</span>
                        {pluginToolHasDetail(entry.record.args) && (
                          <PluginToolDetailCopyButton
                            label="参数"
                            state={detailCopy?.key === key && detailCopy.field === 'args' ? detailCopy.state : null}
                            onCopy={() => copyDetailText(key, 'args', pluginToolDetailText(entry.record.args, '无参数'))}
                          />
                        )}
                      </div>
                      <pre className="plugins-history-detail-code">{pluginToolSearchHighlight(pluginToolDetailText(entry.record.args, '无参数'), argsTokens)}</pre>
                    </div>
                    {entry.record.status === 'failed' && (
                      <div className="plugins-history-detail-section">
                        <div className="plugins-history-detail-head">
                          <span className="plugins-history-detail-label">错误</span>
                          {pluginToolHasDetail(entry.record.error) && (
                            <PluginToolDetailCopyButton
                              label="错误"
                              state={detailCopy?.key === key && detailCopy.field === 'error' ? detailCopy.state : null}
                              onCopy={() => copyDetailText(key, 'error', pluginToolDetailText(entry.record.error, '未返回错误信息'))}
                            />
                          )}
                        </div>
                        <pre className="plugins-history-detail-code is-error">{pluginToolSearchHighlight(pluginToolDetailText(entry.record.error, '未返回错误信息'), errorTokens)}</pre>
                      </div>
                    )}
                    {entry.record.status === 'done' && (
                      <div className="plugins-history-detail-section">
                        <div className="plugins-history-detail-head">
                          <span className="plugins-history-detail-label">结果</span>
                          {pluginToolHasDetail(entry.record.result) && (
                            <PluginToolDetailCopyButton
                              label="结果"
                              state={detailCopy?.key === key && detailCopy.field === 'result' ? detailCopy.state : null}
                              onCopy={() => copyDetailText(key, 'result', pluginToolDetailText(entry.record.result, '无返回'))}
                            />
                          )}
                        </div>
                        <pre className="plugins-history-detail-code">{pluginToolSearchHighlight(pluginToolDetailText(entry.record.result, '无返回'), resultTokens)}</pre>
                      </div>
                    )}
                    <div className="plugins-history-detail-actions">
                      <button
                        className="plugin-btn ghost sm"
                        type="button"
                        aria-live="polite"
                        onClick={() => copyRecordDetail(key, entry)}
                      >{detailCopy?.key === key && detailCopy.field === 'all' ? detailCopy.state === 'copied' ? '已复制' : '复制失败' : '复制 JSON'}</button>
                      {detailHitNav?.key === key && detailHitNav.total > 1 && (
                        <div className="plugins-history-hit-nav" role="group" aria-label="命中定位">
                          <button type="button" aria-label="上一处命中" aria-keyshortcuts="Alt+ArrowUp" title="上一处命中（Alt+↑）" onClick={() => moveDetailHit(-1)}>
                            <Icon name="chevron" className="plugins-history-hit-nav-prev" />
                          </button>
                          <span className="plugins-history-hit-nav-count" aria-live="polite">{detailHitNav.index + 1}/{detailHitNav.total}</span>
                          <button type="button" aria-label="下一处命中" aria-keyshortcuts="Alt+ArrowDown" title="下一处命中（Alt+↓）" onClick={() => moveDetailHit(1)}>
                            <Icon name="chevron" />
                          </button>
                        </div>
                      )}
                      <button
                        className={`plugins-history-record-delete${deleteRecordKey === key ? ' is-confirming' : ''}`}
                        type="button"
                        title="从留档中删除这条运行记录"
                        onClick={() => deleteRecord(key, entry)}
                        onBlur={() => setDeleteRecordKey('')}
                      >{deleteRecordKey === key ? '确认删除' : '删除记录'}</button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
          {!props.entries.length && <div className="plugins-history-empty">还没有运行记录</div>}
          {props.entries.length > 0 && !visible.length && (
            <div className="plugins-history-empty">
              没有匹配的记录
              {hasActiveFilter && (
                <button className="plugins-history-reset" type="button" onClick={resetOverviewFilters}>清除筛选</button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function pluginToolHistoryOverview(plugins: MyPlugin[]): PluginToolHistoryEntry[] {
  const lookup = new Map<string, { pluginId: string; pluginName: string; toolName: string }>()
  for (const plugin of plugins) {
    for (const tool of plugin.tools || []) {
      lookup.set(tool.id, {
        pluginId: plugin.id,
        pluginName: plugin.name || plugin.id,
        toolName: tool.name || tool.id.split(':').pop() || tool.id,
      })
    }
  }
  const entries: PluginToolHistoryEntry[] = []
  for (const [toolId, records] of pluginToolRunHistory) {
    const target = lookup.get(toolId)
    for (const record of records) {
      entries.push({
        toolId,
        pluginId: target?.pluginId || '',
        pluginName: target?.pluginName || '插件已移除',
        toolName: target?.toolName || toolId.split(':').pop() || toolId,
        record,
      })
    }
  }
  return entries.sort((left, right) => right.record.at - left.record.at)
}

function pluginToolRunDateTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function PluginToolRunner(props: { id: string; client: Client; tool: PluginTool; hidden?: boolean; historyVersion: number; onHistoryChange: () => void }) {
  const properties = props.tool.input?.properties && typeof props.tool.input.properties === 'object' ? props.tool.input.properties : {}
  const required = Array.isArray(props.tool.input?.required) ? props.tool.input.required : []
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [name, pluginToolInitialValue(pluginToolProperty(schema), required.includes(name))]),
  ))
  const [mode, setMode] = useState<'form' | 'json'>('form')
  const [jsonText, setJsonText] = useState('')
  const [status, setStatus] = useState<'idle' | 'running' | 'done' | 'failed'>('idle')
  const [error, setError] = useState('')
  const [result, setResult] = useState<unknown>()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [history, setHistory] = useState<PluginToolRunRecord[]>(() => pluginToolRunHistory.get(props.tool.id) || [])
  const [historyFilter, setHistoryFilter] = useState<'all' | 'done' | 'failed'>('all')
  const [historyCopyState, setHistoryCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [historyExportState, setHistoryExportState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [historyExportMessage, setHistoryExportMessage] = useState('')
  const [historyExportPath, setHistoryExportPath] = useState('')
  const [historyImportState, setHistoryImportState] = useState<'idle' | 'importing' | 'done' | 'failed'>('idle')
  const [historyImportMessage, setHistoryImportMessage] = useState('')
  const copyTimer = useRef<number | undefined>(undefined)
  const historyCopyTimer = useRef<number | undefined>(undefined)
  const historyExportTimer = useRef<number | undefined>(undefined)
  const historyImportTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    if (historyCopyTimer.current) window.clearTimeout(historyCopyTimer.current)
    if (historyExportTimer.current) window.clearTimeout(historyExportTimer.current)
    if (historyImportTimer.current) window.clearTimeout(historyImportTimer.current)
  }, [])

  useEffect(() => {
    const next = pluginToolRunHistory.get(props.tool.id) || []
    setHistory(next)
    if (next.length) return
    setHistoryFilter('all')
    setHistoryCopyState('idle')
    setHistoryExportState('idle')
    setHistoryExportMessage('')
    setHistoryExportPath('')
    setHistoryImportState('idle')
    setHistoryImportMessage('')
  }, [props.historyVersion, props.tool.id])

  function clearRun() {
    if (status !== 'idle') {
      setStatus('idle')
      setError('')
      setResult(undefined)
      setCopyState('idle')
    }
  }

  function resetRunner() {
    if (status === 'running') return
    setValues(Object.fromEntries(
      Object.entries(properties).map(([name, schema]) => [name, pluginToolInitialValue(pluginToolProperty(schema), required.includes(name))]),
    ))
    setJsonText('')
    setMode('form')
    setStatus('idle')
    setError('')
    setResult(undefined)
    setCopyState('idle')
  }

  async function copyResult(text: string) {
    try {
      await pluginToolCopyText(text)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  async function copyHistory(records: PluginToolRunRecord[]) {
    if (!records.length) return
    try {
      await pluginToolCopyText(pluginToolHistoryJson(props.tool, historyFilter, records))
      setHistoryCopyState('copied')
    } catch {
      setHistoryCopyState('failed')
    }
    if (historyCopyTimer.current) window.clearTimeout(historyCopyTimer.current)
    historyCopyTimer.current = window.setTimeout(() => setHistoryCopyState('idle'), 1600)
  }

  function resetImportNotice() {
    if (historyImportTimer.current) window.clearTimeout(historyImportTimer.current)
    setHistoryImportState('idle')
    setHistoryImportMessage('')
  }

  function changeHistoryFilter(value: 'all' | 'done' | 'failed') {
    setHistoryFilter(value)
    setHistoryExportState('idle')
    setHistoryExportMessage('')
    setHistoryExportPath('')
    resetImportNotice()
  }

  async function revealExportFile() {
    if (!historyExportPath) return
    const bridge = desktopBridge()
    if (!bridge?.revealPath) {
      setHistoryExportMessage('当前环境不支持在文件夹中显示')
      return
    }
    setHistoryExportMessage('')
    try {
      const shown = await bridge.revealPath(historyExportPath)
      if (!shown?.ok) setHistoryExportMessage(shown?.error || '无法打开文件夹')
    } catch (failed) {
      setHistoryExportMessage((failed as Error).message || '无法打开文件夹')
    }
  }

  async function exportHistory(records: PluginToolRunRecord[]) {
    if (!records.length || status === 'running' || historyExportState === 'saving') return
    const bridge = desktopBridge()
    if (!bridge?.saveTextFile) {
      setHistoryExportState('failed')
      setHistoryExportMessage('当前环境不支持系统另存为')
      return
    }
    setHistoryExportState('saving')
    setHistoryExportMessage('')
    setHistoryExportPath('')
    resetImportNotice()
    try {
      const saved = await bridge.saveTextFile({
        text: pluginToolHistoryJson(props.tool, historyFilter, records),
        defaultName: pluginToolHistoryFileName(props.tool, historyFilter),
      })
      if (saved?.canceled) {
        setHistoryExportState('idle')
        return
      }
      if (!saved?.ok || !saved.path) {
        setHistoryExportState('failed')
        setHistoryExportMessage(saved?.error || '写入文件失败')
        return
      }
      setHistoryExportPath(saved.path)
      setHistoryExportState('saved')
      if (historyExportTimer.current) window.clearTimeout(historyExportTimer.current)
      historyExportTimer.current = window.setTimeout(() => setHistoryExportState('idle'), 1600)
    } catch (failed) {
      setHistoryExportState('failed')
      setHistoryExportMessage((failed as Error).message || '导出运行记录失败')
    }
  }

  async function importHistory() {
    if (status === 'running' || historyImportState === 'importing') return
    const bridge = desktopBridge()
    if (!bridge?.openTextFile) {
      setHistoryImportState('failed')
      setHistoryImportMessage('当前环境不支持导入运行记录')
      return
    }
    if (historyImportTimer.current) window.clearTimeout(historyImportTimer.current)
    setHistoryImportState('importing')
    setHistoryImportMessage('')
    try {
      const picked = await bridge.openTextFile()
      if (picked?.canceled) {
        setHistoryImportState('idle')
        return
      }
      if (!picked?.ok || !picked.text) {
        throw new Error(picked?.error || '无法读取运行记录文件')
      }
      const imported = pluginToolImportHistory(props.tool, picked.text)
      const merged = pluginToolMergeHistory(history, imported)
      setHistory(merged)
      pluginToolRunHistory.set(props.tool.id, merged)
      persistPluginToolRunHistory()
      props.onHistoryChange()
      setHistoryFilter('all')
      setHistoryCopyState('idle')
      setHistoryExportState('idle')
      setHistoryExportMessage('')
      setHistoryExportPath('')
      setHistoryImportState('done')
      const keptNote = imported.length > merged.length ? `，保留最近 ${merged.length} 条` : ''
      setHistoryImportMessage(`已导入 ${imported.length} 条记录${keptNote}`)
      historyImportTimer.current = window.setTimeout(() => {
        setHistoryImportState('idle')
        setHistoryImportMessage('')
      }, 1600)
    } catch (failed) {
      setHistoryImportState('failed')
      setHistoryImportMessage((failed as Error).message || '导入运行记录失败')
    }
  }

  function appendHistory(record: PluginToolRunRecord) {
    setHistoryExportState('idle')
    setHistoryExportMessage('')
    setHistoryExportPath('')
    resetImportNotice()
    const current = pluginToolRunHistory.get(props.tool.id) || history
    const next = [record, ...current].slice(0, PLUGIN_TOOL_RUN_LIMIT)
    setHistory(next)
    pluginToolRunHistory.set(props.tool.id, next)
    persistPluginToolRunHistory()
    props.onHistoryChange()
  }

  function clearHistory() {
    setHistory([])
    setHistoryFilter('all')
    setHistoryCopyState('idle')
    setHistoryExportState('idle')
    setHistoryExportMessage('')
    setHistoryExportPath('')
    resetImportNotice()
    pluginToolRunHistory.set(props.tool.id, [])
    persistPluginToolRunHistory()
    props.onHistoryChange()
  }

  function restoreHistory(record: PluginToolRunRecord) {
    if (status === 'running') return
    setMode(record.mode)
    setValues({ ...record.values })
    setJsonText(record.jsonText)
    setStatus(record.status)
    setError(record.error)
    setResult(record.result)
    setCopyState('idle')
  }

  function changeField(name: string, value: string) {
    setValues((current) => ({ ...current, [name]: value }))
    clearRun()
  }

  function changeJson(value: string) {
    setJsonText(value)
    clearRun()
  }

  function toggleMode() {
    if (status === 'running') return
    const form = document.getElementById(props.id)
    const focusAfter = (target: 'json' | 'field' | 'submit') => window.requestAnimationFrame(() => {
      const node = target === 'json'
        ? form?.querySelector<HTMLElement>('textarea[aria-label="JSON 参数"]')
        : target === 'field'
          ? form?.querySelector<HTMLElement>('input:not([disabled]),textarea:not([disabled]),select:not([disabled])')
            || form?.querySelector<HTMLElement>('button[type="submit"]:not([disabled])')
          : form?.querySelector<HTMLElement>('button[type="submit"]:not([disabled])')
      node?.focus({ preventScroll: true })
    })
    if (mode === 'form') {
      setJsonText(JSON.stringify(pluginToolDraftArgs(properties, values), null, 2))
      setMode('json')
      clearRun()
      focusAfter('json')
      return
    }
    try {
      const args = pluginToolJsonObject(jsonText)
      setValues(pluginToolValuesFromArgs(properties, args))
      setMode('form')
      clearRun()
      focusAfter('field')
    } catch (failed) {
      setStatus('failed')
      setError((failed as Error).message || 'JSON 参数无效')
      focusAfter('json')
    }
  }

  async function run(event: FormEvent) {
    event.preventDefault()
    if (status === 'running') return
    setStatus('running')
    setError('')
    setResult(undefined)
    setCopyState('idle')
    let args: Record<string, unknown>
    try {
      args = mode === 'json'
        ? pluginToolArgsFromJson(properties, required, jsonText)
        : pluginToolArgs(properties, required, values)
    } catch (failed) {
      setStatus('failed')
      setError((failed as Error).message || '参数无效')
      return
    }
    const startedAt = performance.now()
    try {
      const data = await props.client.invokePluginTool(props.tool.id, args)
      setResult(data.result)
      setStatus('done')
      appendHistory({
        id: pluginToolRunId(),
        at: Date.now(),
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        mode,
        args,
        values: { ...values },
        jsonText,
        status: 'done',
        error: '',
        result: data.result,
      })
    } catch (failed) {
      const message = (failed as Error).message || '工具运行失败'
      setStatus('failed')
      setError(message)
      appendHistory({
        id: pluginToolRunId(),
        at: Date.now(),
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        mode,
        args,
        values: { ...values },
        jsonText,
        status: 'failed',
        error: message,
        result: undefined,
      })
    }
  }

  const resultText = result === undefined ? '' : typeof result === 'string' ? result : JSON.stringify(result, null, 2) ?? String(result)
  const historyDone = history.filter((record) => record.status === 'done').length
  const historyFailed = history.length - historyDone
  const visibleHistory = historyFilter === 'all' ? history : history.filter((record) => record.status === historyFilter)
  return (
    <form id={props.id} className="plugin-tool-runner" hidden={props.hidden} onSubmit={run}>
      <div className="plugin-tool-runner-head">
        <strong>运行参数</strong>
        <div className="plugin-tool-runner-tools">
          <button
            className="plugin-btn ghost sm"
            type="button"
            disabled={status === 'running'}
            onClick={resetRunner}
          >重置</button>
          <button
            className="plugin-btn ghost sm plugin-tool-mode"
            type="button"
            disabled={status === 'running'}
            title={mode === 'form' ? '改用 JSON 录入参数' : '回到参数表单'}
            onClick={toggleMode}
          >{mode === 'form' ? 'JSON' : '表单'}</button>
        </div>
      </div>
      {mode === 'json' ? (
        <div className="plugin-tool-fields">
          <label className="plugin-tool-field is-wide">
            <span>JSON 参数</span>
            <textarea
              value={jsonText}
              aria-label="JSON 参数"
              rows={6}
              spellCheck={false}
              onChange={(event) => changeJson(event.target.value)}
            />
          </label>
        </div>
      ) : Object.keys(properties).length ? (
        <div className="plugin-tool-fields">
          {Object.entries(properties).map(([name, value]) => {
            const schema = pluginToolProperty(value)
            const type = pluginToolType(schema)
            const isRequired = required.includes(name)
            return (
              <label className="plugin-tool-field" key={name}>
                <span>{name}{isRequired ? ' · 必填' : ''}</span>
                {schema.enum?.length ? (
                  <select
                    value={values[name] ?? ''}
                    aria-label={name}
                    onChange={(event) => changeField(name, event.target.value)}
                  >
                    {!isRequired && <option value="">未设置</option>}
                    {schema.enum.map((option, optionIndex) => (
                      <option key={optionIndex} value={JSON.stringify(option)}>{String(option)}</option>
                    ))}
                  </select>
                ) : type === 'boolean' ? (
                  <select
                    value={values[name] ?? ''}
                    aria-label={name}
                    onChange={(event) => changeField(name, event.target.value)}
                  >
                    {!isRequired && <option value="">未设置</option>}
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : type === 'object' || type === 'array' ? (
                  <textarea
                    value={values[name] ?? ''}
                    aria-label={name}
                    rows={4}
                    spellCheck={false}
                    onChange={(event) => changeField(name, event.target.value)}
                  />
                ) : (
                  <input
                    value={values[name] ?? ''}
                    aria-label={name}
                    type={type === 'number' || type === 'integer' ? 'number' : 'text'}
                    step={type === 'integer' ? '1' : 'any'}
                    onChange={(event) => changeField(name, event.target.value)}
                  />
                )}
                {schema.description && <small>{schema.description}</small>}
              </label>
            )
          })}
        </div>
      ) : <span className="plugin-muted">这个工具不需要参数</span>}
      <div className="plugin-tool-runner-actions">
        <button className="plugin-btn primary sm" type="submit" disabled={status === 'running'}>{status === 'running' ? '运行中…' : '运行'}</button>
        <span className={`plugin-tool-status is-${status}`} aria-live="polite">{status === 'running' ? '执行中' : status === 'done' ? '已完成' : status === 'failed' ? '失败' : ''}</span>
      </div>
      {error && <div className="plugin-tool-error" role="alert">{error}</div>}
      {status === 'done' && (
        <div className="plugin-tool-result">
          <div className="plugin-tool-result-head">
            <span>返回结果</span>
            <button
              className="plugin-btn ghost sm"
              type="button"
              disabled={!resultText}
              aria-live="polite"
              onClick={() => copyResult(resultText)}
            >{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}</button>
          </div>
          <pre>{resultText || '运行完成，没有返回内容'}</pre>
        </div>
      )}
      {!history.length && (
        <div className="plugin-tool-history-entry">
          <button
            className="plugin-btn ghost sm"
            type="button"
            disabled={status === 'running' || historyImportState === 'importing'}
            aria-live="polite"
            onClick={importHistory}
          >{historyImportState === 'importing' ? '导入中' : '导入运行记录'}</button>
          {historyImportMessage && (
            <div className={`plugin-tool-history-note${historyImportState === 'failed' ? ' is-error' : ''}`} role={historyImportState === 'failed' ? 'alert' : 'status'}>{historyImportMessage}</div>
          )}
        </div>
      )}
      {history.length > 0 && (
        <div className="plugin-tool-history">
          <div className="plugin-tool-history-head">
            <span>运行记录</span>
            <div className="plugin-tool-history-tabs" role="group" aria-label="运行记录筛选">
              {([['all', '全部', history.length], ['done', '完成', historyDone], ['failed', '失败', historyFailed]] as const).map(([value, label, count]) => (
                <button
                  className={`plugin-tool-history-tab${historyFilter === value ? ' is-active' : ''}`}
                  type="button"
                  key={value}
                  aria-pressed={historyFilter === value}
                  onClick={() => changeHistoryFilter(value)}
                >{label} {count}</button>
              ))}
            </div>
            <div className="plugin-tool-history-actions">
              <button
                className="plugin-btn ghost sm"
                type="button"
                disabled={!visibleHistory.length || status === 'running'}
                aria-live="polite"
                onClick={() => copyHistory(visibleHistory)}
              >{historyCopyState === 'copied' ? '已复制' : historyCopyState === 'failed' ? '复制失败' : '复制 JSON'}</button>
              <button
                className="plugin-btn ghost sm"
                type="button"
                disabled={status === 'running' || historyImportState === 'importing'}
                aria-live="polite"
                onClick={importHistory}
              >{historyImportState === 'importing' ? '导入中' : '导入'}</button>
              <button
                className="plugin-btn ghost sm"
                type="button"
                disabled={!visibleHistory.length || status === 'running' || historyExportState === 'saving'}
                aria-live="polite"
                title={historyExportPath || '导出当前筛选记录为 JSON 文件'}
                onClick={() => exportHistory(visibleHistory)}
              >{historyExportState === 'saving' ? '导出中' : historyExportState === 'saved' ? '已导出' : historyExportState === 'failed' ? '导出失败' : '导出'}</button>
              <button className="plugin-btn ghost sm" type="button" disabled={status === 'running'} onClick={clearHistory}>清空</button>
            </div>
          </div>
          {historyExportPath && (
            <div className="plugin-tool-history-note is-file">
              <span className="plugin-tool-history-file" title={historyExportPath}>{pluginToolSavedFileName(historyExportPath)}</span>
              <button className="plugin-tool-history-file-action" type="button" onClick={revealExportFile}>打开文件夹</button>
            </div>
          )}
          {historyExportMessage && <div className="plugin-tool-history-note is-error" role="alert">{historyExportMessage}</div>}
          {historyImportMessage && (
            <div className={`plugin-tool-history-note${historyImportState === 'failed' ? ' is-error' : ''}`} role={historyImportState === 'failed' ? 'alert' : 'status'}>{historyImportMessage}</div>
          )}
          <div className="plugin-tool-history-list">
            {visibleHistory.map((record) => (
              <button
                className={`plugin-tool-history-row is-${record.status}`}
                type="button"
                key={record.id}
                disabled={status === 'running'}
                title="回看这次运行的参数与结果"
                onClick={() => restoreHistory(record)}
              >
                <span className="plugin-tool-history-time">{pluginToolRunTime(record.at)}</span>
                <span className="plugin-tool-history-state">{record.status === 'done' ? '完成' : '失败'}</span>
                <span className="plugin-tool-history-duration">{pluginToolRunDuration(record.durationMs)}</span>
                <code>{pluginToolRunArgs(record.args)}</code>
              </button>
            ))}
            {!visibleHistory.length && <div className="plugin-tool-history-empty">当前筛选没有记录</div>}
          </div>
        </div>
      )}
    </form>
  )
}

function pluginToolRunId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function pluginToolRunTime(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

function pluginToolRunDuration(durationMs: number): string {
  return durationMs < 1000 ? `${durationMs} ms` : `${(durationMs / 1000).toFixed(1)} s`
}

function pluginToolRunArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args)
  if (!text || text === '{}') return '无参数'
  return text.length > 88 ? `${text.slice(0, 87)}…` : text
}

function pluginToolHistoryJson(
  tool: PluginTool,
  filter: 'all' | 'done' | 'failed',
  records: PluginToolRunRecord[],
): string {
  return JSON.stringify({
    tool: { id: tool.id, name: tool.name },
    filter,
    exportedAt: new Date().toISOString(),
    records: records.map((record) => ({
      at: new Date(record.at).toISOString(),
      status: record.status,
      durationMs: record.durationMs,
      mode: record.mode,
      args: record.args,
      ...(record.error ? { error: record.error } : {}),
      ...(record.status === 'done' ? { result: record.result } : {}),
    })),
  }, null, 2)
}

function pluginToolOverviewRecord(entry: PluginToolHistoryEntry) {
  return {
    tool: { id: entry.toolId, name: entry.toolName },
    plugin: entry.pluginId ? { id: entry.pluginId, name: entry.pluginName } : null,
    at: new Date(entry.record.at).toISOString(),
    status: entry.record.status,
    durationMs: entry.record.durationMs,
    mode: entry.record.mode,
    args: entry.record.args,
    ...(entry.record.error ? { error: entry.record.error } : {}),
    ...(entry.record.status === 'done' ? { result: entry.record.result } : {}),
  }
}

function pluginToolOverviewRecordJson(entry: PluginToolHistoryEntry): string {
  return JSON.stringify(pluginToolOverviewRecord(entry), null, 2)
}

function pluginToolDetailText(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'string') return value
  try {
    const text = JSON.stringify(value, null, 2)
    return text || fallback
  } catch {
    return String(value)
  }
}

function pluginToolHasDetail(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

function PluginToolDetailCopyButton({ label, state, onCopy }: { label: string; state: 'copied' | 'failed' | null; onCopy: () => void }) {
  const title = state === 'copied' ? `已复制${label}` : state === 'failed' ? `复制${label}失败` : `复制${label}`
  return (
    <button
      className={`plugins-history-field-copy${state ? ` is-${state}` : ''}`}
      type="button"
      aria-label={title}
      title={title}
      aria-live="polite"
      onClick={onCopy}
    >
      <Icon name={state === 'copied' ? 'check' : state === 'failed' ? 'alert' : 'copy'} />
    </button>
  )
}

function pluginToolHistoryFileName(tool: PluginTool, filter: 'all' | 'done' | 'failed'): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  const label = filter === 'all' ? '全部' : filter === 'done' ? '完成' : '失败'
  return `EAB-${tool.name}-${label}-${stamp}.json`
}

function pluginToolSavedFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function pluginToolImportHistory(tool: PluginTool, text: string): PluginToolRunRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('文件不是有效的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('运行记录文件格式不正确')
  }
  const pack = parsed as { tool?: unknown; records?: unknown }
  if (!pack.tool || typeof pack.tool !== 'object' || Array.isArray(pack.tool)) {
    throw new Error('文件缺少工具信息')
  }
  const meta = pack.tool as { id?: unknown; name?: unknown }
  if (typeof meta.id !== 'string' || meta.id !== tool.id) {
    throw new Error(typeof meta.name === 'string' ? `该文件属于 ${meta.name}，不是当前工具` : '该文件不是当前工具的运行记录')
  }
  if (!Array.isArray(pack.records)) throw new Error('运行记录文件缺少记录数组')
  if (!pack.records.length) throw new Error('文件没有运行记录')
  return pack.records.map((entry, index) => pluginToolImportRecord(tool, entry, index))
}

function pluginToolOverviewImport(text: string): PluginToolImportGroup[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('文件不是有效的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('运行记录文件格式不正确')
  }
  const pack = parsed as { version?: unknown; scope?: unknown; records?: unknown; tool?: unknown }
  if (pack.version !== undefined && pack.version !== 1) throw new Error('不支持的文件版本')
  if (pack.tool && typeof pack.tool === 'object' && !Array.isArray(pack.tool)) {
    throw new Error('这是单工具运行记录，请在对应工具内导入')
  }
  if (!pack.scope || typeof pack.scope !== 'object' || Array.isArray(pack.scope)) {
    throw new Error('文件缺少筛选口径')
  }
  if (!Array.isArray(pack.records)) throw new Error('运行记录文件缺少记录数组')
  if (!pack.records.length) throw new Error('文件没有运行记录')
  const groups = new Map<string, PluginToolRunRecord[]>()
  pack.records.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`第 ${index + 1} 条记录格式不正确`)
    }
    const raw = entry as Record<string, unknown>
    const tool = raw.tool
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      throw new Error(`第 ${index + 1} 条记录缺少工具信息`)
    }
    const meta = tool as { id?: unknown }
    if (typeof meta.id !== 'string' || !meta.id.trim()) {
      throw new Error(`第 ${index + 1} 条记录缺少工具 ID`)
    }
    const toolId = meta.id.trim()
    if (toolId.length > 300) throw new Error(`第 ${index + 1} 条记录的工具 ID 过长`)
    const record = pluginToolStoredRecord(raw, index)
    if (!record) throw new Error(`第 ${index + 1} 条记录字段不完整`)
    const current = groups.get(toolId)
    if (current) current.push(record)
    else groups.set(toolId, [record])
  })
  return Array.from(groups, ([toolId, records]) => ({ toolId, records }))
}

function pluginToolImportRecord(tool: PluginTool, value: unknown, index: number): PluginToolRunRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`第 ${index + 1} 条记录格式不正确`)
  }
  const raw = value as Record<string, unknown>
  const at = typeof raw.at === 'string' ? Date.parse(raw.at) : typeof raw.at === 'number' ? raw.at : NaN
  if (!Number.isFinite(at)) throw new Error(`第 ${index + 1} 条记录时间不正确`)
  if (raw.status !== 'done' && raw.status !== 'failed') throw new Error(`第 ${index + 1} 条记录状态不正确`)
  const durationMs = Number(raw.durationMs)
  if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error(`第 ${index + 1} 条记录耗时不正确`)
  if (raw.mode !== 'form' && raw.mode !== 'json') throw new Error(`第 ${index + 1} 条记录参数模式不正确`)
  if (!raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)) {
    throw new Error(`第 ${index + 1} 条记录参数不正确`)
  }
  const args = raw.args as Record<string, unknown>
  const properties = tool.input?.properties && typeof tool.input.properties === 'object' ? tool.input.properties : {}
  const values = Object.fromEntries(
    Object.entries(properties).map(([name]) => [name, pluginToolValueText(args[name])]),
  )
  return {
    id: `import-${at}-${index}`,
    at,
    durationMs: Math.round(durationMs),
    mode: raw.mode,
    args,
    values,
    jsonText: JSON.stringify(args, null, 2),
    status: raw.status,
    error: typeof raw.error === 'string' ? raw.error : '',
    result: raw.status === 'done' ? raw.result : undefined,
  }
}

function pluginToolStoredRecord(value: unknown, index: number): PluginToolRunRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const at = typeof raw.at === 'string' ? Date.parse(raw.at) : typeof raw.at === 'number' ? raw.at : NaN
  if (!Number.isFinite(at)) return null
  if (raw.status !== 'done' && raw.status !== 'failed') return null
  const durationMs = Number(raw.durationMs)
  if (!Number.isFinite(durationMs) || durationMs < 0) return null
  if (raw.mode !== 'form' && raw.mode !== 'json') return null
  if (!raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)) return null
  const args = raw.args as Record<string, unknown>
  const values = raw.values && typeof raw.values === 'object' && !Array.isArray(raw.values)
    ? Object.fromEntries(Object.entries(raw.values as Record<string, unknown>).map(([key, item]) => [key, pluginToolValueText(item)]))
    : Object.fromEntries(Object.entries(args).map(([key, item]) => [key, pluginToolValueText(item)]))
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `stored-${at}-${index}`,
    at,
    durationMs: Math.round(durationMs),
    mode: raw.mode,
    args,
    values,
    jsonText: typeof raw.jsonText === 'string' ? raw.jsonText : JSON.stringify(args, null, 2),
    status: raw.status,
    error: typeof raw.error === 'string' ? raw.error : '',
    result: raw.status === 'done' ? raw.result : undefined,
  }
}

function pluginToolRunKey(record: PluginToolRunRecord) {
  return `${record.at}|${record.status}|${record.durationMs}|${record.mode}|${JSON.stringify(record.args)}`
}

function pluginToolMergeHistory(current: PluginToolRunRecord[], imported: PluginToolRunRecord[]): PluginToolRunRecord[] {
  const seen = new Set<string>()
  return [...imported, ...current]
    .filter((record) => {
      const key = pluginToolRunKey(record)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, PLUGIN_TOOL_RUN_LIMIT)
}

function pluginToolValueText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

async function pluginToolCopyText(text: string): Promise<void> {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  area.style.top = '0'
  document.body.appendChild(area)
  area.select()
  area.setSelectionRange(0, area.value.length)
  const copied = document.execCommand('copy')
  area.remove()
  if (copied) return
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // app:// 页面可能没有剪贴板权限。
    }
  }
  throw new Error('复制失败')
}

function pluginToolProperty(value: unknown): PluginToolProperty {
  return value && typeof value === 'object' ? value as PluginToolProperty : {}
}

function pluginToolType(schema: PluginToolProperty): string {
  return typeof schema.type === 'string' ? schema.type : 'string'
}

function pluginToolInitialValue(schema: PluginToolProperty, required: boolean): string {
  if (schema.enum?.length) return JSON.stringify(schema.enum[0])
  if (schema.default !== undefined) {
    return typeof schema.default === 'string' ? schema.default : JSON.stringify(schema.default)
  }
  const type = pluginToolType(schema)
  if (type === 'boolean') return required ? 'false' : ''
  if (type === 'object') return '{}'
  if (type === 'array') return '[]'
  return ''
}

function pluginToolDraftArgs(
  properties: Record<string, PluginToolProperty | unknown>,
  values: Record<string, string>,
): Record<string, unknown> {
  try {
    return pluginToolArgs(properties, [], values)
  } catch {
    const args: Record<string, unknown> = {}
    for (const [name] of Object.entries(properties)) {
      const raw = values[name] ?? ''
      if (raw.trim() !== '') args[name] = raw
    }
    return args
  }
}

function pluginToolJsonObject(text: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim() || '{}')
  } catch {
    throw new Error('JSON 参数格式无效')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 参数需要是一个对象')
  }
  return parsed as Record<string, unknown>
}

function pluginToolValuesFromArgs(
  properties: Record<string, PluginToolProperty | unknown>,
  args: Record<string, unknown>,
): Record<string, string> {
  const values = Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [name, pluginToolInitialValue(pluginToolProperty(schema), false)]),
  )
  for (const [name, rawSchema] of Object.entries(properties)) {
    if (!(name in args)) continue
    const value = args[name]
    if (value === undefined || value === null) {
      values[name] = ''
      continue
    }
    const schema = pluginToolProperty(rawSchema)
    const type = pluginToolType(schema)
    values[name] = schema.enum?.length || type === 'object' || type === 'array' ? JSON.stringify(value) : String(value)
  }
  return values
}

function pluginToolArgsFromJson(
  properties: Record<string, PluginToolProperty | unknown>,
  required: string[],
  text: string,
): Record<string, unknown> {
  const args = pluginToolJsonObject(text)
  for (const name of required) {
    const value = args[name]
    if (!(name in args) || value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      throw new Error(`请填写「${name}」`)
    }
  }
  for (const [name, rawSchema] of Object.entries(properties)) {
    if (!(name in args)) continue
    const schema = pluginToolProperty(rawSchema)
    const type = pluginToolType(schema)
    const value = args[name]
    if (schema.enum?.length && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
      throw new Error(`「${name}」的取值无效`)
    }
    if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`「${name}」需要是数字`)
    }
    if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
      throw new Error(`「${name}」需要是整数`)
    }
    if (type === 'boolean' && typeof value !== 'boolean') {
      throw new Error(`「${name}」需要是布尔值`)
    }
    if (type === 'string' && typeof value !== 'string') {
      throw new Error(`「${name}」需要是字符串`)
    }
    if (type === 'array' && !Array.isArray(value)) {
      throw new Error(`「${name}」需要是 JSON 数组`)
    }
    if (type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(`「${name}」需要是 JSON 对象`)
    }
  }
  return args
}

function pluginToolArgs(
  properties: Record<string, PluginToolProperty | unknown>,
  required: string[],
  values: Record<string, string>,
): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const [name, rawValue] of Object.entries(properties)) {
    const schema = pluginToolProperty(rawValue)
    const raw = values[name] ?? ''
    if (raw.trim() === '') {
      if (required.includes(name)) throw new Error(`请填写「${name}」`)
      continue
    }
    if (schema.enum?.length) {
      try {
        args[name] = JSON.parse(raw)
      } catch {
        throw new Error(`「${name}」的取值无效`)
      }
      continue
    }
    const type = pluginToolType(schema)
    if (type === 'boolean') {
      args[name] = raw === 'true'
    } else if (type === 'number' || type === 'integer') {
      const number = Number(raw)
      if (!Number.isFinite(number)) throw new Error(`「${name}」需要是数字`)
      args[name] = number
    } else if (type === 'object' || type === 'array') {
      try {
        const parsed = JSON.parse(raw)
        if (type === 'array' && !Array.isArray(parsed)) throw new Error()
        if (type === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error()
        args[name] = parsed
      } catch {
        throw new Error(`「${name}」需要是有效的 ${type === 'array' ? 'JSON 数组' : 'JSON 对象'}`)
      }
    } else {
      args[name] = raw
    }
  }
  return args
}

function PluginVersionsBody({ plugin }: { plugin: MyPlugin }) {
  const install = plugin.install || {}
  return (
    <>
      <div className="plugin-version-current">
        <div><span className="plugin-version-label">当前版本</span><strong>v{plugin.version || '—'}</strong></div>
        <span className={`plugin-pill ${pluginStatusOf(plugin).tone}`}>{pluginStatusOf(plugin).label}</span>
      </div>
      <section className="plugin-block">
        <h3>安装记录</h3>
        <div className="plugin-kv">
          <div><span>安装范围</span><strong>个人安装</strong></div>
          <div><span>安装方式</span><strong>{sourceLabel(plugin)}</strong></div>
          <div><span>首次安装</span><strong>{formatDate(install.installedAt)}</strong></div>
          <div><span>最近更新</span><strong>{formatDate(install.updatedAt)}</strong></div>
          <div><span>校验和</span><span className="plugin-mono">{install.checksum || plugin.checksum || '—'}</span></div>
          <div><span>生命周期</span><strong>{plugin.lifecycle || (plugin.enabled ? 'enabled' : 'disabled')}</strong></div>
        </div>
        
      </section>
    </>
  )
}

function PluginSettingsBody(props: {
  plugin: MyPlugin
  permissions: PluginPermissions
  busy: boolean
  onToggle: () => void
  onUninstall: () => void
  onRefreshHost: () => void
}) {
  const host = props.plugin.host
  return (
    <>
      <div className="plugin-setting-row">
        <div><strong>个人启用</strong></div>
        <button className={`plugin-btn ${props.plugin.enabled ? 'ghost' : 'primary'} sm`} type="button" disabled={props.busy || !props.permissions.configure} onClick={props.onToggle}>{props.plugin.enabled ? '停用' : '启用'}</button>
      </div>
      {!props.permissions.configure && <PermissionNote actions={['启停个人插件']} />}
      {props.plugin.format === 'dsh' ? (
        <div className="plugin-host-detail">
          <div className="plugin-setting-row is-flat">
            <div><strong>DSH 宿主</strong><span>{host?.loaded ? '已运行，插件页面可以通过宿主通道读写数据。' : host?.error || '尚未加载；启用后宿会自动重扫。'}</span></div>
            <span className={`plugin-pill ${host?.loaded ? 'ok' : 'warn'}`}>{host?.loaded ? '运行中' : '未运行'}</span>
          </div>
          <div className="plugin-host-routes">
            {(host?.routes || []).length ? (host?.routes || []).map((route) => <span className="plugin-chip" key={route}>{route}</span>) : <span className="plugin-muted">没有注册通道</span>}
          </div>
          <button className="plugin-btn ghost sm" type="button" disabled={props.busy} onClick={props.onRefreshHost}>刷新宿主状态</button>
        </div>
      ) : null}
      <div className="plugin-danger-zone">
        <div><strong>卸载个人插件</strong></div>
        <button className="plugin-btn ghost sm danger-text" type="button" disabled={props.busy || !props.permissions.uninstall} onClick={props.onUninstall}>卸载…</button>
      </div>
      {!props.permissions.uninstall && <PermissionNote actions={['卸载个人插件']} />}
    </>
  )
}

function PluginWelcome(props: { stats: { installed: number; enabled: number; tools: number }; canInstall: boolean; onInstall: () => void }) {
  const empty = props.stats.installed === 0
  return (
    <div className="plugin-welcome">
      <div className="plugin-welcome-mark">P</div>
      <h2>{empty ? '还没有个人插件' : '从上方选择一个插件'}</h2>
      <p>{empty ? '这里只显示你自己安装的插件。公司安装的插件不会混进来；安装后可以启停、卸载和打开插件页面。' : '上方列出的是你本人安装的插件，点一个就能查看详情、启停、卸载和打开页面。'}</p>
      <div className="plugin-welcome-stats">
        <div><strong>{props.stats.installed}</strong><span>已安装</span></div>
        <div><strong>{props.stats.enabled}</strong><span>已启用</span></div>
        <div><strong>{props.stats.tools}</strong><span>可用工具</span></div>
      </div>
      <div className="plugin-welcome-actions">
        <button className="plugin-btn primary" type="button" disabled={!props.canInstall} onClick={props.onInstall}>安装个人插件</button>
      </div>
      {!props.canInstall && <PermissionNote actions={['安装个人插件']} />}
    </div>
  )
}

function SkillDetail(props: { skill: MySkill; permissions: SkillPermissions; busy: boolean; onToggle: (enabled: boolean) => void; onUninstall: () => void }) {
  const skill = props.skill
  const status = skillStatusOf(skill)
  const scopes = skill.scopes || []
  const tools = skill.tools || []
  const triggers = skill.triggers || []
  const references = skill.references || []
  const findings = skill.findings || []
  const install = skill.install || {}
  const preview = String(skill.instructionPreview || '').trim()
  const blocked = !skill.valid
  return (
    <section className="plugin-detail skill-detail">
      <div className="plugin-detail-head">
        <div className="plugin-title">
          <span className={`plugin-avatar${blocked ? ' ghost' : ''}`}>{(skill.name || skill.id).slice(0, 1).toUpperCase()}</span>
          <div className="plugin-title-text">
            <div className="plugin-title-row">
              <h2>{skill.name || skill.id}</h2>
              <span className="plugin-format-badge">SKILL</span>
              <span className={`plugin-pill ${skillRiskTone(skill.risk)}`}>{SKILL_RISK_LABEL[skill.risk || ''] || skill.risk || '未标注'}</span>
              <span className={`plugin-pill ${status.tone}`}>{status.label}</span>
            </div>
            <div className="plugin-subline">
              <span>v{skill.version || '—'}</span>
              <span>{skill.author || '未知作者'}</span>
              <span>{SKILL_LEVEL_LABEL[skill.level || ''] || skill.level || 'L0'}</span>
            </div>
          </div>
        </div>
        <div className="plugin-detail-actions">
          <button className="plugin-btn ghost sm" type="button" disabled={props.busy || !props.permissions.configure || blocked} onClick={() => props.onToggle(!skill.enabled)}>{skill.enabled ? '停用' : '启用'}</button>
          <button className="plugin-btn ghost sm danger-text" type="button" disabled={props.busy || !props.permissions.uninstall} onClick={props.onUninstall}>卸载…</button>
        </div>
      </div>
      {(!props.permissions.configure || !props.permissions.uninstall) && (
        <PermissionNote actions={[
          ...(props.permissions.configure ? [] : ['启停个人技能']),
          ...(props.permissions.uninstall ? [] : ['卸载个人技能']),
        ]} />
      )}
      <div className="plugin-tab-body">
        <div className="plugin-block">
          <h3>技能概况</h3>
          <div className="plugin-kv">
            <div><span>技能 ID</span><strong className="plugin-mono">{skill.id}</strong></div>
            <div><span>能力等级</span><strong>{SKILL_LEVEL_LABEL[skill.level || ''] || skill.level || 'L0'}</strong></div>
            <div><span>声明权限</span><strong>{scopes.join('、') || '无'}</strong></div>
            <div><span>触发词</span><strong>{triggers.join('、') || '无'}</strong></div>
            <div><span>声明工具</span><strong>{tools.join('、') || '无'}</strong></div>
            <div><span>安装范围</span><strong>个人安装（只影响我）</strong></div>
            <div><span>安装方式</span><strong>{install.source === 'browser-dir' ? '本机文件夹' : install.source || '个人安装'}</strong></div>
            <div><span>安装时间</span><strong>{formatDate(install.installedAt)}</strong></div>
            <div><span>最近更新</span><strong>{formatDate(install.updatedAt)}</strong></div>
            <div><span>校验和</span><span className="plugin-mono">{skill.checksum || '—'}</span></div>
          </div>
          <div className="plugin-note">{skill.description || '没有技能说明'}</div>
        </div>
        {preview && (
          <div className="plugin-block">
            <h3>技能说明 <span className="plugin-muted plugin-doc-count">{skill.instructionChars || preview.length} 字符</span></h3>
            <pre className="my-skill-doc">{preview}</pre>
            
          </div>
        )}
        <div className="plugin-block">
          <h3>安全与隔离</h3>
          {blocked && <div className="plugin-page-blocked"><strong>技能已被拦截</strong><span>{skill.error || '技能包没有通过安全扫描'}。检查 .quarantine 中的记录，修复后重新安装。</span></div>}
          <div className="plugin-kv">
            <div><span>风险结论</span><strong>{SKILL_RISK_LABEL[skill.risk || ''] || skill.risk || '未标注'}</strong></div>
            <div><span>checksum</span><span className="plugin-mono">{skill.checksum || '—'}</span></div>
            <div><span>加载状态</span><strong>{skill.valid ? '扫描通过' : '拒绝加载'}</strong></div>
            <div><span>可执行脚本</span><strong>第一版禁止</strong></div>
          </div>
          {findings.length ? (
            <div className="ws-tool-list">
              {findings.slice(0, 12).map((finding, index) => (
                <article className="ws-tool-row" key={`${finding.code || 'finding'}-${index}`}>
                  <div className="ws-tool-main">
                    <div className="ws-tool-head"><code>{finding.code || 'finding'}</code><span className={`plugin-pill ${finding.severity === 'critical' || finding.severity === 'high' ? 'danger' : 'warn'}`}>{finding.category || finding.severity || '风险'}</span></div>
                    <p>{finding.message || '扫描发现问题'}</p>
                    <div className="ws-tool-params">
                      <span className="plugin-chip">{finding.file || '技能包'}:{finding.line || 0}</span>
                      {finding.excerpt && <span className="plugin-chip">{finding.excerpt.slice(0, 80)}</span>}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : null}
        </div>
        <div className="plugin-block">
          <h3>引用文件</h3>
          <div className="plugin-page-list">
            <span>references/assets</span>
            <div>{references.length ? references.map((file) => <span className="plugin-chip" key={file}>{file}</span>) : <span className="plugin-muted">没有引用或素材文件</span>}</div>
          </div>
        </div>
        <div className="plugin-block">
          <h3>运行状态</h3>
          <div className="plugin-kv">
            <div><span>启用状态</span><strong>{status.label}</strong></div>
            <div><span>对话注入</span><strong>{skill.valid && skill.enabled ? '已注入业务说明' : '未注入'}</strong></div>
            <div><span>工具调用</span><strong>白名单内</strong></div>
          </div>
          <div className="plugin-danger-zone">
            <div><strong>卸载个人技能</strong></div>
            <button className="plugin-btn ghost sm danger-text" type="button" disabled={props.busy || !props.permissions.uninstall} onClick={props.onUninstall}>卸载…</button>
          </div>
        </div>
      </div>
    </section>
  )
}

function SkillWelcome(props: { stats: { installed: number; enabled: number; valid: number; blocked: number }; canInstall: boolean; onInstall: () => void }) {
  const empty = props.stats.installed === 0
  return (
    <div className="plugin-welcome">
      <div className="plugin-welcome-mark">S</div>
      <h2>{empty ? '还没有个人技能' : '从上方选择一个技能'}</h2>
      <p>{empty ? '技能包优先读 skill.json 与 SKILL.md；只有 SKILL.md 的 OpenClaw / ClawHub 技能也能直接装，按 frontmatter 推导成纯提示词技能。安装前会扫描破坏命令、越权指令、凭证读取和外发行为，高风险包直接拦截。' : '上方列出的是你本人安装的技能，点一个可以查看风险结论、引用文件、启停和卸载。'}</p>
      <div className="plugin-welcome-stats">
        <div><strong>{props.stats.installed}</strong><span>已安装</span></div>
        <div><strong>{props.stats.enabled}</strong><span>已启用</span></div>
        <div><strong>{props.stats.blocked}</strong><span>被拦截</span></div>
      </div>
      <div className="plugin-welcome-actions">
        <button className="plugin-btn primary" type="button" disabled={!props.canInstall} onClick={props.onInstall}>安装个人技能</button>
      </div>
      {!props.canInstall && <PermissionNote actions={['安装个人技能']} />}
    </div>
  )
}

function ExpertDetail({ expert, isRemote }: { expert: MyExpert; isRemote: boolean }) {
  const healthy = expert.health === 'healthy' || expert.health === 'online'
  return (
    <section className="plugin-detail">
      <div className="plugin-detail-head">
        <div className="plugin-title">
          <span className={`plugin-avatar${healthy ? '' : ' ghost'}`}>{expert.name.slice(0, 1).toUpperCase()}</span>
          <div className="plugin-title-text">
            <div className="plugin-title-row">
              <h2>{expert.name}</h2>
              <span className={`plugin-pill ${healthy ? 'ok' : 'warn'}`}>{healthLabel(expert.health)}</span>
            </div>
            <div className="plugin-subline"><span>{isRemote ? '远程 A2A 伙伴' : '企业内置伙伴'}</span><span>{expert.skills.length} 项技能</span></div>
          </div>
        </div>
      </div>
      <div className="plugin-tab-body">
        <div className="plugin-block">
          <h3>伙伴概况</h3>
          <div className="plugin-kv">
            <div><span>标识</span><strong className="plugin-mono">{expert.agentKey || expert.id || '—'}</strong></div>
            <div><span>类型</span><strong>{isRemote ? '远程伙伴' : '内置伙伴'}</strong></div>
            <div><span>健康状态</span><strong>{healthLabel(expert.health)}</strong></div>
            <div><span>技能数量</span><strong>{expert.skills.length}</strong></div>
          </div>
          <div className="plugin-note">{expert.description || '企业内置 Agent 伙伴'}</div>
        </div>
        <div className="plugin-block">
          <h3>可协作技能</h3>
          <div className="plugin-page-list">
            <div>{expert.skills.length ? expert.skills.map((item) => <span className="plugin-chip" key={item}>{item}</span>) : <span className="plugin-muted">伙伴没有登记技能</span>}</div>
          </div>
        </div>
      </div>
    </section>
  )
}

function ExpertWelcome() {
  return (
    <div className="plugin-welcome">
      <div className="plugin-welcome-mark">A</div>
      <h2>还没有可协作伙伴</h2>
      
    </div>
  )
}

const CONNECTOR_TYPE_LABEL: Record<string, string> = {
  mcp: 'MCP 工具服务',
  bot: '远程专家',
  im: 'IM 渠道',
  rest: 'REST 服务',
  oauth: 'OAuth 授权',
  context: '企业上下文',
}

const CONNECTOR_TYPE_ICON: Record<string, string> = {
  mcp: 'grid',
  bot: 'chat',
  im: 'chat',
  rest: 'link',
  oauth: 'shield',
  context: 'book',
}

function connectorHealthy(health: string): boolean {
  return health === 'healthy' || health === 'online'
}

function ConnectorRail(props: { connectors: MyConnector[]; selectedKey: string; onSelect: (key: string) => void }) {
  const [tab, setTab] = useState<'market' | 'installed'>('market')
  const [query, setQuery] = useState('')
  const installed = props.connectors.filter((item) => item.connected === true)
  const q = query.trim().toLowerCase()
  const matches = (item: MyConnector) => {
    if (!q) return true
    const label = CONNECTOR_TYPE_LABEL[item.type] || item.type
    return [item.name, item.description, item.category, item.transport, item.id, label]
      .some((f) => String(f || '').toLowerCase().includes(q))
  }
  const list = (tab === 'installed' ? installed : props.connectors).filter(matches)

  const groups = new Map<string, MyConnector[]>()
  for (const item of list) {
    const key = item.category || CONNECTOR_TYPE_LABEL[item.type] || item.type
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(item)
  }
  const order = ['mcp', 'bot', 'rest', 'im', 'oauth', 'context']
  const rank = (key: string) => {
    const first = groups.get(key)?.[0]
    return first ? order.indexOf(first.type) : order.length
  }

  return (
    <>
      <div className="plugin-rail-top">
        <div className="plugin-scope-block">
          <span className="plugin-scope-eyebrow">外部连接器</span>
          <strong>已接入服务</strong>
          <small>由企业统一发现，对话中按需调用</small>
        </div>
        <div className="plugin-rail-metrics">
          <div><strong>{props.connectors.length}</strong><span>连接器</span></div>
          <div><strong>{installed.length}</strong><span>已连接</span></div>
        </div>
      </div>
      <div className="plugins-history-search conn-searchbar">
        <Icon name="search" />
        <input
          value={query}
          aria-label="搜索连接器"
          placeholder="搜索连接器"
          onChange={(event) => setQuery(event.target.value)}
        />
        {query && (
          <button className="plugins-history-search-clear" type="button" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
            <Icon name="close" />
          </button>
        )}
      </div>
      <div className="conn-rail-tabs">
        <button type="button" className={tab === 'market' ? 'is-on' : ''} onClick={() => setTab('market')}>市场 {props.connectors.length}</button>
        <button type="button" className={tab === 'installed' ? 'is-on' : ''} onClick={() => setTab('installed')}>已安装 {installed.length}</button>
      </div>
      <div className="plugin-rail-list">
        {list.length ? [...groups.keys()].sort((a, b) => rank(a) - rank(b)).map((key) => (
          <div key={key} className="conn-rail-group">
            <div className="conn-rail-group-title">{key}</div>
            {groups.get(key)!.map((item) => {
              const healthy = connectorHealthy(item.health)
              const iconName = CONNECTOR_TYPE_ICON[item.type] || 'grid'
              return (
                <button key={item.id} type="button" className={`plugin-rail-item${item.id === props.selectedKey ? ' is-active' : ''}`} onClick={() => props.onSelect(item.id)}>
                  <span className={`plugin-rail-avatar${healthy ? '' : ' ghost'}`}><Icon name={iconName} /></span>
                  <span className="plugin-rail-text">
                    <strong>{item.name}</strong>
                    <small>{healthy ? '在线' : '降级'} · {item.tools.length} 项工具</small>
                  </span>
                  <span className={`plugin-rail-dot ${healthy ? 'ok' : 'warn'}`} aria-hidden="true" />
                </button>
              )
            })}
          </div>
        )) : <div className="plugin-empty">{q ? '没有匹配的连接器' : tab === 'installed' ? '还没有已连接的连接器' : '还没有接入的连接器'}</div>}
      </div>
    </>
  )
}

const MARKET_SOURCE_LABEL: Record<MarketItem['source'], string> = {
  npm: 'npm',
  github: 'GitHub',
  'mcp-registry': 'MCP',
  'mcp-community': 'MCP 社区',
  internal: '内置',
  'expert-catalog': '外部索引',
}

/** 星标数格式化：>=1000 用 k；0 / 缺省返回空串不展示。 */
function starsLabel(stars?: number): string {
  const n = Number(stars ?? 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1000) return `★ ${Math.floor(n)}`
  const k = n / 1000
  return `★ ${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
}

/** 结果来自最近快照时的说明；非快照返回空串，不额外占位。 */
function marketSnapshotLabel(meta?: MarketMeta | null): string {
  if (!meta || !meta.stale) return ''
  const at = Number(meta.fetchedAt ?? 0)
  if (!Number.isFinite(at) || at <= 0) return '外部来源暂时不可用 · 显示最近快照'
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
  return minutes < 1 ? '外部来源暂时不可用 · 显示刚刚的快照' : `外部来源暂时不可用 · 显示 ${minutes} 分钟前的快照`
}

function MarketRail(props: {
  items: MarketItem[]
  meta?: MarketMeta | null
  loading: boolean
  query: string
  canInstall: boolean
  onSearch: (q: string) => void
  onInstall: (item: MarketItem) => void
}) {
  const snapshotNote = marketSnapshotLabel(props.meta)
  return (
    <div className="market-rail">
      <div className="plugins-history-search conn-searchbar">
        <Icon name="search" />
        <input
          value={props.query}
          aria-label="搜索市场"
          placeholder="搜索市场"
          onChange={(event) => props.onSearch(event.target.value)}
        />
      </div>
      {snapshotNote ? <div className="market-note">{snapshotNote}</div> : null}
      {props.loading ? (
        <div className="plugin-empty">搜索中…</div>
      ) : props.items.length ? (
        <div className="plugin-rail-list">
          {props.items.map((item) => (
            <div key={item.id} className={`plugin-rail-item market-item${item.installed ? ' is-muted' : ''}`}>
              <span className="plugin-rail-avatar ghost">{(item.title || item.name || item.id).slice(0, 1).toUpperCase()}</span>
              <span className="plugin-rail-text">
                <strong>{item.title || item.name}</strong>
                <small>{[MARKET_SOURCE_LABEL[item.source], item.version ? `v${item.version}` : '', starsLabel(item.stars)].filter(Boolean).join(' · ')}</small>
              </span>
              {item.installed ? (
                <span className="market-installed">已装</span>
              ) : item.source === 'mcp-registry' || item.source === 'mcp-community' ? (
                item.websiteUrl ? (
                  <a className="plugin-btn ghost sm" href={item.websiteUrl} target="_blank" rel="noreferrer">官网</a>
                ) : null
              ) : (
                <button className="plugin-btn primary sm" type="button" disabled={!props.canInstall} onClick={() => props.onInstall(item)}>安装</button>
              )}
            </div>
          ))}
        </div>
      ) : props.query.trim() ? (
        <div className="plugin-empty">没有匹配结果</div>
      ) : null}
    </div>
  )
}

function ConnectorDetail({ connector, onRevokeAccount, onConnect, onRevokeMcp }: { connector: MyConnector; onRevokeAccount?: (accountId: string) => void; onConnect?: () => void; onRevokeMcp?: () => void }) {
  const healthy = connectorHealthy(connector.health)
  const typeLabel = CONNECTOR_TYPE_LABEL[connector.type] || connector.type
  const iconName = CONNECTOR_TYPE_ICON[connector.type] || 'grid'
  const accounts = connector.accounts ?? []
  const canRevoke = connector.type === 'oauth' && connector.connected === true && accounts.length > 0
  const canConnect = connector.type === 'oauth' && connector.connected !== true && accounts.length === 0
  const canRevokeMcp = connector.type === 'mcp' && connector.personal === true
  return (
    <section className="plugin-detail">
      <div className="plugin-detail-head">
        <div className="plugin-title">
          <span className={`plugin-avatar${healthy ? '' : ' ghost'}`}><Icon name={iconName} /></span>
          <div className="plugin-title-text">
            <div className="plugin-title-row">
              <h2>{connector.name}</h2>
              <span className={`plugin-pill ${healthy ? 'ok' : 'warn'}`}>{healthLabel(connector.health)}</span>
            </div>
            <div className="plugin-subline"><span>{typeLabel}</span><span>{connector.tools.length} 项工具</span></div>
          </div>
        </div>
      </div>
      <div className="plugin-tab-body">
        <div className="plugin-block">
          <h3>连接器概况</h3>
          <div className="plugin-kv">
            <div><span>标识</span><strong className="plugin-mono">{connector.id}</strong></div>
            <div><span>类型</span><strong>{typeLabel}</strong></div>
            <div><span>分类</span><strong>{connector.category || '—'}</strong></div>
            <div><span>健康状态</span><strong>{healthLabel(connector.health)}</strong></div>
            <div><span>工具数量</span><strong>{connector.tools.length}</strong></div>
          </div>
          {connector.description ? <div className="plugin-note">{connector.description}</div> : null}
          {canConnect && (
            <div className="conn-detail-actions">
              <button className="plugin-btn primary" type="button" onClick={onConnect}>连接</button>
            </div>
          )}
          {canRevokeMcp && (
            <div className="conn-detail-actions">
              <button className="plugin-btn danger" type="button" onClick={onRevokeMcp}>解绑</button>
            </div>
          )}
        </div>
        {canRevoke && (
          <div className="plugin-block">
            <h3>已绑定账号</h3>
            <div className="conn-account-list">
              {accounts.map((account) => (
                <div className="conn-account-row" key={account.id}>
                  <div className="conn-account-main">
                    <span className="conn-account-name">{account.externalAccountName || account.externalAccountId}</span>
                    <span className={`plugin-pill ${account.status === 'active' ? 'ok' : 'warn'}`}>{account.status === 'active' ? '已连接' : '已过期'}</span>
                  </div>
                  <button className="plugin-btn danger" type="button" onClick={() => onRevokeAccount?.(account.id)}>解绑</button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="plugin-block">
          <h3>可调用工具</h3>
          <div className="plugin-page-list">
            <div>
              {connector.tools.length ? connector.tools.map((tool) => (
                <span className="plugin-chip" key={tool.toolId} title={tool.description}>{tool.name}</span>
              )) : <span className="plugin-muted">没有登记可调用工具</span>}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function ConnectorWelcome() {
  return (
    <div className="plugin-welcome">
      <div className="plugin-welcome-mark">C</div>
      <h2>还没有接入的连接器</h2>
      
    </div>
  )
}

function PermissionNote({ actions }: { actions: string[] }) {
  if (!actions.length) return null
  return <div className="plugin-note plugin-permission-note">当前账号的角色没有「{actions.join('」「')}」权限，相关按钮已锁定；请联系管理员在控制台「角色管理」里授权。</div>
}

function pluginStatusOf(plugin: MyPlugin): { label: string; tone: 'ok' | 'warn' | 'danger' } {
  if (!plugin.valid) return { label: '清单无效', tone: 'danger' }
  if (!plugin.enabled) return { label: '已停用', tone: 'warn' }
  if (plugin.host?.error) return { label: '启用 · host 异常', tone: 'danger' }
  if (plugin.format === 'dsh') {
    return plugin.host?.loaded ? { label: '运行中', tone: 'ok' } : { label: '已启用 · host 待加载', tone: 'warn' }
  }
  return { label: '已启用', tone: 'ok' }
}

function skillStatusOf(skill: MySkill): { label: string; tone: 'ok' | 'warn' | 'danger' } {
  if (!skill.valid) return { label: '已拦截', tone: 'danger' }
  if (!skill.enabled) return { label: '已停用', tone: 'warn' }
  if (skill.risk === 'medium') return { label: '已启用 · 中风险', tone: 'warn' }
  return { label: '已启用', tone: 'ok' }
}

function skillRiskTone(risk?: string): 'ok' | 'warn' | 'danger' {
  if (risk === 'low') return 'ok'
  if (risk === 'medium') return 'warn'
  return 'danger'
}

function sourceLabel(plugin: MyPlugin): string {
  return PLUGIN_SOURCE_LABEL[plugin.install?.source || ''] || plugin.install?.source || '个人安装'
}

function pageFileKey(page?: MyPluginPage): string {
  return page?.file || page?.path || page?.id || ''
}

function pluginPageUrl(origin: string, companyId: string, plugin: MyPlugin, page: MyPluginPage): string {
  const kind = page.kind || 'html'
  const file = pageFileKey(page)
  if (kind === 'dsh-client') {
    const params = new URLSearchParams({
      id: plugin.id,
      entry: file,
      company: companyId || '',
      version: plugin.version || '',
      title: page.title || plugin.name || plugin.id,
      scope: 'user',
    })
    if (plugin.checksum) params.set('h', plugin.checksum)
    return `${origin}/plugin-kernel.html?${params.toString()}`
  }
  const path = file.split('/').map((part) => encodeURIComponent(part)).join('/')
  const params = new URLSearchParams({ scope: 'user' })
  if (companyId) params.set('company', companyId)
  return `${origin}/plugins/assets/${encodeURIComponent(plugin.id)}/${path}?${params.toString()}`
}

function formatDate(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).replace(/\//g, '-')
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`))
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
    reader.readAsDataURL(file)
  })
}

function expertKey(expert: MyExpert): string {
  return expert.agentKey || expert.id || expert.name
}

function healthLabel(health?: string): string {
  return ({ healthy: '健康', online: '在线', degraded: '降级', offline: '离线' } as Record<string, string>)[health || ''] || health || '未知'
}

const SOURCE_NOTE: Record<InstallSource, string> = {
  'browser-dir': '读取你电脑上的文件夹副本，服务端校验清单后安装；不执行任何脚本。',
  npm: '从 registry 拉 tarball 后校验；不执行 npm install、prepare 或生命周期脚本。',
  github: '下载仓库 tarball 后校验；私有仓库暂不支持匿名下载。',
  url: '下载技能压缩包后做静态安全扫描；高风险包会被拦截并写入隔离记录。',
  archive: '下载 .tgz / .tar.gz 后解包校验；不执行包里脚本，仅公网地址。',
}
