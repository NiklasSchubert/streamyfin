package expo.modules.backgrounddownloader

import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import java.util.concurrent.atomic.AtomicReference

/** Tracks the default network, so a resume waits for one instead of burning retries offline. */
internal class NetworkWatcher(private val connectivity: ConnectivityManager?) {
  private val current = AtomicReference<Network?>()
  @Volatile private var registered = false

  private val callback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      current.set(network)
    }

    override fun onLost(network: Network) {
      current.compareAndSet(network, null)
    }
  }

  val isAvailable: Boolean
    get() = !registered || current.get() != null

  fun register() {
    val manager = connectivity ?: return
    try {
      current.set(manager.activeNetwork)
      manager.registerDefaultNetworkCallback(callback)
      registered = true
    } catch (e: RuntimeException) {
      Log.w("NetworkWatcher", "Network callback unavailable, not waiting for connectivity: ${e.message}")
    }
  }

  fun unregister() {
    if (!registered) return
    registered = false
    try {
      connectivity?.unregisterNetworkCallback(callback)
    } catch (e: RuntimeException) {
      Log.w("NetworkWatcher", "Unregistering network callback failed: ${e.message}")
    }
  }
}
