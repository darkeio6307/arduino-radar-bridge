package com.radar.bridge

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import com.felhr.usbserial.UsbSerialDevice
import com.felhr.usbserial.UsbSerialInterface

class MainActivity : Activity() {

    companion object {
        private const val ACTION_USB_PERMISSION = "com.radar.bridge.USB_PERMISSION"
        private const val PACKET_TERMINATOR = '.'
    }

    private lateinit var webView: WebView
    private lateinit var usbManager: UsbManager

    private var serialDevice: UsbSerialDevice? = null
    private var currentBaud = 9600
    private var permissionGranted = false
    private var unexpectedDisconnect = false
    private var receiving = false
    private var receiveBuffer = StringBuilder()

    private fun stateString(): String = when {
        unexpectedDisconnect -> "DISCONNECTED UNEXPECTEDLY"
        serialDevice == null && permissionGranted -> "DISCONNECTED"
        serialDevice == null && !permissionGranted -> "DISCONNECTED"
        receiving -> "RECEIVING"
        serialDevice != null -> "CONNECTED"
        else -> "DISCONNECTED"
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
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        usbManager = getSystemService(Context.USB_SERVICE) as UsbManager

        webView = WebView(this)
        webView.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
        }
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
        try { unregisterReceiver(usbReceiver) } catch (_: Exception) {}
        closeSerial(reportUnexpected = false)
        webView.destroy()
    }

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
            receiveBuffer.setLength(0)
            "CONNECTED"
        } catch (e: Exception) {
            try { serial.close() } catch (_: Exception) {}
            "USB ERROR"
        }
    }

    private fun isSupported(d: UsbDevice): Boolean =
        d.interfaceCount > 0

    private val readCallback = object : UsbSerialInterface.UsbReadCallback {
        override fun onReceivedData(data: ByteArray) {
            if (data.isEmpty()) return
            receiving = true
            for (b in data) {
                val c = b.toInt().toChar()
                if (c == PACKET_TERMINATOR) {
                    if (receiveBuffer.isNotEmpty()) {
                        pushToWeb(receiveBuffer.toString())
                        receiveBuffer.setLength(0)
                    }
                } else if (receiveBuffer.length < 128) {
                    receiveBuffer.append(c)
                } else {
                    receiveBuffer.setLength(0)
                }
            }
        }
    }

    private fun pushToWeb(rawPacket: String) {
        val safe = rawPacket
            .replace("\\", "\\\\")
            .replace("\"", "\\\"")
            .replace("\n", "\\n")
            .replace("\r", "")
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__radarOnSerialData(\"$safe\");", null
            )
        }
    }

    private fun closeSerial(reportUnexpected: Boolean) {
        try { serialDevice?.close() } catch (_: Exception) {}
        serialDevice = null
        receiving = false
        receiveBuffer.setLength(0)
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
}
