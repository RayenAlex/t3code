package com.margelo.nitro.app.t3platform

import android.content.Context
import android.content.SharedPreferences
import androidx.core.app.NotificationManagerCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import java.security.SecureRandom
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint

/** The connector calls this object makes. `UnifiedPush.register` needs Android Keystore, which Robolectric lacks. */
internal interface T3UnifiedPushConnector {
  fun distributors(context: Context): List<String>

  fun saveDistributor(context: Context, distributor: String)

  fun register(context: Context)

  fun unregister(context: Context)
}

internal object T3SdkUnifiedPushConnector : T3UnifiedPushConnector {
  override fun distributors(context: Context): List<String> = UnifiedPush.getDistributors(context)

  override fun saveDistributor(context: Context, distributor: String) {
    UnifiedPush.saveDistributor(context, distributor)
  }

  override fun register(context: Context) = UnifiedPush.register(context)

  override fun unregister(context: Context) = UnifiedPush.unregister(context)
}

/**
 * This device's UnifiedPush registration, kept in its own preferences file apart from the FCM store,
 * so clearing that store never turns this off. Every write is durable: the connector can deliver to
 * a process that has no JS runtime yet.
 */
object T3UnifiedPush {
  private const val STORE = "t3-unified-push"
  private const val PREFERRED_DISTRIBUTOR = "io.heckel.ntfy"
  private const val ENABLED = "enabled"
  private const val PHASE = "phase"
  private const val DEVICE_ID = "deviceId"
  private const val SECRET = "secret"
  private const val ENDPOINT = "endpoint"
  private const val DISTRIBUTOR = "distributor"
  private const val SCHEME = "scheme"
  private const val ENVIRONMENT_ID = "environmentId"
  private const val ERROR = "error"
  private const val REVISION = "revision"
  private const val LAST_RECEIVED_AT = "lastReceivedAt"
  internal const val LIVE_UPDATES = "liveUpdates"
  private const val ACTIVITY_SUBSCRIPTION_ID = "activitySubscriptionId"

  private const val PHASE_DISABLED = "disabled"
  private const val PHASE_REGISTERING = "registering"
  private const val PHASE_READY = "ready"
  private const val PHASE_TEMPORARILY_UNAVAILABLE = "temporarily_unavailable"
  private const val PHASE_UNREGISTERED = "unregistered"
  private const val PHASE_ERROR = "error"

  private const val ERROR_NO_DISTRIBUTOR = "no_distributor"
  private const val ERROR_PERMISSION_DENIED = "permission_denied"
  private const val ERROR_REGISTRATION_FAILED = "registration_failed"
  private const val ERROR_CHANNEL_BLOCKED = "channel_blocked"

  @Volatile internal var connector: T3UnifiedPushConnector = T3SdkUnifiedPushConnector
  private var listener: Callback<() -> Unit>? = null

  fun setListener(next: Callback<() -> Unit>?) {
    synchronized(this) { listener = next }
  }

  internal fun preferences(context: Context): SharedPreferences =
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE)

  /** The state as JSON, with exactly the keys the shared `UnifiedPushNativeState` decodes. */
  @Synchronized
  fun snapshot(context: Context): String = encode(context, preferences(context))

  @Synchronized
  fun enable(
    context: Context,
    scheme: String,
    environmentId: String,
    distributorPackage: String,
  ): String {
    val prefs = preferences(context)
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      return fail(context, prefs, ERROR_PERMISSION_DENIED)
    }
    val distributor = chooseDistributor(context, distributorPackage)
      ?: return fail(context, prefs, ERROR_NO_DISTRIBUTOR)
    T3AgentNotifications.clearUnifiedPushDeliveryState(context)
    prefs.edit()
      .putBoolean(ENABLED, true)
      .putString(PHASE, PHASE_REGISTERING)
      .remove(ERROR)
      .putString(DEVICE_ID, prefs.getString(DEVICE_ID, null) ?: randomHex(16))
      .putString(SECRET, randomHex(32))
      .remove(ENDPOINT)
      .putString(DISTRIBUTOR, distributor)
      .putString(SCHEME, scheme)
      .putString(ENVIRONMENT_ID, environmentId)
      .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
      .apply()
    requestRegistration(context, distributor)
    notifyChanged()
    return encode(context, prefs)
  }

  @Synchronized
  fun disable(context: Context): String {
    val prefs = preferences(context)
    // The secret and endpoint go first: nothing more can be shown, whatever the connector does.
    prefs.edit()
      .putBoolean(ENABLED, false)
      .putString(PHASE, PHASE_DISABLED)
      .remove(SECRET)
      .remove(ENDPOINT)
      .remove(ENVIRONMENT_ID)
      .remove(ERROR)
      .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
      .apply()
    T3AgentNotifications.clearUnifiedPushDeliveryState(context)
    try {
      connector.unregister(context)
    } catch (_: Exception) {}
    notifyChanged()
    return encode(context, prefs)
  }

  /** Asks the distributor for an endpoint again. A registration that is off stays off. */
  @Synchronized
  fun refresh(context: Context): String {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return encode(context, prefs)
    val distributor = chooseDistributor(context, prefs.getString(DISTRIBUTOR, null))
    if (distributor === null) {
      prefs.edit().putString(PHASE, PHASE_ERROR).putString(ERROR, ERROR_NO_DISTRIBUTOR).apply()
      notifyChanged()
      return encode(context, prefs)
    }
    val secret = prefs.getString(SECRET, null)
    val editor = prefs.edit()
      .putString(PHASE, PHASE_REGISTERING)
      .remove(ERROR)
      .putString(DISTRIBUTOR, distributor)
      .putString(SECRET, secret ?: randomHex(32))
    if (secret === null) editor.putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
    editor.apply()
    requestRegistration(context, distributor)
    notifyChanged()
    return encode(context, prefs)
  }

  fun distributors(context: Context): List<String> = runCatching { connector.distributors(context) }
    .getOrDefault(emptyList())

  @Synchronized
  fun onNewEndpoint(context: Context, endpoint: PushEndpoint) {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return
    val editor = prefs.edit().remove(ERROR)
    // A temporary endpoint comes from a fallback distributor, so the chosen one's endpoint stays.
    if (endpoint.temporary) {
      editor.putString(PHASE, PHASE_TEMPORARILY_UNAVAILABLE)
    } else {
      val previousEndpoint = prefs.getString(ENDPOINT, null)
      val changed = previousEndpoint != endpoint.url
      if (changed && previousEndpoint != null) {
        editor.putString(SECRET, randomHex(32))
        T3AgentNotifications.clearUnifiedPushDeliveryState(context)
      }
      editor.putString(ENDPOINT, endpoint.url).putString(PHASE, PHASE_READY)
      if (changed) editor.putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
    }
    editor.apply()
    notifyChanged()
  }

  @Synchronized
  fun onRegistrationFailed(context: Context) {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return
    prefs.edit().putString(PHASE, PHASE_ERROR).putString(ERROR, ERROR_REGISTRATION_FAILED).apply()
    notifyChanged()
  }

  /** The distributor dropped this registration; the server's copy is removed by the sync. */
  @Synchronized
  fun onUnregistered(context: Context) {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return
    prefs.edit()
      .putBoolean(ENABLED, false)
      .putString(PHASE, PHASE_UNREGISTERED)
      .remove(SECRET)
      .remove(ENDPOINT)
      .remove(ERROR)
      .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
      .apply()
    T3AgentNotifications.clearUnifiedPushDeliveryState(context)
    notifyChanged()
  }

  @Synchronized
  fun onTempUnavailable(context: Context) {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return
    prefs.edit().putString(PHASE, PHASE_TEMPORARILY_UNAVAILABLE).remove(ERROR).apply()
    notifyChanged()
  }

  @Synchronized
  fun setLiveUpdates(context: Context, enabled: Boolean): String {
    val prefs = preferences(context)
    if (prefs.contains(ACTIVITY_SUBSCRIPTION_ID) && prefs.getBoolean(LIVE_UPDATES, false) == enabled) {
      return encode(context, prefs)
    }
    prefs.edit()
      .putBoolean(LIVE_UPDATES, enabled)
      .putString(ACTIVITY_SUBSCRIPTION_ID, randomHex(16))
      .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
      .apply()
    if (!enabled) {
      T3AgentNotifications.cancelUnifiedPushCard(context)
    } else {
      T3AgentNotifications.armUnifiedPushCard(context)
    }
    notifyChanged()
    return encode(context, prefs)
  }

  internal fun isLiveUpdatesEnabled(context: Context): Boolean {
    val prefs = preferences(context)
    return prefs.getBoolean(ENABLED, false) && prefs.getBoolean(LIVE_UPDATES, false)
  }

  /** Records a delivery. It changes nothing the server needs, so no change event follows. */
  @Synchronized
  fun markReceived(context: Context, now: Long) {
    preferences(context).edit().putLong(LAST_RECEIVED_AT, now).apply()
  }

  internal data class Identity(
    val secret: String,
    val deviceId: String,
    val environmentId: String,
    val scheme: String,
    val activitySubscriptionId: String? = null,
  )

  /** What a message must be signed and addressed with; null unless a registration is live. */
  @Synchronized
  internal fun identity(context: Context): Identity? {
    val prefs = preferences(context)
    if (!prefs.getBoolean(ENABLED, false)) return null
    if (prefs.getString(ENDPOINT, null) == null) return null
    return Identity(
      secret = prefs.getString(SECRET, null) ?: return null,
      deviceId = prefs.getString(DEVICE_ID, null) ?: return null,
      environmentId = prefs.getString(ENVIRONMENT_ID, null) ?: return null,
      scheme = prefs.getString(SCHEME, null) ?: "t3nitro",
      activitySubscriptionId = prefs.getString(ACTIVITY_SUBSCRIPTION_ID, null),
    )
  }

  private fun chooseDistributor(context: Context, requested: String?): String? {
    val available = distributors(context)
    if (available.isEmpty()) return null
    if (!requested.isNullOrEmpty() && requested in available) return requested
    return PREFERRED_DISTRIBUTOR.takeIf { it in available } ?: available.first()
  }

  private fun requestRegistration(context: Context, distributor: String) {
    try {
      connector.saveDistributor(context, distributor)
      connector.register(context)
    } catch (_: Exception) {
      preferences(context).edit()
        .putString(PHASE, PHASE_ERROR)
        .putString(ERROR, ERROR_REGISTRATION_FAILED)
        .apply()
    }
  }

  private fun fail(context: Context, prefs: SharedPreferences, error: String): String {
    prefs.edit()
      .putBoolean(ENABLED, false)
      .putString(PHASE, PHASE_ERROR)
      .putString(ERROR, error)
      .remove(SECRET)
      .remove(ENDPOINT)
      .apply()
    T3AgentNotifications.clearUnifiedPushDeliveryState(context)
    notifyChanged()
    return encode(context, prefs)
  }

  private fun notifyChanged() {
    synchronized(this) { listener }?.callAndForget()
  }

  /** A live registration whose alerts the user silenced reports that instead of no error at all. */
  private fun snapshotError(context: Context, prefs: SharedPreferences): Any {
    val stored = prefs.getString(ERROR, null)
    if (stored !== null) return stored
    val live = prefs.getBoolean(ENABLED, false) && prefs.getString(PHASE, PHASE_DISABLED) == PHASE_READY
    if (live && T3AgentNotifications.alertsBlocked(context)) return ERROR_CHANNEL_BLOCKED
    return JSONObject.NULL
  }

  private fun encode(context: Context, prefs: SharedPreferences): String = JSONObject()
    .put(ENABLED, prefs.getBoolean(ENABLED, false))
    .put(PHASE, prefs.getString(PHASE, PHASE_DISABLED))
    .put(ENVIRONMENT_ID, prefs.getString(ENVIRONMENT_ID, null) ?: JSONObject.NULL)
    .put(DEVICE_ID, prefs.getString(DEVICE_ID, null) ?: JSONObject.NULL)
    .put(ENDPOINT, prefs.getString(ENDPOINT, null) ?: JSONObject.NULL)
    .put(SECRET, prefs.getString(SECRET, null) ?: JSONObject.NULL)
    .put(DISTRIBUTOR, prefs.getString(DISTRIBUTOR, null) ?: JSONObject.NULL)
    .put(ERROR, snapshotError(context, prefs))
    .put(REVISION, prefs.getLong(REVISION, 0))
    .put(
      LAST_RECEIVED_AT,
      if (prefs.contains(LAST_RECEIVED_AT)) prefs.getLong(LAST_RECEIVED_AT, 0) else JSONObject.NULL,
    )
    .put(LIVE_UPDATES, prefs.getBoolean(LIVE_UPDATES, false))
    .apply {
      prefs.getString(ACTIVITY_SUBSCRIPTION_ID, null)?.let { put(ACTIVITY_SUBSCRIPTION_ID, it) }
    }
    .toString()

  private fun randomHex(bytes: Int): String = ByteArray(bytes)
    .also { SecureRandom().nextBytes(it) }
    .joinToString("") { "%02x".format(it) }
}
