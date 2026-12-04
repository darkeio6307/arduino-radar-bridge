package com.radar.bridge

import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.felhr.usbserial.UsbSerialDevice
import com.felhr.usbserial.UsbSerialInterface
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : Activity() {

    companion object {
        private const val ACTION_USB_PERMISSION = "com.radar.bridge.USB_PERMISSION"
        private const val PACKET_TERMINATOR = '.'
        private const val MAX_PACKET_HISTORY = 40
    }

    private lateinit var webView: WebView
    private lateinit var usbManager: UsbManager

    private var serialDevice: UsbSerialDevice? = null
    @Volatile private var currentBaud = 9600
    @Volatile private var permissionGranted = false
    @Volatile private var unexpectedDisconnect = false
    @Volatile private var receiving = false
    private val receiveBuffer = StringBuilder()

    // ==================== NATIVE ANDROID TTS ENGINE ====================
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false
    @Volatile private var ttsSpeaking = false

    // ==================== LOCAL WI-FI WIRELESS SERVER ====================
    private val wirelessRunning = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    @Volatile private var serverPort = 8080
    private val serverExecutor: ExecutorService = Executors.newCachedThreadPool()

    private data class PacketEntry(val id: Int, val raw: String)
    private val packetCounter = AtomicInteger(0)
    private val packetHistory = CopyOnWriteArrayList<PacketEntry>()
    private val activeClients = ConcurrentHashMap<String, Long>()

    @Volatile private var sharedSyncJson = "{}"
    private val syncRev = AtomicInteger(0)

    private fun stateString(): String = when {
        unexpectedDisconnect -> "DISCONNECTED UNEXPECTEDLY"
        serialDevice == null -> "DISCONNECTED"
        receiving -> "RECEIVING"
        else -> "CONNECTED"
    }

    inner class RadarJsBridge {
        @JavascriptInterface
        fun connect(baud: Int): String {
            currentBaud = if (baud > 0) baud else 9600
            return try {
                openSerial()
            } catch (e: Exception) {
                "USB ERROR"
            }
        }

        @JavascriptInterface
        fun disconnect() {
            runOnUiThread { closeSerial(reportUnexpected = false) }
        }

        @JavascriptInterface
        fun isConnected(): Boolean = serialDevice != null

        @JavascriptInterface
        fun getBaud(): Int = currentBaud

        @JavascriptInterface
        fun state(): String = stateString()

        // ---- Native TTS Controls ----
        @JavascriptInterface
        fun speak(text: String, pitch: Double, rate: Double, flush: Boolean): Boolean =
            speakNative(text, pitch.toFloat(), rate.toFloat(), flush)

        @JavascriptInterface
        fun stopSpeak() {
            try { tts?.stop() } catch (_: Exception) {}
            ttsSpeaking = false
            notifyWebTtsState(false)
        }

        @JavascriptInterface
        fun isTtsSpeaking(): Boolean = ttsSpeaking || (tts?.isSpeaking == true)

        // ---- Wireless Host & Two-Way Sync Controls ----
        @JavascriptInterface
        fun startWirelessHost(port: Int): String = startLocalWirelessServer(port)

        @JavascriptInterface
        fun stopWirelessHost() {
            stopLocalWirelessServer()
        }

        @JavascriptInterface
        fun isWirelessRunning(): Boolean = wirelessRunning.get()

        @JavascriptInterface
        fun getWirelessUrl(): String = buildCurrentHostUrl()

        @JavascriptInterface
        fun getWirelessClients(): Int = countRecentClients()

        @JavascriptInterface
        fun pushSyncState(json: String) {
            if (json.startsWith("{")) {
                sharedSyncJson = json
                syncRev.incrementAndGet()
            }
        }

        @JavascriptInterface
        fun pushSimPacket(pkt: String) {
            if (wirelessRunning.get() && pkt.isNotEmpty()) {
                recordPacketForWireless(pkt)
            }
        }

        @JavascriptInterface
        fun copyToClipboard(text: String): Boolean {
            return try {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Radar Wireless URL", text))
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        usbManager = getSystemService(Context.USB_SERVICE) as UsbManager
        initNativeTts()

        webView = WebView(this)
        webView.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_NO_CACHE
        }
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = WebViewClient()
        webView.addJavascriptInterface(RadarJsBridge(), "RadarBridge")
        setContentView(webView)
        webView.loadUrl("file:///android_asset/index.html")

        val filter = IntentFilter().apply {
            addAction(ACTION_USB_PERMISSION)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(usbReceiver, filter, Context.RECEIVER_EXPORTED)
        } else {
            registerReceiver(usbReceiver, filter)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        stopLocalWirelessServer()
        try { unregisterReceiver(usbReceiver) } catch (_: Exception) {}
        closeSerial(reportUnexpected = false)
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Exception) {}
        serverExecutor.shutdownNow()
        webView.destroy()
    }

    // ==================== NATIVE TTS SETUP ====================
    private fun initNativeTts() {
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                val res = tts?.setLanguage(Locale.US)
                ttsReady = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        ttsSpeaking = true
                        notifyWebTtsState(true)
                    }
                    override fun onDone(utteranceId: String?) {
                        ttsSpeaking = false
                        notifyWebTtsState(false)
                    }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        ttsSpeaking = false
                        notifyWebTtsState(false)
                    }
                    override fun onError(utteranceId: String?, errorCode: Int) {
                        ttsSpeaking = false
                        notifyWebTtsState(false)
                    }
                })
            }
        }
    }

    private fun notifyWebTtsState(active: Boolean) {
        if (!::webView.isInitialized) return
        runOnUiThread {
            webView.evaluateJavascript("window.__radarOnTtsState && window.__radarOnTtsState($active);", null)
        }
    }

    private fun speakNative(text: String, pitch: Float, rate: Float, flush: Boolean): Boolean {
        if (!ttsReady || tts == null || text.isBlank()) return false
        return try {
            tts?.setPitch(pitch.coerceIn(0.5f, 2.0f))
            tts?.setSpeechRate(rate.coerceIn(0.5f, 2.0f))
            val mode = if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
            val uid = "radar_tts_" + System.currentTimeMillis()
            tts?.speak(text, mode, null, uid) == TextToSpeech.SUCCESS
        } catch (_: Exception) {
            false
        }
    }

    // ==================== SERIAL USB LOGIC ====================
    @Synchronized
    private fun openSerial(): String {
        closeSerial(reportUnexpected = false)
        unexpectedDisconnect = false

        val devices = usbManager.deviceList
        if (devices.isEmpty()) return "NO DEVICE"

        val device = devices.values.firstOrNull { isSupported(it) } ?: devices.values.first()

        if (!usbManager.hasPermission(device)) {
            val intent = Intent(ACTION_USB_PERMISSION).apply {
                setPackage(packageName)
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_MUTABLE
            } else {
                0
            }
            val pi = PendingIntent.getBroadcast(this, 0, intent, flags)
            usbManager.requestPermission(device, pi)
            return "PERMISSION DENIED"
        }

        val connection = usbManager.openDevice(device) ?: return "USB ERROR"
        val serial = UsbSerialDevice.createUsbSerialDevice(device, connection)
            ?: return "USB ERROR"

        return try {
            serial.open()
            serial.setBaudRate(currentBaud)
            serial.setDataBits(UsbSerialInterface.DATA_BITS_8)
            serial.setStopBits(UsbSerialInterface.STOP_BITS_1)
            serial.setParity(UsbSerialInterface.PARITY_NONE)
            serial.setFlowControl(UsbSerialInterface.FLOW_CONTROL_OFF)
            serial.read(readCallback)
            serialDevice = serial
            permissionGranted = true
            receiving = false
            synchronized(receiveBuffer) { receiveBuffer.setLength(0) }
            "CONNECTED"
        } catch (e: Exception) {
            try { serial.close() } catch (_: Exception) {}
            "USB ERROR"
        }
    }

    private fun isSupported(d: UsbDevice): Boolean = d.interfaceCount > 0

    private val readCallback = object : UsbSerialInterface.UsbReadCallback {
        override fun onReceivedData(data: ByteArray) {
            if (data.isEmpty()) return
            receiving = true
            synchronized(receiveBuffer) {
                for (b in data) {
                    val c = b.toInt().toChar()
                    if (c == PACKET_TERMINATOR) {
                        if (receiveBuffer.isNotEmpty()) {
                            val pkt = receiveBuffer.toString()
                            receiveBuffer.setLength(0)
                            recordPacketForWireless(pkt + ".")
                            pushToWeb(pkt)
                        }
                    } else if (receiveBuffer.length < 128) {
                        receiveBuffer.append(c)
                    } else {
                        receiveBuffer.setLength(0)
                    }
                }
            }
        }
    }

    private fun pushToWeb(rawPacket: String) {
        val safe = JSONObject.quote(rawPacket)
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__radarOnSerialData && window.__radarOnSerialData($safe);", null
            )
        }
    }

    @Synchronized
    private fun closeSerial(reportUnexpected: Boolean) {
        try { serialDevice?.close() } catch (_: Exception) {}
        serialDevice = null
        receiving = false
        synchronized(receiveBuffer) { receiveBuffer.setLength(0) }
        if (reportUnexpected) unexpectedDisconnect = true
    }

    private val usbReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                ACTION_USB_PERMISSION -> {
                    val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    if (granted) {
                        openSerial()
                    }
                }
                UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                    closeSerial(reportUnexpected = true)
                }
            }
        }
    }

    // ==================== WIRELESS STREAM & DYNAMIC IP ====================
    private fun recordPacketForWireless(pkt: String) {
        val id = packetCounter.incrementAndGet()
        packetHistory.add(PacketEntry(id, pkt))
        while (packetHistory.size > MAX_PACKET_HISTORY) {
            packetHistory.removeAt(0)
        }
    }

    private fun detectLocalIpAddress(): String? {
        var bestIp: String? = null
        var bestScore = 999
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            while (interfaces.hasMoreElements()) {
                val nif = interfaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                val name = nif.name.lowercase(Locale.US)
                val addrs = nif.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        val score = when {
                            name.startsWith("ap") || name.startsWith("swlan") -> 1
                            name.startsWith("wlan") -> 2
                            ip.startsWith("192.168.") -> 3
                            ip.startsWith("10.") || ip.startsWith("172.") -> 4
                            else -> 5
                        }
                        if (score < bestScore) {
                            bestScore = score
                            bestIp = ip
                        }
                    }
                }
            }
        } catch (_: Exception) {}
        return bestIp
    }

    private fun buildCurrentHostUrl(): String {
        val ip = detectLocalIpAddress() ?: return "OFFLINE"
        return "http://$ip:$serverPort"
    }

    private fun startLocalWirelessServer(port: Int): String {
        serverPort = if (port in 1024..65535) port else 8080
        if (wirelessRunning.get()) return buildCurrentHostUrl()
        try {
            val sock = ServerSocket(serverPort)
            sock.reuseAddress = true
            serverSocket = sock
            wirelessRunning.set(true)

            serverExecutor.execute {
                while (wirelessRunning.get() && !sock.isClosed) {
                    try {
                        val client = sock.accept()
                        serverExecutor.execute { handleHttpClient(client) }
                    } catch (_: Exception) {
                        if (!wirelessRunning.get()) break
                    }
                }
            }
        } catch (_: Exception) {
            wirelessRunning.set(false)
            return "OFFLINE"
        }
        return buildCurrentHostUrl()
    }

    private fun stopLocalWirelessServer() {
        wirelessRunning.set(false)
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
        activeClients.clear()
    }

    private fun handleHttpClient(socket: Socket) {
        socket.use { sock ->
            try {
                sock.soTimeout = 4000
                val input = BufferedInputStream(sock.getInputStream())
                val output = sock.getOutputStream()

                val reqLine = readLine(input) ?: return
                val parts = reqLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0].uppercase(Locale.US)
                val fullPath = parts[1]

                var contentLength = 0
                while (true) {
                    val line = readLine(input) ?: break
                    if (line.isEmpty()) break
                    if (line.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = line.substringAfter(":").trim().toIntOrNull() ?: 0
                    }
                }

                val pathOnly = fullPath.substringBefore("?")
                val query = fullPath.substringAfter("?", "")
                val clientIp = sock.inetAddress?.hostAddress ?: "client"

                when {
                    method == "OPTIONS" -> {
                        sendResponse(output, "204 No Content", "text/plain", ByteArray(0))
                    }
                    method == "GET" && (pathOnly == "/" || pathOnly == "/index.html") -> {
                        activeClients[clientIp] = System.currentTimeMillis()
                        val htmlBytes = assets.open("index.html").use { it.readBytes() }
                        sendResponse(output, "200 OK", "text/html; charset=utf-8", htmlBytes)
                    }
                    method == "GET" && pathOnly == "/api/stream" -> {
                        activeClients[clientIp] = System.currentTimeMillis()
                        val sinceId = query.split("&")
                            .firstOrNull { it.startsWith("since=") }
                            ?.substringAfter("=")?.toIntOrNull() ?: 0

                        val pktArr = JSONArray()
                        for (entry in packetHistory) {
                            if (entry.id > sinceId) {
                                pktArr.put(JSONObject().apply {
                                    put("id", entry.id)
                                    put("raw", entry.raw)
                                })
                            }
                        }

                        val resJson = JSONObject().apply {
                            put("pktId", packetCounter.get())
                            put("packets", pktArr)
                            put("conn", stateString())
                            put("hostUrl", buildCurrentHostUrl())
                            put("clients", countRecentClients())
                            put("syncRev", syncRev.get())
                            put("sync", try { JSONObject(sharedSyncJson) } catch (_: Exception) { JSONObject() })
                        }
                        sendResponse(
                            output, "200 OK", "application/json; charset=utf-8",
                            resJson.toString().toByteArray(StandardCharsets.UTF_8)
                        )
                    }
                    method == "POST" && pathOnly == "/api/sync" -> {
                        activeClients[clientIp] = System.currentTimeMillis()
                        val bodyBytes = ByteArray(contentLength.coerceIn(0, 65536))
                        var totalRead = 0
                        while (totalRead < bodyBytes.size) {
                            val r = input.read(bodyBytes, totalRead, bodyBytes.size - totalRead)
                            if (r <= 0) break
                            totalRead += r
                        }
                        val jsonStr = String(bodyBytes, 0, totalRead, StandardCharsets.UTF_8)
                        if (jsonStr.startsWith("{")) {
                            sharedSyncJson = jsonStr
                            syncRev.incrementAndGet()
                            val quoted = JSONObject.quote(jsonStr)
                            runOnUiThread {
                                webView.evaluateJavascript(
                                    "window.__radarOnRemoteSync && window.__radarOnRemoteSync($quoted);",
                                    null
                                )
                            }
                        }
                        sendResponse(
                            output, "200 OK", "application/json; charset=utf-8",
                            "{\"ok\":true}".toByteArray(StandardCharsets.UTF_8)
                        )
                    }
                    else -> {
                        sendResponse(
                            output, "404 Not Found", "text/plain",
                            "Not Found".toByteArray(StandardCharsets.UTF_8)
                        )
                    }
                }
            } catch (_: Exception) {}
        }
    }

    private fun readLine(input: BufferedInputStream): String? {
        val baos = ByteArrayOutputStream()
        var prev = -1
        while (true) {
            val b = input.read()
            if (b == -1) return if (baos.size() == 0) null else baos.toString("UTF-8")
            if (b == 10) { // '\n'
                val bytes = baos.toByteArray()
                val len = if (prev == 13 && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                return String(bytes, 0, len, StandardCharsets.UTF_8)
            }
            baos.write(b)
            prev = b
        }
    }

    private fun sendResponse(out: OutputStream, status: String, mime: String, body: ByteArray) {
        val headers = "HTTP/1.1 $status\r\n" +
                "Content-Type: $mime\r\n" +
                "Content-Length: ${body.size}\r\n" +
                "Cache-Control: no-store, no-cache\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: Content-Type\r\n" +
                "Connection: close\r\n\r\n"
        out.write(headers.toByteArray(StandardCharsets.UTF_8))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun countRecentClients(): Int {
        val cutoff = System.currentTimeMillis() - 5000L
        val it = activeClients.entries.iterator()
        while (it.hasNext()) {
            if (it.next().value < cutoff) it.remove()
        }
        return activeClients.size
    }
}
