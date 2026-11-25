/*
 * Copyright (C) 2022 Thibault B.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
// AIOS adaptation: close the allocated context without allocating a replacement.
package local.aios.glass.meta
import video.api.rtmpdroid.Rtmp
import io.github.thibaultbee.streampack.internal.endpoints.ILiveEndpoint
import io.github.thibaultbee.streampack.internal.data.Packet
import io.github.thibaultbee.streampack.listeners.OnConnectionListener
import kotlinx.coroutines.*
internal class OwnedRtmpEndpoint : ILiveEndpoint {
    private var socket: Rtmp? = null
    private val transport = BoundedRtmpTransport()
    @Volatile private var closed = false
    override var onConnectionListener: OnConnectionListener? = null
    override val isConnected get() = synchronized(this) { socket?.isConnected == true }
    override fun configure(config: Int) {}
    override suspend fun connect(url: String) = withContext(Dispatchers.IO) {
        val relay = transport.open(url)
        synchronized(this@OwnedRtmpEndpoint) {
            check(!closed) { "STREAM_STOPPED" }
            val s = Rtmp(); socket = s
            try { s.timeout = 5; s.connect("${relay.url} live=1 timeout=5 socks=127.0.0.1:${relay.proxyPort}") }
            catch (e: Throwable) { disconnect(); throw e }
        }
    }
    override suspend fun startStream() = withContext(Dispatchers.IO) { synchronized(this@OwnedRtmpEndpoint) { checkNotNull(socket).connectStream() } }
    override fun write(packet: Packet) { synchronized(this) { checkNotNull(socket).write(packet.buffer) } }
    override fun disconnect() {
        closed = true
        transport.close()
        synchronized(this) { val s = socket; socket = null; s?.close() }
    }
    override suspend fun stopStream() {}
    override fun release() = disconnect()
}
