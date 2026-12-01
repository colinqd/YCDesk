package com.ycdesk.server

import android.util.Log
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONObject
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Date
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SignalingServer(
    private val port: Int,
    private val useHttps: Boolean,
    private val authToken: String? = null
) {

    companion object {
        private const val TAG = "SignalingServer"
        private const val SESSION_TIMEOUT_MS = 300000L
        private const val CLOSE_POLICY_VIOLATION = 1008
        private val DEVICE_ID_REGEX = Regex("^[A-Za-z0-9_-]{4,64}$")
        private val SESSION_ID_REGEX = Regex("^[A-Za-z0-9_-]{6,64}$")
    }

    private var server: WebSocketServer? = null
    private val devices = ConcurrentHashMap<String, WebSocket>()
    private val sessions = ConcurrentHashMap<String, SessionInfo>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()

    var logCallback: ((String) -> Unit)? = null
    var deviceCountCallback: ((Int) -> Unit)? = null

    private fun log(message: String) {
        Log.d(TAG, message)
        logCallback?.invoke(message)
    }

    init {
        log("SignalingServer created on port: $port")
        startSessionCleanup()
    }

    private fun startSessionCleanup() {
        scheduler.scheduleAtFixedRate({
            try {
                val now = Date()
                sessions.entries.removeIf { (_, session) ->
                    val age = now.time - session.createdAt.time
                    if (age > SESSION_TIMEOUT_MS) {
                        log("清理过期会话")
                        true
                    } else {
                        false
                    }
                }
            } catch (e: Exception) {
                log("清理会话错误: ${e.message}")
            }
        }, 1, 1, TimeUnit.MINUTES)
    }

    fun start() {
        try {
            log("创建WebSocket服务器...")
            if (useHttps) {
                log("警告: Android 端暂未配置 TLS 密钥库，当前以 WS 明文模式监听，请勿直接暴露至不可信公网")
            }

            server = object : WebSocketServer(InetSocketAddress(port)) {
                override fun onOpen(conn: WebSocket?, handshake: ClientHandshake?) {
                    if (conn == null) return
                    if (!isAuthorized(handshake)) {
                        log("拒绝未授权连接: ${conn.remoteSocketAddress}")
                        conn.close(CLOSE_POLICY_VIOLATION, "Unauthorized")
                        return
                    }
                    log("客户端连接: ${conn.remoteSocketAddress}")
                }

                override fun onClose(conn: WebSocket?, code: Int, reason: String?, remote: Boolean) {
                    log("客户端断开: ${conn?.remoteSocketAddress}, 原因: $reason")
                    if (conn == null) return

                    var removedCount = 0
                    val iterator = devices.entries.iterator()
                    while (iterator.hasNext()) {
                        val entry = iterator.next()
                        if (entry.value === conn && devices.remove(entry.key, conn)) {
                            removedCount++
                            log("设备断开: ${entry.key}")
                        }
                    }
                    if (removedCount > 0) {
                        deviceCountCallback?.invoke(devices.size)
                    }
                }

                override fun onMessage(conn: WebSocket?, message: String?) {
                    if (conn == null || message == null) return

                    log("收到消息: ${message.take(200)}")

                    try {
                        val json = JSONObject(message)
                        val type = json.optString("type")

                        when (type) {
                            "register" -> handleRegister(conn, json)
                            "connect-request" -> handleConnectRequest(conn, json)
                            "connection-response" -> handleConnectionResponse(conn, json)
                            "offer" -> handleOffer(conn, json)
                            "answer" -> handleAnswer(conn, json)
                            "ice-candidate" -> handleIceCandidate(conn, json)
                        }
                    } catch (e: Exception) {
                        log("解析消息失败: ${e.message}")
                    }
                }

                override fun onError(conn: WebSocket?, ex: Exception?) {
                    log("WebSocket错误: ${ex?.message}")
                }

                override fun onStart() {
                    log("服务器启动成功，端口: $port")
                }
            }

            log("启动服务器监听...")
            server?.start()
            log("服务器已启动")
        } catch (e: Exception) {
            log("启动服务器失败: ${e.message}")
            throw e
        }
    }

    private fun isAuthorized(handshake: ClientHandshake?): Boolean {
        val expected = authToken?.trim()
        if (expected.isNullOrEmpty()) return true
        if (handshake == null) return false

        val authHeader = handshake.getFieldValue("Authorization").trim()
        val bearerToken = if (authHeader.startsWith("Bearer ", ignoreCase = true)) {
            authHeader.substring(7).trim()
        } else {
            ""
        }
        val headerToken = handshake.getFieldValue("X-Auth-Token").trim()
        val queryToken = extractQueryToken(handshake.resourceDescriptor ?: "")

        val candidate = when {
            bearerToken.isNotEmpty() -> bearerToken
            headerToken.isNotEmpty() -> headerToken
            queryToken.isNotEmpty() -> queryToken
            else -> ""
        }
        if (candidate.isEmpty()) return false

        return MessageDigest.isEqual(
            expected.toByteArray(StandardCharsets.UTF_8),
            candidate.toByteArray(StandardCharsets.UTF_8)
        )
    }

    private fun extractQueryToken(resourceDescriptor: String): String {
        val qIndex = resourceDescriptor.indexOf('?')
        if (qIndex < 0 || qIndex >= resourceDescriptor.length - 1) return ""
        val query = resourceDescriptor.substring(qIndex + 1)
        for (pair in query.split('&')) {
            val eqIndex = pair.indexOf('=')
            if (eqIndex > 0) {
                val key = pair.substring(0, eqIndex)
                if (key == "token") {
                    return pair.substring(eqIndex + 1).trim()
                }
            }
        }
        return ""
    }

    private fun extractValidId(raw: String?, regex: Regex): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        return if (regex.matches(trimmed)) trimmed else null
    }

    private fun sendError(conn: WebSocket, type: String, reason: String) {
        send(conn, JSONObject().apply {
            put("type", type)
            put("error", reason)
        })
    }

    private fun handleRegister(conn: WebSocket, json: JSONObject) {
        val deviceId = extractValidId(json.optString("deviceId", ""), DEVICE_ID_REGEX)
        if (deviceId == null) {
            sendError(conn, "register-error", "invalid-device-id")
            return
        }

        val existingOwner = devices[deviceId]
        if (existingOwner != null && existingOwner !== conn && existingOwner.isOpen) {
            log("拒绝重复注册劫持: $deviceId")
            sendError(conn, "register-error", "device-id-in-use")
            return
        }

        val iterator = devices.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.value === conn && entry.key != deviceId) {
                devices.remove(entry.key, conn)
            }
        }

        devices[deviceId] = conn
        log("设备注册: $deviceId")
        send(conn, JSONObject().apply {
            put("type", "registered")
            put("deviceId", deviceId)
        })
        deviceCountCallback?.invoke(devices.size)
    }

    private fun handleConnectRequest(conn: WebSocket, json: JSONObject) {
        val senderId = findDeviceBySocket(conn)
        if (senderId == null) {
            send(conn, JSONObject().apply {
                put("type", "connection-failed")
                put("reason", "not-registered")
            })
            return
        }

        val claimedFromId = json.optString("fromDeviceId", "").trim()
        if (claimedFromId.isNotEmpty() && claimedFromId != senderId) {
            log("拒绝伪造 fromDeviceId: claimed=$claimedFromId actual=$senderId")
            send(conn, JSONObject().apply {
                put("type", "connection-failed")
                put("reason", "sender-mismatch")
            })
            return
        }

        val toDeviceId = extractValidId(json.optString("toDeviceId", ""), DEVICE_ID_REGEX)
        if (toDeviceId == null || toDeviceId == senderId) {
            send(conn, JSONObject().apply {
                put("type", "connection-failed")
                put("reason", "invalid-target-device")
                put("toDeviceId", json.optString("toDeviceId", ""))
            })
            return
        }

        log("连接请求: $senderId -> $toDeviceId")

        val targetDevice = devices[toDeviceId]

        if (targetDevice != null && targetDevice.isOpen) {
            val sessionId = generateSessionId()
            sessions[sessionId] = SessionInfo(senderId, toDeviceId, Date())

            send(targetDevice, JSONObject().apply {
                put("type", "incoming-connection")
                put("fromDeviceId", senderId)
                put("sessionId", sessionId)
            })

            log("发送incoming-connection到 $toDeviceId, 会话: $sessionId")
        } else {
            log("目标设备不在线: $toDeviceId")
            send(conn, JSONObject().apply {
                put("type", "connection-failed")
                put("reason", "device-offline")
                put("toDeviceId", toDeviceId)
            })
        }
    }

    private fun handleConnectionResponse(conn: WebSocket, json: JSONObject) {
        val senderId = findDeviceBySocket(conn) ?: return
        val sessionId = extractValidId(json.optString("sessionId", ""), SESSION_ID_REGEX) ?: return
        val accepted = json.optBoolean("accepted", false)

        val session = sessions[sessionId] ?: return
        if (session.toDeviceId != senderId || session.status != "pending") {
            log("拒绝越权或无效状态的连接响应: session=$sessionId sender=$senderId")
            return
        }

        log("连接响应: $sessionId -> ${if (accepted) "accepted" else "rejected"}")
        session.status = if (accepted) "active" else "rejected"

        val fromDevice = devices[session.fromDeviceId]
        if (fromDevice != null && fromDevice.isOpen) {
            send(fromDevice, JSONObject().apply {
                put("type", "connection-result")
                put("accepted", accepted)
                put("sessionId", sessionId)
                put("fromDeviceId", session.fromDeviceId)
                put("toDeviceId", session.toDeviceId)
            })
        }
    }

    private fun resolveAuthorizedRelaySession(
        senderId: String,
        requestedSessionId: String,
        toDeviceId: String,
        allowActiveFallback: Boolean
    ): Pair<String, SessionInfo>? {
        if (requestedSessionId.isNotEmpty()) {
            val validSid = extractValidId(requestedSessionId, SESSION_ID_REGEX) ?: return null
            val session = sessions[validSid] ?: return null
            if (session.status == "rejected") return null
            val isFromSender = session.fromDeviceId == senderId && session.toDeviceId == toDeviceId
            val isToSender = session.toDeviceId == senderId && session.fromDeviceId == toDeviceId
            return if (isFromSender || isToSender) validSid to session else null
        }

        if (!allowActiveFallback) return null
        for ((sid, session) in sessions) {
            if (session.status == "active" &&
                ((session.fromDeviceId == senderId && session.toDeviceId == toDeviceId) ||
                    (session.toDeviceId == senderId && session.fromDeviceId == toDeviceId))
            ) {
                return sid to session
            }
        }
        return null
    }

    private fun handleOffer(conn: WebSocket, json: JSONObject) {
        val senderId = findDeviceBySocket(conn) ?: return
        val toDeviceId = extractValidId(json.optString("toDeviceId", ""), DEVICE_ID_REGEX) ?: return
        val offer = json.optJSONObject("offer") ?: return
        val requestedSessionId = json.optString("sessionId", "").trim()

        val resolved = resolveAuthorizedRelaySession(
            senderId = senderId,
            requestedSessionId = requestedSessionId,
            toDeviceId = toDeviceId,
            allowActiveFallback = true
        ) ?: run {
            log("拒绝未授权 Offer 转发: session=$requestedSessionId $senderId -> $toDeviceId")
            return
        }

        val resolvedSessionId = resolved.first
        log("转发Offer: $resolvedSessionId $senderId -> $toDeviceId")

        val targetDevice = devices[toDeviceId]
        if (targetDevice != null && targetDevice.isOpen) {
            send(targetDevice, JSONObject().apply {
                put("type", "offer")
                put("sessionId", resolvedSessionId)
                put("offer", offer)
                put("fromDeviceId", senderId)
            })
        } else {
            log("转发Offer失败: 目标设备不在线 $toDeviceId")
        }
    }

    private fun handleAnswer(conn: WebSocket, json: JSONObject) {
        val senderId = findDeviceBySocket(conn) ?: return
        val toDeviceId = extractValidId(json.optString("toDeviceId", ""), DEVICE_ID_REGEX) ?: return
        val answer = json.optJSONObject("answer") ?: return
        val requestedSessionId = json.optString("sessionId", "").trim()

        val resolved = resolveAuthorizedRelaySession(
            senderId = senderId,
            requestedSessionId = requestedSessionId,
            toDeviceId = toDeviceId,
            allowActiveFallback = false
        ) ?: run {
            log("拒绝未授权 Answer 转发: session=$requestedSessionId $senderId -> $toDeviceId")
            return
        }

        val resolvedSessionId = resolved.first
        log("转发Answer: $resolvedSessionId $senderId -> $toDeviceId")

        val targetDevice = devices[toDeviceId]
        if (targetDevice != null && targetDevice.isOpen) {
            send(targetDevice, JSONObject().apply {
                put("type", "answer")
                put("sessionId", resolvedSessionId)
                put("answer", answer)
                put("fromDeviceId", senderId)
            })
        }
    }

    private fun handleIceCandidate(conn: WebSocket, json: JSONObject) {
        val senderId = findDeviceBySocket(conn) ?: return
        val toDeviceId = extractValidId(json.optString("toDeviceId", ""), DEVICE_ID_REGEX) ?: return
        val candidate = json.optJSONObject("candidate") ?: return
        val requestedSessionId = json.optString("sessionId", "").trim()

        val resolved = resolveAuthorizedRelaySession(
            senderId = senderId,
            requestedSessionId = requestedSessionId,
            toDeviceId = toDeviceId,
            allowActiveFallback = false
        ) ?: return

        val resolvedSessionId = resolved.first
        val targetDevice = devices[toDeviceId]
        if (targetDevice != null && targetDevice.isOpen) {
            send(targetDevice, JSONObject().apply {
                put("type", "ice-candidate")
                put("sessionId", resolvedSessionId)
                put("candidate", candidate)
                put("fromDeviceId", senderId)
            })
        }
    }

    private fun send(conn: WebSocket, json: JSONObject) {
        if (conn.isOpen && !conn.isClosing) {
            conn.send(json.toString())
        }
    }

    private fun findDeviceBySocket(conn: WebSocket): String? {
        for ((deviceId, socket) in devices) {
            if (socket === conn) {
                return deviceId
            }
        }
        return null
    }

    private val secureRandom = SecureRandom()

    private fun generateSessionId(): String {
        val chars = "abcdefghijklmnopqrstuvwxyz0123456789"
        return (1..12)
            .map { chars[secureRandom.nextInt(chars.length)] }
            .joinToString("")
            .uppercase()
    }

    fun stop() {
        log("停止服务器...")
        scheduler.shutdown()
        try {
            server?.stop()
        } catch (e: Exception) {
            log("停止服务器错误: ${e.message}")
        }
        devices.clear()
        sessions.clear()
        log("服务器已停止")
    }

    fun getOnlineDeviceCount(): Int = devices.size

    private data class SessionInfo(
        val fromDeviceId: String,
        val toDeviceId: String,
        val createdAt: Date,
        @Volatile var status: String = "pending"
    )
}
