let online = typeof navigator !== 'undefined' ? navigator.onLine : true
let connectionQuality = 'unknown'
let qualityCheckInterval = null
let customProbeUrl = null

const QUALITY_THRESHOLDS = {
  EXCELLENT: 50,
  GOOD: 100,
  FAIR: 200,
  POOR: 500
}

const listeners = new Set()

function addNetworkListener(callback) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function notifyListeners(event, data) {
  listeners.forEach(callback => {
    try {
      callback(event, data)
    } catch (error) {
      console.error('网络监听器错误:', error)
    }
  })
}

function init(options = {}) {
  customProbeUrl = typeof options.probeUrl === 'string' && options.probeUrl ? options.probeUrl : null
  window.addEventListener('online', handleOnline)
  window.addEventListener('offline', handleOffline)
  
  startQualityCheck()
  
  console.log('网络管理器已初始化, 当前状态:', online ? '在线' : '离线')
}

function handleOnline() {
  online = true
  console.log('网络已连接')
  notifyListeners('online')
}

function handleOffline() {
  online = false
  console.log('网络已断开')
  notifyListeners('offline')
}

function isOnline() {
  return online
}

function getQuality() {
  return connectionQuality
}

function startQualityCheck() {
  stopQualityCheck()
  
  qualityCheckInterval = setInterval(() => {
    checkConnectionQuality()
  }, 10000)
  
  checkConnectionQuality()
}

function stopQualityCheck() {
  if (qualityCheckInterval) {
    clearInterval(qualityCheckInterval)
    qualityCheckInterval = null
  }
}

function classifyLatency(latency) {
  if (latency < QUALITY_THRESHOLDS.EXCELLENT) return 'excellent'
  if (latency < QUALITY_THRESHOLDS.GOOD) return 'good'
  if (latency < QUALITY_THRESHOLDS.FAIR) return 'fair'
  return 'poor'
}

async function checkConnectionQuality() {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    connectionQuality = 'offline'
    notifyListeners('quality-change', { quality: connectionQuality })
    return
  }

  const probeUrl = customProbeUrl || (
    typeof window !== 'undefined' &&
    window.location &&
    /^https?:$/i.test(window.location.protocol)
      ? `${window.location.origin}/health`
      : null
  )

  if (!probeUrl) {
    const conn = typeof navigator !== 'undefined' ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null
    if (conn && typeof conn.rtt === 'number' && conn.rtt > 0) {
      connectionQuality = classifyLatency(conn.rtt)
      notifyListeners('quality-change', { quality: connectionQuality, latency: conn.rtt })
    } else {
      connectionQuality = 'good'
      notifyListeners('quality-change', { quality: connectionQuality })
    }
    return
  }

  try {
    const start = performance.now()
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 5000)

    try {
      await fetch(probeUrl, {
        method: 'HEAD',
        cache: 'no-cache',
        signal: controller.signal
      })
    } finally {
      clearTimeout(timeoutId)
    }

    const latency = performance.now() - start
    connectionQuality = classifyLatency(latency)
    notifyListeners('quality-change', { quality: connectionQuality, latency })
  } catch (error) {
    connectionQuality = 'unknown'
    notifyListeners('quality-change', { quality: connectionQuality })
  }
}

function calculateReconnectDelay(attempt, baseDelay = 1000, maxDelay = 30000) {
  const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay)
  const jitter = delay * 0.1 * Math.random()
  return Math.floor(delay + jitter)
}

function getQualityIcon() {
  switch (connectionQuality) {
    case 'excellent':
      return '🟢'
    case 'good':
      return '🟡'
    case 'fair':
      return '🟠'
    case 'poor':
      return '🔴'
    case 'offline':
      return '⚫'
    default:
      return '⚪'
  }
}

function getQualityText() {
  switch (connectionQuality) {
    case 'excellent':
      return '优秀'
    case 'good':
      return '良好'
    case 'fair':
      return '一般'
    case 'poor':
      return '较差'
    case 'offline':
      return '离线'
    default:
      return '未知'
  }
}

function destroy() {
  window.removeEventListener('online', handleOnline)
  window.removeEventListener('offline', handleOffline)
  stopQualityCheck()
  listeners.clear()
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    init,
    destroy,
    isOnline,
    getQuality,
    addNetworkListener,
    calculateReconnectDelay,
    getQualityIcon,
    getQualityText,
    startQualityCheck,
    stopQualityCheck
  }
}