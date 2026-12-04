package com.radar.bridge

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import com.felhr.usbserial.UsbSerialDevice
import com.felhr.usbserial.UsbSerialInterface
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class MainActivity : AppCompatActivity(), TextToSpeech.OnInitListener {

    companion object {
        private const val ACTION_USB_PERMISSION = "com.radar.bridge.USB_PERMISSION"
        private const val SERVER_PORT = 8080
        private const val BAUD_RATE = 9600
        private const val UI_PUSH_INTERVAL_MS = 50L // Max 20 Hz to prevent WebView lag
    }

    private lateinit var webView: WebView
    private lateinit var usbManager: UsbManager
    private val mainHandler = Handler(Looper.getMainLooper())

    // USB Serial state
    private var usbConnection: UsbDeviceConnection? = null
    private var serialPort: UsbSerialDevice? = null
    private var connectedDeviceName: String = ""
    @Volatile private var usbConnected: Boolean = false
    private val serialLineBuffer = StringBuilder(128)

    // Latest-value anti-lag radar buffer (never floods UI thread)
    @Volatile private var latestAngle: Int = 90
    @Volatile private var latestDist: Int = 400
    private val radarSeq = AtomicLong(0L)
    private var lastPushedSeq: Long = -1L

    // Native Offline TTS
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady: Boolean = false

    // Embedded Zero-Internet HTTP Server (Port 8080)
    private val serverRunning = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var serverExecutor: ExecutorService? = null
    @Volatile private var cachedHtmlBytes: ByteArray = ByteArray(0)

    // Full Mirrored State (Host UI + Presenter + Laser + Explainer Cards + Logs)
    @Volatile private var mirroredHostStateJson: String = "{}"
    @Volatile private var pendingClientActionJson: String = ""
    private val activeClients = ConcurrentHashMap<String, Long>()

    // Throttled UI Push Runnable (keeps WebView silky smooth even under heavy Arduino serial traffic)
    private val uiPushRunnable = object : Runnable {
        override fun run() {
            val seq = radarSeq.get()
            if (usbConnected && seq != lastPushedSeq) {
                lastPushedSeq = seq
                val a = latestAngle
                val d = latestDist
                webView.evaluateJavascript("window.onNativeRadarData && window.onNativeRadarData($a,$d);", null)
            }
            mainHandler.postDelayed(this, UI_PUSH_INTERVAL_MS)
        }
    }

    private val usbReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                ACTION_USB_PERMISSION -> {
                    val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    val device: UsbDevice? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                    } else {
                        @Suppress("DEPRECATION")
                        intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
                    }
                    if (granted && device != null) {
                        openSerialDevice(device)
                    } else {
                        notifyUsbStatus(false, "Permission denied")
                    }
                }
                UsbManager.ACTION_USB_DEVICE_ATTACHED -> {
                    mainHandler.postDelayed({ scanAndConnectUsb() }, 400L)
                }
                UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                    closeSerialDevice()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Keep screen awake during exhibition demo
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.statusBarColor = Color.parseColor("#040714")
        window.navigationBarColor = Color.parseColor("#040714")

        usbManager = getSystemService(Context.USB_SERVICE) as UsbManager
        tts = TextToSpeech(this, this)

        // Preload index.html into memory for ultra-fast wireless serving
        cachedHtmlBytes = loadAssetBytes("index.html")

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#040714"))
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                allowContentAccess = true
                cacheMode = WebSettings.LOAD_NO_CACHE
                useWideViewPort = true
                loadWithOverviewMode = true
                builtInZoomControls = false
                displayZoomControls = false
            }
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    notifyUsbStatus(usbConnected, connectedDeviceName)
                    notifyServerStatus()
                }
            }
            addJavascriptInterface(AndroidBridge(), "AndroidBridge")
        }

        setContentView(webView)
        webView.loadUrl("file:///android_asset/index.html")

        registerUsbReceivers()
        mainHandler.post(uiPushRunnable)

        // Auto-start local wireless server & check USB on startup
        startHttpServer()
        mainHandler.postDelayed({ scanAndConnectUsb() }, 800L)
    }

    private fun registerUsbReceivers() {
        val permFilter = IntentFilter(ACTION_USB_PERMISSION)
        val usbFilter = IntentFilter().apply {
            addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(usbReceiver, permFilter, Context.RECEIVER_NOT_EXPORTED)
            registerReceiver(usbReceiver, usbFilter, Context.RECEIVER_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(usbReceiver, permFilter)
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(usbReceiver, usbFilter)
        }
    }

    override fun onInit(status: Int) {
        if (status == TextToSpeech.SUCCESS) {
            val res = tts?.setLanguage(Locale.US)
            if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                tts?.setLanguage(Locale.getDefault())
            }
            ttsReady = true
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(uiPushRunnable)
        stopHttpServer()
        closeSerialDevice()
        try {
            unregisterReceiver(usbReceiver)
        } catch (_: Exception) {
        }
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Exception) {
        }
        webView.destroy()
        super.onDestroy()
    }

    // ==================== USB SERIAL ENGINE (ZERO-LAG) ====================

    private fun scanAndConnectUsb() {
        val devices = usbManager.deviceList
        if (devices.isEmpty()) {
            notifyUsbStatus(false, "No USB device")
            return
        }
        val targetDevice = devices.values.firstOrNull { device ->
            UsbSerialDevice.isSupported(device)
        } ?: devices.values.first()

        if (usbManager.hasPermission(targetDevice)) {
            openSerialDevice(targetDevice)
        } else {
            val intent = Intent(ACTION_USB_PERMISSION).setPackage(packageName)
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pi = PendingIntent.getBroadcast(this, 0, intent, flags)
            usbManager.requestPermission(targetDevice, pi)
        }
    }

    private fun openSerialDevice(device: UsbDevice) {
        closeSerialDevice()
        try {
            val conn = usbManager.openDevice(device) ?: run {
                notifyUsbStatus(false, "Failed to open USB")
                return
            }
            val serial = UsbSerialDevice.createUsbSerialDevice(device, conn)
            if (serial == null || !serial.open()) {
                conn.close()
                notifyUsbStatus(false, "Unsupported USB serial chip")
                return
            }
            serial.setBaudRate(BAUD_RATE)
            serial.setDataBits(UsbSerialInterface.DATA_BITS_8)
            serial.setStopBits(UsbSerialInterface.STOP_BITS_1)
            serial.setParity(UsbSerialInterface.PARITY_NONE)
            serial.setFlowControl(UsbSerialInterface.FLOW_CONTROL_OFF)
            serial.read(serialReadCallback)

            usbConnection = conn
            serialPort = serial
            usbConnected = true
            connectedDeviceName = device.productName ?: "Arduino USB"
            notifyUsbStatus(true, connectedDeviceName)
        } catch (e: Exception) {
            notifyUsbStatus(false, e.message ?: "USB Error")
        }
    }

    private val serialReadCallback = UsbSerialInterface.UsbReadCallback { data ->
        if (data == null || data.isEmpty()) return@UsbReadCallback
        val chunk = String(data, StandardCharsets.US_ASCII)
        synchronized(serialLineBuffer) {
            for (ch in chunk) {
                if (ch == '.' || ch == '\n' || ch == '\r') {
                    if (serialLineBuffer.isNotEmpty()) {
                        parseRadarPacket(serialLineBuffer.toString())
                        serialLineBuffer.setLength(0)
                    }
                } else if (serialLineBuffer.length < 64) {
                    serialLineBuffer.append(ch)
                } else {
                    serialLineBuffer.setLength(0)
                }
            }
        }
    }

    private fun parseRadarPacket(raw: String) {
        val cleaned = raw.trim()
        if (cleaned.isEmpty()) return
        val parts = cleaned.split(",")
        if (parts.size < 2) return
        val angle = parts[0].trim().toIntOrNull() ?: return
        val dist = parts[1].trim().toIntOrNull() ?: return

        if (angle in 0..180 && dist in 0..500) {
            latestAngle = angle
            latestDist = dist
            radarSeq.incrementAndGet()
        }
    }

    private fun closeSerialDevice() {
        usbConnected = false
        connectedDeviceName = ""
        try {
            serialPort?.close()
        } catch (_: Exception) {
        }
        try {
            usbConnection?.close()
        } catch (_: Exception) {
        }
        serialPort = null
        usbConnection = null
        notifyUsbStatus(false, "Disconnected")
    }

    private fun notifyUsbStatus(connected: Boolean, label: String) {
        val safeLabel = JSONObject.quote(label)
        mainHandler.post {
            webView.evaluateJavascript(
                "window.onNativeUsbStatus && window.onNativeUsbStatus($connected,$safeLabel);",
                null
            )
        }
    }

    // ==================== ZERO-INTERNET WIRELESS HTTP SERVER ====================

    private fun startHttpServer(): Boolean {
        if (serverRunning.get()) {
            notifyServerStatus()
            return true
        }
        return try {
            val socket = ServerSocket(SERVER_PORT).apply {
                reuseAddress = true
            }
            serverSocket = socket
            serverRunning.set(true)
            val pool = Executors.newFixedThreadPool(8)
            serverExecutor = pool

            Thread {
                while (serverRunning.get()) {
                    try {
                        val client = socket.accept()
                        pool.execute { handleHttpClient(client) }
                    } catch (_: Exception) {
                        if (!serverRunning.get()) break
                    }
                }
            }.apply {
                name = "RadarHttpAcceptThread"
                isDaemon = true
                start()
            }
            notifyServerStatus()
            true
        } catch (_: Exception) {
            serverRunning.set(false)
            notifyServerStatus()
            false
        }
    }

    private fun stopHttpServer() {
        serverRunning.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        try {
            serverExecutor?.shutdownNow()
        } catch (_: Exception) {
        }
        serverExecutor = null
        activeClients.clear()
        notifyServerStatus()
    }

    private fun handleHttpClient(socket: Socket) {
        try {
            socket.soTimeout = 2500
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())

            val headerBytes = ByteArrayOutputStream()
            var prev3 = 0
            var prev2 = 0
            var prev1 = 0
            var b: Int
            var contentLength = 0

            while (input.read().also { b = it } != -1) {
                headerBytes.write(b)
                if (prev3 == '\r'.code && prev2 == '\n'.code && prev1 == '\r'.code && b == '\n'.code) {
                    break
                }
                if (headerBytes.size() > 8192) break
                prev3 = prev2
                prev2 = prev1
                prev1 = b
            }

            val headerText = headerBytes.toString("UTF-8")
            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) {
                socket.close()
                return
            }

            val requestParts = lines[0].split(" ")
            val method = requestParts.getOrNull(0) ?: "GET"
            val fullPath = requestParts.getOrNull(1) ?: "/"
            val path = fullPath.substringBefore("?")

            for (i in 1 until lines.size) {
                val line = lines[i]
                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                    contentLength = line.substringAfter(":").trim().toIntOrNull() ?: 0
                }
            }

            var body = ""
            if (contentLength in 1..65536) {
                val buf = ByteArray(contentLength)
                var readTotal = 0
                while (readTotal < contentLength) {
                    val r = input.read(buf, readTotal, contentLength - readTotal)
                    if (r == -1) break
                    readTotal += r
                }
                body = String(buf, 0, readTotal, StandardCharsets.UTF_8)
            }

            val clientKey = socket.inetAddress?.hostAddress ?: "client"
            val now = System.currentTimeMillis()
            if (path.startsWith("/api/")) {
                activeClients[clientKey] = now
                pruneClients(now)
            }

            when {
                method == "OPTIONS" -> {
                    writeHttpResponse(output, "204 No Content", "text/plain", ByteArray(0))
                }
                path == "/" || path == "/index.html" -> {
                    if (cachedHtmlBytes.isEmpty()) {
                        cachedHtmlBytes = loadAssetBytes("index.html")
                    }
                    writeHttpResponse(output, "200 OK", "text/html; charset=utf-8", cachedHtmlBytes)
                }
                path == "/api/state" && method == "GET" -> {
                    val payload = buildWirelessStateJson().toByteArray(StandardCharsets.UTF_8)
                    writeHttpResponse(output, "200 OK", "application/json; charset=utf-8", payload)
                }
                path == "/api/client-action" && method == "POST" -> {
                    if (body.isNotBlank()) {
                        pendingClientActionJson = body
                        val safe = JSONObject.quote(body)
                        mainHandler.post {
                            webView.evaluateJavascript(
                                "window.onRemoteClientAction && window.onRemoteClientAction($safe);",
                                null
                            )
                        }
                    }
                    val ok = "{\"ok\":true}".toByteArray(StandardCharsets.UTF_8)
                    writeHttpResponse(output, "200 OK", "application/json; charset=utf-8", ok)
                }
                else -> {
                    val notFound = "Not Found".toByteArray(StandardCharsets.UTF_8)
                    writeHttpResponse(output, "404 Not Found", "text/plain", notFound)
                }
            }
            output.flush()
        } catch (_: Exception) {
        } finally {
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun writeHttpResponse(
        out: BufferedOutputStream,
        status: String,
        contentType: String,
        body: ByteArray
    ) {
        val headers = StringBuilder()
            .append("HTTP/1.1 ").append(status).append("\r\n")
            .append("Content-Type: ").append(contentType).append("\r\n")
            .append("Content-Length: ").append(body.size).append("\r\n")
            .append("Access-Control-Allow-Origin: *\r\n")
            .append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
            .append("Access-Control-Allow-Headers: Content-Type\r\n")
            .append("Cache-Control: no-store, no-cache, must-revalidate\r\n")
            .append("Connection: close\r\n\r\n")
            .toString()
        out.write(headers.toByteArray(StandardCharsets.US_ASCII))
        if (body.isNotEmpty()) {
            out.write(body)
        }
    }

    private fun pruneClients(now: Long) {
        val it = activeClients.entries.iterator()
        while (it.hasNext()) {
            if (now - it.next().value > 4500L) {
                it.remove()
            }
        }
    }

    private fun buildWirelessStateJson(): String {
        val now = System.currentTimeMillis()
        pruneClients(now)
        val ip = detectLocalIpAddress()
        val root = JSONObject()
        root.put("serverTime", now)
        root.put("usbConnected", usbConnected)
        root.put("deviceName", connectedDeviceName)
        root.put("clients", activeClients.size)
        root.put("hostIp", ip)
        root.put("hostUrl", "http://$ip:$SERVER_PORT")
        root.put("usbAngle", latestAngle)
        root.put("usbDist", latestDist)
        root.put("usbSeq", radarSeq.get())
        try {
            root.put("host", JSONObject(mirroredHostStateJson))
        } catch (_: Exception) {
            root.put("host", JSONObject())
        }
        return root.toString()
    }

    private fun detectLocalIpAddress(): String {
        var fallbackIp = "192.168.43.1"
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            var preferredIp: String? = null
            while (interfaces != null && interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val name = iface.name.lowercase(Locale.US)
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (!addr.isLoopbackAddress && addr is Inet4Address) {
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172.")) {
                            // Prefer Wi-Fi / Hotspot interfaces first
                            if (name.contains("ap") || name.contains("wlan") || name.contains("swlan") || name.contains("softap")) {
                                preferredIp = ip
                            } else if (preferredIp == null) {
                                fallbackIp = ip
                            }
                        }
                    }
                }
            }
            return preferredIp ?: fallbackIp
        } catch (_: Exception) {
            return fallbackIp
        }
    }

    private fun buildServerInfoJson(): String {
        val now = System.currentTimeMillis()
        pruneClients(now)
        val ip = detectLocalIpAddress()
        return JSONObject().apply {
            put("running", serverRunning.get())
            put("ip", ip)
            put("port", SERVER_PORT)
            put("url", "http://$ip:$SERVER_PORT")
            put("clients", activeClients.size)
        }.toString()
    }

    private fun notifyServerStatus() {
        val info = buildServerInfoJson()
        val safe = JSONObject.quote(info)
        mainHandler.post {
            webView.evaluateJavascript(
                "window.onNativeServerStatus && window.onNativeServerStatus($safe);",
                null
            )
        }
    }

    private fun loadAssetBytes(filename: String): ByteArray {
        return try {
            assets.open(filename).use { it.readBytes() }
        } catch (_: Exception) {
            "<html><body style='background:#040714;color:#fff;font-family:sans-serif;padding:24px'><h2>index.html missing in assets</h2></body></html>"
                .toByteArray(StandardCharsets.UTF_8)
        }
    }

    // ==================== JAVASCRIPT BRIDGE ====================

    inner class AndroidBridge {
        @JavascriptInterface
        fun isNativeApp(): Boolean = true

        @JavascriptInterface
        fun connectUsb() {
            mainHandler.post { scanAndConnectUsb() }
        }

        @JavascriptInterface
        fun disconnectUsb() {
            mainHandler.post { closeSerialDevice() }
        }

        @JavascriptInterface
        fun getUsbStatus(): String {
            return JSONObject().apply {
                put("connected", usbConnected)
                put("deviceName", connectedDeviceName)
            }.toString()
        }

        @JavascriptInterface
        fun startServer(): String {
            startHttpServer()
            return buildServerInfoJson()
        }

        @JavascriptInterface
        fun stopServer(): String {
            stopHttpServer()
            return buildServerInfoJson()
        }

        @JavascriptInterface
        fun getServerInfo(): String {
            return buildServerInfoJson()
        }

        @JavascriptInterface
        fun pushHostState(json: String) {
            if (json.isNotBlank()) {
                mirroredHostStateJson = json
            }
        }

        @JavascriptInterface
        fun speak(text: String, rate: Float, pitch: Float) {
            if (!ttsReady || text.isBlank()) return
            mainHandler.post {
                try {
                    tts?.setSpeechRate(rate.coerceIn(0.6f, 1.8f))
                    tts?.setPitch(pitch.coerceIn(0.6f, 1.6f))
                    tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "radar_alert")
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun stopSpeak() {
            mainHandler.post {
                try {
                    tts?.stop()
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun copyToClipboard(text: String) {
            mainHandler.post {
                try {
                    val cb = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cb.setPrimaryClip(ClipData.newPlainText("Radar URL", text))
                } catch (_: Exception) {
                }
            }
        }
    }
}
