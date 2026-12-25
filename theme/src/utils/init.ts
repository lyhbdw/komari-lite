/**
 * 应用初始化模块
 * 负责应用启动时的初始化流程和 WebSocket 连接管理
 */

import type { Client, KomariRpc, NodeStatus } from '@/utils/rpc'
import { watch } from 'vue'
import { toast } from 'vue-sonner'
import { useAppStore } from '@/stores/app'
import { useNodesStore } from '@/stores/nodes'
import { getSharedApi } from '@/utils/api'
import { getSharedRpc, RpcError } from '@/utils/rpc'
import { acceptTelemetry, invalidateTelemetry, isTelemetryRejection, telemetryEpoch } from '@/utils/telemetryScope'

/** 初始化配置 */
interface InitConfig {
  /** WebSocket 重连间隔（毫秒） */
  wsReconnectInterval?: number
  /** WebSocket 最大重连次数（失败后回落 POST） */
  wsMaxReconnectAttempts?: number
}

const DEFAULT_CONFIG: Required<InitConfig> = {
  wsReconnectInterval: 3000,
  wsMaxReconnectAttempts: 5,
}

/** 初始化状态管理 */
class InitManager {
  private config: Required<InitConfig>
  private rpc: KomariRpc
  private appStore: ReturnType<typeof useAppStore>
  private nodesStore: ReturnType<typeof useNodesStore>
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pollOwner: object | null = null
  private isInitialized = false
  private isDestroyed = false
  private readonly requestController = new AbortController()
  private useWebSocket: boolean | null = null // 根据主题配置决定
  private wsCloseUnsubscribe: (() => void) | null = null
  private wsErrorUnsubscribe: (() => void) | null = null
  private clientPollTick = 0
  private stopScopeWatch: () => void
  private identity: string | null = null
  private identityReview: { epoch: number, promise: Promise<void> } | null = null
  private readonly handleIdentityReview = (): void => {
    if (!this.isDestroyed)
      void this.fetchUserInfo()
  }

  private readonly handleVisibilityChange = (): void => {
    if (!document.hidden) {
      // 切回前台：立即刷新，并恢复前台轮询间隔
      this.poll()
    }
    this.startPolling()
  }

  constructor(config: InitConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.rpc = getSharedRpc()
    this.appStore = useAppStore()
    this.nodesStore = useNodesStore()
    this.stopScopeWatch = watch(telemetryEpoch, () => {
      this.nodesStore.clearNodes()
      this.pollOwner = null
      // A socket keeps its handshake identity. Stay on fresh HTTP until a new manager.
      this.useWebSocket = false
      this.clearReconnectTimer()
      this.wsCloseUnsubscribe?.()
      this.wsErrorUnsubscribe?.()
      this.wsCloseUnsubscribe = null
      this.wsErrorUnsubscribe = null
      this.rpc.getClient().setTransport(false)
      this.nodesStore.updateWsState('disconnected', 0)
      this.identity = null
      if (this.identityReview?.epoch !== telemetryEpoch.value)
        this.identityReview = null
      void this.fetchUserInfo()
    }, { flush: 'sync' })
    if (typeof window !== 'undefined') {
      window.addEventListener?.('focus', this.handleIdentityReview)
      window.addEventListener?.('pageshow', this.handleIdentityReview)
    }
  }

  /**
   * 获取轮询间隔（毫秒）
   * 从 publicSettings.theme_settings.dataUpdateInterval 读取，默认 3 秒
   */
  private getPollInterval(): number {
    const settings = this.appStore.publicSettings?.theme_settings
    const interval = settings?.dataUpdateInterval
    // 确保值在合理范围内（1-60秒）
    if (typeof interval === 'number' && interval >= 1 && interval <= 60) {
      return interval * 1000 // 转换为毫秒
    }
    return 3000 // 默认 3 秒
  }

  /**
   * 执行初始化流程
   */
  async init(): Promise<void> {
    if (this.isInitialized) {
      console.warn('[InitManager] Already initialized')
      return
    }

    try {
      // 1. 并发执行健康检查与全部核心数据拉取，消除串行网络往返
      await Promise.all([
        this.healthCheck(),
        this.fetchPublicSettings(),
        this.fetchUserInfo(),
        this.fetchNodesData(),
      ])

      if (this.isDestroyed) {
        return
      }

      // 2. 解除加载状态
      this.appStore.loading = false

      // 3. 建立 WebSocket 连接并开始轮询
      this.startWebSocketAndPolling()

      this.isInitialized = true
    }
    catch (error) {
      console.error('[InitManager] Initialization failed:', error)
      // 即使失败也解除加载状态，显示错误页面
      if (!this.isDestroyed) {
        this.appStore.loading = false
      }
      throw error
    }
  }

  /**
   * 健康检查 - 测试后端服务是否正常
   */
  private async healthCheck(): Promise<void> {
    const epoch = telemetryEpoch.value
    try {
      const result = await this.rpc.ping(this.requestController.signal)
      if (result !== 'pong') {
        throw new RpcError(-32000, 'Unexpected health check response')
      }
    }
    catch (error) {
      // A refusal may advance its own boundary, but cannot borrow a later one.
      if (epoch !== telemetryEpoch.value
        && (!(error instanceof RpcError) || error.telemetryEpoch !== telemetryEpoch.value)) {
        return
      }
      if (error instanceof RpcError && error.code === 401 && isTelemetryRejection(error)) {
        if (this.isDestroyed) {
          return
        }
        console.warn('[InitManager] Private site detected, redirecting to /admin')
        this.appStore.updateLoginState(false)
        this.appStore.loading = false
        location.href = '/admin'
        return
      }
      if (isTelemetryRejection(error))
        return
      console.error('[InitManager] Health check failed:', error)
      if (!this.isDestroyed) {
        this.appStore.connectionError = true
      }
      throw new Error('Backend service unavailable')
    }
  }

  /**
   * 获取服务端公开属性
   */
  private async fetchPublicSettings(): Promise<void> {
    try {
      const api = getSharedApi()
      const publicSettings = await api.getPublicSettings()
      if (this.isDestroyed) {
        return
      }
      this.appStore.publicSettings = publicSettings
    }
    catch (error) {
      console.error('[InitManager] Failed to fetch public settings:', error)
      // 非关键错误，继续初始化
    }
  }

  /**
   * 获取用户信息
   */
  private fetchUserInfo(): Promise<void> {
    if (this.identityReview)
      return this.identityReview.promise
    const owner = { epoch: telemetryEpoch.value, promise: Promise.resolve() }
    this.identityReview = owner
    owner.promise = (async () => {
      try {
        const userInfo = await getSharedApi().getMe()
        if (this.isDestroyed || owner.epoch !== telemetryEpoch.value)
          return
        const key = userInfo?.logged_in === false
          ? 'guest'
          : userInfo?.logged_in === true && typeof userInfo.uuid === 'string' && userInfo.uuid.trim() ? `user:${userInfo.uuid}` : null
        if (!key)
          return
        if (this.identity !== null && this.identity !== key) {
          const previous = owner.epoch++
          invalidateTelemetry(previous)
        }
        this.identity = key
        this.appStore.updateLoginState(userInfo.logged_in)
      }
      catch (error) {
        if (!this.isDestroyed && owner.epoch === telemetryEpoch.value) {
          if (isTelemetryRejection(error))
            invalidateTelemetry(owner.epoch, true)
          console.error('[InitManager] Failed to fetch user info:', error)
        }
      }
    })().finally(() => {
      if (this.identityReview === owner)
        this.identityReview = null
    })
    return owner.promise
  }

  /**
   * 获取节点数据和最新状态
   */
  private async fetchNodesData(): Promise<void> {
    const epoch = telemetryEpoch.value
    try {
      // 并行获取节点信息和最新状态
      const [clientsResult, statusesResult] = await Promise.all([
        this.rpc.getNodes(this.requestController.signal) as Promise<Record<string, Client>>,
        this.rpc.getNodesLatestStatus(this.requestController.signal) as Promise<Record<string, NodeStatus>>,
      ])

      await this.identityReview?.promise
      if (this.isDestroyed || epoch !== telemetryEpoch.value) {
        return
      }

      // 初始化节点数据
      this.nodesStore.initNodes(clientsResult, statusesResult)
      acceptTelemetry(epoch)
    }
    catch (error) {
      if (epoch !== telemetryEpoch.value)
        return
      if (!this.isDestroyed)
        console.error('[InitManager] Failed to fetch nodes data:', error)
      throw error
    }
  }

  /**
   * 启动 WebSocket 连接和轮询
   */
  private startWebSocketAndPolling(): void {
    // 根据主题配置决定初始连接模式
    const configuredMode = this.appStore.rpcTransportMode
    this.useWebSocket ??= configuredMode === 'websocket'
    this.clearReconnectTimer()

    if (this.useWebSocket) {
      // 尝试建立 WebSocket 连接
      this.connectWebSocket()
    }
    else {
      // HTTP 模式：直接设置 RPC 客户端为 HTTP 模式
      const client = this.rpc.getClient()
      client.setTransport(false)
      this.nodesStore.updateWsState('disconnected', this.config.wsMaxReconnectAttempts)
    }

    // 开始轮询（作为 WebSocket 的补充或备选方案）
    this.startPolling()
  }

  /**
   * 建立 WebSocket 连接
   */
  private async connectWebSocket(): Promise<void> {
    // 如果已回落到 POST 模式或配置为 HTTP 模式，不再尝试 WebSocket
    if (this.useWebSocket === false) {
      return
    }

    const client = this.rpc.getClient()

    // 切换到 WebSocket 模式
    const epoch = telemetryEpoch.value
    client.setTransport(true)
    this.nodesStore.updateWsState('connecting', this.nodesStore.wsReconnectAttempts)

    try {
      // 使用 ping 验证连接，10 秒超时
      await client.ensureWebSocketConnectedWithPing(10000)
      if (this.isDestroyed || epoch !== telemetryEpoch.value) {
        return
      }
      this.nodesStore.updateWsState('connected', 0)
      this.clearReconnectTimer()

      // 连接成功，重置错误状态
      this.appStore.connectionError = false

      // 监听连接状态变化
      this.monitorWebSocketConnection()
    }
    catch (error) {
      if (this.isDestroyed || epoch !== telemetryEpoch.value) {
        return
      }
      console.error('[InitManager] WebSocket connection failed:', error)
      this.nodesStore.updateWsState('disconnected')
      this.scheduleReconnect()
    }
  }

  /**
   * 监控 WebSocket 连接状态
   */
  private monitorWebSocketConnection(): void {
    const client = this.rpc.getClient()
    this.wsCloseUnsubscribe?.()
    this.wsErrorUnsubscribe?.()

    this.wsCloseUnsubscribe = client.onWebSocketClose(({ event, manuallyClosed, url }) => {
      console.warn('[InitManager] WebSocket closed:', {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
        manuallyClosed,
        url,
      })

      if (this.isDestroyed || this.useWebSocket !== true || manuallyClosed) {
        return
      }

      this.nodesStore.updateWsState('disconnected')
      this.scheduleReconnect()
    })

    this.wsErrorUnsubscribe = client.onWebSocketError(({ url }) => {
      console.error('[InitManager] WebSocket error:', url)
    })
  }

  /**
   * 安排重连
   */
  private scheduleReconnect(): void {
    if (this.isDestroyed || this.useWebSocket !== true) {
      return
    }

    if (this.reconnectTimer) {
      return
    }

    const attempts = this.nodesStore.wsReconnectAttempts

    // 达到最大重连次数，回落到 POST 模式
    if (attempts >= this.config.wsMaxReconnectAttempts) {
      console.error('[InitManager] Max reconnect attempts reached, falling back to POST mode')
      this.fallbackToPostMode()
      return
    }

    this.nodesStore.updateWsState('reconnecting', attempts + 1)

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null

      if (this.isDestroyed || this.useWebSocket !== true) {
        return
      }

      try {
        const client = this.rpc.getClient()
        client.close()
        await this.connectWebSocket()
      }
      catch (error) {
        console.error('[InitManager] Reconnect failed:', error)
        this.scheduleReconnect()
      }
    }, this.config.wsReconnectInterval)
  }

  /**
   * 回落到 POST 模式
   */
  private fallbackToPostMode(): void {
    this.useWebSocket = false
    this.clearReconnectTimer()
    this.nodesStore.updateWsState('disconnected', this.config.wsMaxReconnectAttempts)

    // 关闭 WebSocket 连接
    const client = this.rpc.getClient()
    client.setTransport(false)
    client.close()

    // 显示提示
    toast.warning('WebSocket 无法连接，尝试回落 POST 模式。')
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /**
   * 开始轮询（集成浏览器标签页前后台可见性感知，后台自动降频省电省流量）
   */
  private startPolling(): void {
    if (this.isDestroyed) {
      return
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer)
    }

    const interval = this.getEffectivePollInterval()
    this.pollTimer = setInterval(() => {
      this.poll()
    }, interval)

    // 稳定的回调由 DOM 去重，并在销毁时成对移除
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
  }

  private getEffectivePollInterval(): number {
    const normal = this.getPollInterval()
    if (typeof document !== 'undefined' && document.hidden) {
      // 页面在后台时降频至 15 秒，避免无效消耗客户端与服务端资源
      return Math.max(normal, 15000)
    }
    return normal
  }

  /**
   * 执行轮询任务
   */
  private async poll(): Promise<void> {
    if (this.isDestroyed || this.pollOwner) {
      return
    }

    const owner = {}
    this.pollOwner = owner
    const epoch = telemetryEpoch.value

    try {
      this.clientPollTick++
      // 静态节点元数据（名称、硬件、分组）低频刷新（约 60 秒一次），大幅降低轮询压力
      const shouldFetchClients = (this.clientPollTick % 20 === 1) || this.nodesStore.nodes.length === 0

      // 并行执行请求（getNodesLatestStatus 已验证服务可用性，无需重复发送 rpc.ping）
      const [clientsResult, statusesResult] = await Promise.all([
        // 1. 获取节点信息（按需）
        shouldFetchClients
          ? (this.rpc.getNodes(this.requestController.signal) as Promise<Record<string, Client>>)
          : Promise.resolve(null),
        // 2. 获取节点最新状态
        this.rpc.getNodesLatestStatus(this.requestController.signal) as Promise<Record<string, NodeStatus>>,
      ])

      if (this.isDestroyed || epoch !== telemetryEpoch.value) {
        return
      }

      // 更新节点信息（仅在重新获取时）
      if (clientsResult) {
        const shrank = this.nodesStore.nodes.some(node =>
          !clientsResult[node.uuid]
          || (['ipv4', 'ipv6', 'version'] as const).some(key => node[key] && !clientsResult[node.uuid]?.[key]),
        )
        if (shrank) {
          invalidateTelemetry(epoch)
          return
        }
        this.nodesStore.updateNodeClients(clientsResult)
      }

      // 更新节点状态
      if (statusesResult) {
        this.nodesStore.updateNodeStatuses(statusesResult)
      }

      if (clientsResult)
        acceptTelemetry(epoch)

      // 连接恢复正常，重置错误状态
      this.appStore.connectionError = false
    }
    catch (error) {
      if (this.isDestroyed || epoch !== telemetryEpoch.value) {
        return
      }
      if (error instanceof RpcError) {
        console.error('[InitManager] Poll RPC error:', error.message)
      }
      else {
        console.error('[InitManager] Poll error:', error)
      }

      // 一次失败就显示错误
      this.appStore.connectionError = true
    }
    finally {
      if (this.pollOwner === owner)
        this.pollOwner = null
    }
  }

  /**
   * 停止轮询
   */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /**
   * 销毁管理器
   */
  destroy(): void {
    this.isDestroyed = true
    this.stopScopeWatch()
    // Retire this manager's HTTP SDK owners without borrowing a replacement scope.
    this.requestController.abort()
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('focus', this.handleIdentityReview)
      window.removeEventListener?.('pageshow', this.handleIdentityReview)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener?.('visibilitychange', this.handleVisibilityChange)
    }
    this.stopPolling()
    this.clearReconnectTimer()
    this.wsCloseUnsubscribe?.()
    this.wsErrorUnsubscribe?.()
    this.wsCloseUnsubscribe = null
    this.wsErrorUnsubscribe = null
    this.rpc.close()
    this.nodesStore.clearNodes()
    this.isInitialized = false
  }
}

// 单例实例
let initManager: InitManager | null = null

/**
 * 初始化应用
 */
export async function initApp(): Promise<void> {
  if (!initManager) {
    initManager = new InitManager()
  }

  await initManager.init()
}

/**
 * 销毁初始化管理器
 */
export function destroyInitManager(): void {
  if (initManager) {
    initManager.destroy()
    initManager = null
  }
}
