/**
 * Komari RPC2 Client SDK
 * @see https://www.komari.wiki/dev/rpc.html
 */

import { scheduleHistory } from './historyRequests'
import { getTelemetrySignal, invalidateTelemetry, isTelemetryRejection, telemetryEpoch } from './telemetryScope'

// ==================== 类型定义 ====================

/** JSON-RPC 2.0 请求结构 */
interface JsonRpcRequest {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown> | unknown[]
  id: number | string
}

/** JSON-RPC 2.0 成功响应 */
interface JsonRpcSuccessResponse<T = unknown> {
  jsonrpc: '2.0'
  result: T
  id: number | string
}

/** JSON-RPC 2.0 错误响应 */
interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  error: {
    code: number
    message: string
    data?: unknown
  }
  id: number | string | null
}

/** JSON-RPC 2.0 响应 */
type JsonRpcResponse<T = unknown> = JsonRpcSuccessResponse<T> | JsonRpcErrorResponse

const HTTP_PROTOCOL_PREFIX = 'http://'
const HTTPS_PROTOCOL_PREFIX = 'https://'
const WS_PROTOCOL_PREFIX = 'ws://'
const WSS_PROTOCOL_PREFIX = 'wss://'
const DEFAULT_RPC_API_BASE = '/api'
const DEFAULT_RPC_ENDPOINT = `${DEFAULT_RPC_API_BASE}/rpc2`
const TELEMETRY_METHODS = new Set([
  'rpc.ping',
  'common:getNodes',
  'common:getNodesLatestStatus',
  'common:getNodeRecentStatus',
  'common:getRecords',
  'public:queryMetrics',
  'public:getPingMetricStats',
  'public:getPublicPingTasks',
])

function normalizeHttpBaseUrl(baseUrl: string): string {
  const trimmedBaseUrl = baseUrl.trim()

  if (!trimmedBaseUrl) {
    return DEFAULT_RPC_ENDPOINT
  }

  if (trimmedBaseUrl.startsWith(WS_PROTOCOL_PREFIX)) {
    return `${HTTP_PROTOCOL_PREFIX}${trimmedBaseUrl.slice(WS_PROTOCOL_PREFIX.length)}`
  }

  if (trimmedBaseUrl.startsWith(WSS_PROTOCOL_PREFIX)) {
    return `${HTTPS_PROTOCOL_PREFIX}${trimmedBaseUrl.slice(WSS_PROTOCOL_PREFIX.length)}`
  }

  return trimmedBaseUrl
}

function getBrowserOrigin(): string {
  if (typeof window !== 'undefined') {
    return window.location.origin
  }

  return 'http://localhost'
}

/**
 * Safari/iOS 对 WebSocket URL 更严格，必须显式使用 ws:// 或 wss://。
 */
function buildWebSocketUrl(baseUrl: string): string {
  const resolvedUrl = new URL(normalizeHttpBaseUrl(baseUrl), getBrowserOrigin())

  if (resolvedUrl.protocol === 'http:') {
    resolvedUrl.protocol = 'ws:'
  }
  else if (resolvedUrl.protocol === 'https:') {
    resolvedUrl.protocol = 'wss:'
  }
  else if (resolvedUrl.protocol !== 'ws:' && resolvedUrl.protocol !== 'wss:') {
    throw new RpcError(-32000, `Unsupported WebSocket protocol: ${resolvedUrl.protocol}`)
  }

  return resolvedUrl.toString()
}

/** 节点客户端信息 */
export interface Client {
  uuid: string
  token?: string
  name: string
  cpu_name: string
  virtualization: string
  arch: string
  cpu_cores: number
  os: string
  kernel_version: string
  gpu_name?: string
  ipv4?: string
  ipv6?: string
  region: string
  remark?: string
  public_remark: string
  mem_total: number
  swap_total: number
  disk_total: number
  version?: string
  weight: number
  price: number
  premium?: number
  premium_currency?: string
  billing_cycle: number
  auto_renewal: boolean
  currency: string
  expired_at: string
  group: string
  tags: string
  hidden: boolean
  traffic_limit: number
  traffic_limit_type: string
  created_at: string
  updated_at: string
  possible_china?: boolean | null
  possible_china_ipv4?: boolean | null
  possible_china_ipv6?: boolean | null
}

/** 版本信息 */
export interface VersionInfo {
  version: string
  hash: string
}

/**
 * 单个 Ping 任务的最新探测汇总
 * 注意：该字段在 getNodesLatestStatus 响应中实际存在，但官方文档与旧类型定义遗漏，键为 task_id 字符串
 */
export interface NodeStatusPing {
  name: string
  /** 最新探测延迟（毫秒）；<0 表示丢包，与 PingRecord.value === -1 同义 */
  latest: number
  avg: number
  tail: number
  /** 丢包率（%） */
  loss: number
  min: number
  max: number
}

/** 节点状态 */
export interface NodeStatus {
  client: string
  time: string
  cpu: number
  gpu: number
  ram: number
  ram_total: number
  swap: number
  swap_total: number
  load: number
  load5: number
  load15: number
  temp: number
  disk: number
  disk_total: number
  net_in: number
  net_out: number
  net_total_up: number
  net_total_down: number
  process: number
  connections: number
  connections_udp: number
  online: boolean
  uptime: number
  /** 各 Ping 任务最新探测汇总，键为 task_id 字符串 */
  ping?: Record<string, NodeStatusPing>
}

/** 状态记录 */
export interface StatusRecord {
  client: string
  time: string
  cpu: number
  gpu: number
  ram: number
  ram_total: number
  swap: number
  swap_total: number
  load: number
  load5: number
  load15: number
  temp: number
  disk: number
  disk_total: number
  net_in: number
  net_out: number
  net_total_up: number
  net_total_down: number
  process: number
  connections: number
  connections_udp: number
}

/** RPC 错误 */
export class RpcError extends Error {
  code: number
  data?: unknown
  /** Cache epoch in which this refusal was observed, including its own boundary. */
  telemetryEpoch?: number

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }
}

/** RpcClient 配置选项 */
interface RpcClientOptions {
  baseUrl?: string
  timeout?: number
  /** 是否使用 WebSocket，默认 false */
  useWebSocket?: boolean
}

export interface RpcWebSocketCloseInfo {
  event: CloseEvent
  manuallyClosed: boolean
  url: string
}

export interface RpcWebSocketErrorInfo {
  event: Event
  url: string
}

/** JSON-RPC 2.0 客户端 */
class RpcClient {
  private baseUrl: string
  private timeout: number
  private useWebSocket: boolean
  private ws: WebSocket | null = null
  private pendingRequests: Map<number | string, {
    resolve: (value: unknown) => void
    reject: (reason: unknown) => void
  }> = new Map()

  private requestId = 0
  /** WebSocket 连接 Promise（用于等待正在进行的连接） */
  private wsConnectPromise: Promise<void> | null = null
  private cancelWsConnect: (() => void) | null = null
  private manualCloseRequested = false
  private wsCloseListeners: Set<(info: RpcWebSocketCloseInfo) => void> = new Set()
  private wsErrorListeners: Set<(info: RpcWebSocketErrorInfo) => void> = new Set()

  constructor(options: RpcClientOptions = {}) {
    const apiBase = import.meta.env.VITE_API_BASE || DEFAULT_RPC_API_BASE
    this.baseUrl = normalizeHttpBaseUrl(options.baseUrl || `${apiBase}/rpc2`)
    this.timeout = options.timeout || 30000
    this.useWebSocket = options.useWebSocket || false
  }

  private rejectPendingRequests(error: RpcError): void {
    this.pendingRequests.forEach(pending => pending.reject(error))
  }

  private notifyWebSocketClose(info: RpcWebSocketCloseInfo): void {
    this.wsCloseListeners.forEach(listener => listener(info))
  }

  private notifyWebSocketError(info: RpcWebSocketErrorInfo): void {
    this.wsErrorListeners.forEach(listener => listener(info))
  }

  /**
   * 调用 RPC 方法（HTTP POST）
   */
  private async callHttp<T>(method: string, params?: Record<string, unknown> | unknown[], signal?: AbortSignal): Promise<T> {
    const id = ++this.requestId
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      params,
      id,
    }

    if (signal?.aborted) {
      throw new DOMException('Request cancelled', 'AbortError')
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), this.timeout)
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const response = await fetch(this.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      })

      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new RpcError(response.status, typeof body?.message === 'string' ? body.message : `HTTP error: ${response.status}`)
      }

      const data: JsonRpcResponse<T> = await response.json()
      return this.handleResponse(data)
    }
    catch (error) {
      if (signal?.aborted) {
        throw new DOMException('Request cancelled', 'AbortError')
      }
      if (error instanceof RpcError)
        throw error
      throw new RpcError(-32000, `Network error: ${error instanceof Error ? error.message : String(error)}`)
    }
    finally {
      clearTimeout(timeoutId)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 确保 WebSocket 连接已建立并就绪
   * 如果已有连接正在建立中，等待其完成
   */
  private async ensureWebSocketReady(): Promise<void> {
    // 已连接，直接返回
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return
    }

    // 有正在进行的连接，等待它
    if (this.wsConnectPromise) {
      return this.wsConnectPromise
    }

    // 创建新连接
    const connection = this.initWebSocket()
    this.wsConnectPromise = connection
    try {
      await connection
    }
    finally {
      if (this.wsConnectPromise === connection)
        this.wsConnectPromise = null
    }
  }

  /**
   * 初始化 WebSocket 连接
   */
  private initWebSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wsUrl = buildWebSocketUrl(this.baseUrl)
      let isSettled = false
      let connectTimeoutId: ReturnType<typeof setTimeout> | null = null

      const settle = (callback: () => void) => {
        if (isSettled) {
          return
        }

        isSettled = true
        if (connectTimeoutId) {
          clearTimeout(connectTimeoutId)
        }
        if (this.cancelWsConnect === cancel)
          this.cancelWsConnect = null
        callback()
      }
      function cancel() {
        settle(() => reject(new RpcError(-32000, 'WebSocket closed by client')))
      }

      // 关闭现有连接（如果有）
      if (this.ws) {
        this.ws.onopen = null
        this.ws.onerror = null
        this.ws.onmessage = null
        this.ws.onclose = null
        if (this.ws.readyState !== WebSocket.CLOSED) {
          this.ws.close()
        }
      }

      this.manualCloseRequested = false

      let socket: WebSocket

      try {
        socket = new WebSocket(wsUrl)
      }
      catch (error) {
        reject(new RpcError(-32000, `WebSocket connection failed: ${error instanceof Error ? error.message : String(error)}`))
        return
      }

      this.ws = socket
      this.cancelWsConnect = cancel

      connectTimeoutId = setTimeout(() => {
        if (this.ws === socket && socket.readyState !== WebSocket.OPEN) {
          this.manualCloseRequested = true
          socket.close()
        }

        settle(() => {
          reject(new RpcError(-32001, `WebSocket connection timeout after ${this.timeout}ms`))
        })
      }, this.timeout)

      socket.onopen = () => {
        if (this.ws !== socket) {
          socket.close()
          return
        }

        settle(() => resolve())
      }

      socket.onerror = (event) => {
        if (this.ws !== socket)
          return
        this.notifyWebSocketError({ event, url: wsUrl })

        settle(() => {
          reject(new RpcError(-32000, 'WebSocket connection error'))
        })
      }

      socket.onmessage = (event) => {
        if (this.ws !== socket)
          return
        try {
          const data: JsonRpcResponse = JSON.parse(event.data)
          if (data.id === null)
            return
          const pending = this.pendingRequests.get(data.id)
          if (pending) {
            try {
              pending.resolve(this.handleResponse(data))
            }
            catch (error) {
              pending.reject(error)
            }
          }
        }
        catch {
          // Ignore parse errors
        }
      }

      socket.onclose = (event) => {
        const isCurrentSocket = this.ws === socket
        const closeReason = event.reason || `WebSocket closed (code ${event.code})`
        if (!isCurrentSocket) {
          settle(() => reject(new RpcError(-32000, closeReason)))
          return
        }
        const closeInfo: RpcWebSocketCloseInfo = {
          event,
          manuallyClosed: this.manualCloseRequested,
          url: wsUrl,
        }

        if (isCurrentSocket) {
          this.ws = null
        }

        this.rejectPendingRequests(new RpcError(-32000, closeReason))
        this.notifyWebSocketClose(closeInfo)

        if (!isSettled) {
          settle(() => {
            reject(new RpcError(-32000, closeReason))
          })
        }

        if (isCurrentSocket) {
          this.manualCloseRequested = false
        }
      }
    })
  }

  /**
   * 调用 RPC 方法（WebSocket）
   */
  private callWebSocket<T>(method: string, params?: Record<string, unknown> | unknown[], timeoutMs = this.timeout, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      let id: number | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        clearTimeout(timer)
        if (id !== undefined)
          this.pendingRequests.delete(id)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (error: unknown) => {
        cleanup()
        reject(error)
      }
      function onAbort() {
        fail(new DOMException('Request cancelled', 'AbortError'))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const connection = this.ensureWebSocketReady()
      const socket = this.ws
      void connection.then(() => {
        if (signal?.aborted)
          return
        if (this.ws !== socket)
          throw new RpcError(-32000, 'WebSocket connection retired')
        id = ++this.requestId
        const request: JsonRpcRequest = { jsonrpc: '2.0', method, params, id }
        timer = setTimeout(() => fail(new RpcError(-32001, 'Request timeout')), timeoutMs)
        this.pendingRequests.set(id, {
          resolve: (value) => {
            cleanup()
            resolve(value as T)
          },
          reject: fail,
        })

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(request))
        }
        else {
          fail(new RpcError(-32000, 'WebSocket not connected'))
        }
      }).catch(fail)
    })
  }

  /**
   * 处理响应
   */
  private handleResponse<T>(response: JsonRpcResponse<T>): T {
    if ('error' in response) {
      throw new RpcError(response.error.code, response.error.message, response.error.data)
    }
    return response.result
  }

  /**
   * 调用 RPC 方法
   */
  async call<T>(method: string, params?: Record<string, unknown> | unknown[], callerSignal?: AbortSignal): Promise<T> {
    const epoch = telemetryEpoch.value
    const scopeSignal = TELEMETRY_METHODS.has(method) ? getTelemetrySignal() : undefined
    const joined = scopeSignal && callerSignal ? new AbortController() : undefined
    const abort = () => joined?.abort()
    if (joined) {
      callerSignal?.addEventListener('abort', abort, { once: true })
      scopeSignal?.addEventListener('abort', abort, { once: true })
      if (callerSignal?.aborted || scopeSignal?.aborted)
        joined.abort()
    }
    const signal = TELEMETRY_METHODS.has(method)
      ? (joined?.signal ?? scopeSignal)
      : callerSignal
    const run = () => this.useWebSocket ? this.callWebSocket<T>(method, params, this.timeout, signal) : this.callHttp<T>(method, params, signal)
    try {
      if (signal?.aborted)
        throw new DOMException('Request cancelled', 'AbortError')
      const result = ['public:queryMetrics', 'public:getPingMetricStats', 'common:getRecords'].includes(method)
        ? await scheduleHistory(run, signal)
        : await run()
      if (signal?.aborted)
        throw new DOMException('Request cancelled', 'AbortError')
      return result
    }
    catch (error) {
      if (signal?.aborted)
        throw new DOMException('Request cancelled', 'AbortError')
      if (TELEMETRY_METHODS.has(method) && error instanceof RpcError && isTelemetryRejection(error))
        error.telemetryEpoch = invalidateTelemetry(epoch, true) ? epoch + 1 : epoch
      throw error
    }
    finally {
      if (joined) {
        callerSignal?.removeEventListener('abort', abort)
        scopeSignal?.removeEventListener('abort', abort)
      }
    }
  }

  /**
   * 切换传输方式
   */
  setTransport(useWebSocket: boolean): void {
    if (this.useWebSocket !== useWebSocket) {
      this.useWebSocket = useWebSocket
      if (!useWebSocket)
        this.close()
    }
  }

  /**
   * 确保 WebSocket 连接已建立并通过 ping 验证
   */
  async ensureWebSocketConnectedWithPing(timeoutMs = 10000): Promise<void> {
    const epoch = telemetryEpoch.value
    const signal = getTelemetrySignal()
    try {
      await this.callWebSocket<string>('rpc.ping', undefined, timeoutMs, signal)
    }
    catch (error) {
      if (!signal.aborted && isTelemetryRejection(error))
        invalidateTelemetry(epoch, true)
      throw error
    }
  }

  /**
   * 关闭连接
   */
  close(): void {
    const socket = this.ws
    if (socket) {
      this.manualCloseRequested = true
      this.ws = null
      this.wsConnectPromise = null
      this.cancelWsConnect?.()
      this.rejectPendingRequests(new RpcError(-32000, 'WebSocket closed by client'))
      socket.close()
    }
  }

  onWebSocketClose(listener: (info: RpcWebSocketCloseInfo) => void): () => void {
    this.wsCloseListeners.add(listener)
    return () => {
      this.wsCloseListeners.delete(listener)
    }
  }

  onWebSocketError(listener: (info: RpcWebSocketErrorInfo) => void): () => void {
    this.wsErrorListeners.add(listener)
    return () => {
      this.wsErrorListeners.delete(listener)
    }
  }
}

// ==================== KomariRpc 类 ====================

/**
 * Komari RPC 高级封装
 * 提供常用的 Komari API 方法
 */
export class KomariRpc {
  private client: RpcClient

  constructor(options: RpcClientOptions = {}) {
    this.client = new RpcClient(options)
  }

  /**
   * 获取底层 RpcClient 实例
   */
  getClient(): RpcClient {
    return this.client
  }

  // ==================== 内置方法 ====================

  /**
   * Ping 测试
   */
  async ping(signal?: AbortSignal): Promise<string> {
    return this.client.call<string>('rpc.ping', undefined, signal)
  }

  /**
   * 获取版本信息
   */
  async getVersion(): Promise<VersionInfo> {
    return this.client.call<VersionInfo>('rpc.getVersion')
  }

  // ==================== 通用方法 ====================

  /**
   * 获取所有节点信息
   */
  async getNodes(signal?: AbortSignal): Promise<Record<string, Client>> {
    return this.client.call<Record<string, Client>>('common:getNodes', undefined, signal)
  }

  /**
   * 获取所有节点最新状态
   */
  async getNodesLatestStatus(signal?: AbortSignal): Promise<Record<string, NodeStatus>> {
    return this.client.call<Record<string, NodeStatus>>('common:getNodesLatestStatus', undefined, signal)
  }

  /**
   * 获取节点最近状态记录
   */
  async getNodeRecentStatus(uuid: string, limit?: number, signal?: AbortSignal): Promise<{ count: number, records: StatusRecord[] }> {
    return this.client.call<{ count: number, records: StatusRecord[] }>('common:getNodeRecentStatus', { uuid, limit }, signal)
  }

  // ==================== 历史记录方法 ====================

  /**
   * 关闭连接
   */
  close(): void {
    this.client.close()
  }
}

// ==================== 单例 ====================

let sharedRpc: KomariRpc | null = null

/**
 * 获取共享的 KomariRpc 实例
 */
export function getSharedRpc(): KomariRpc {
  if (!sharedRpc) {
    sharedRpc = new KomariRpc()
  }
  return sharedRpc
}
