package expo.modules.t3agentnotifications

import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList

/** The connector calls this module makes. `register` reaches Android Keystore, which Robolectric lacks. */
internal interface UnifiedPushConnector {
  fun distributors(context: Context): List<String>

  fun saveDistributor(context: Context, distributor: String)

  fun register(context: Context)

  fun unregister(context: Context)
}

internal object SdkUnifiedPushConnector : UnifiedPushConnector {
  override fun distributors(context: Context): List<String> = UnifiedPush.getDistributors(context)

  override fun saveDistributor(context: Context, distributor: String) {
    UnifiedPush.saveDistributor(context, distributor)
  }

  override fun register(context: Context) {
    UnifiedPush.register(context)
  }

  override fun unregister(context: Context) {
    UnifiedPush.unregister(context)
  }
}

/**
 * Owns the UnifiedPush registration in its own preferences file, apart from the FCM store, so
 * signing out of FCM never turns this off. Every write is durable: the connector can deliver to a
 * process that has no JS runtime yet.
 */
object T3UnifiedPush {
  const val STATE_CHANGED_EVENT = "onUnifiedPushStateChanged"
  internal const val PHASE_DISABLED = "disabled"
  internal const val PHASE_REGISTERING = "registering"
  internal const val PHASE_READY = "ready"
  internal const val PHASE_TEMPORARILY_UNAVAILABLE = "temporarily_unavailable"
  internal const val PHASE_UNREGISTERED = "unregistered"
  internal const val PHASE_ERROR = "error"
  internal const val ERROR_NO_DISTRIBUTOR = "no_distributor"
  internal const val ERROR_PERMISSION_DENIED = "permission_denied"
  internal const val ERROR_REGISTRATION_FAILED = "registration_failed"
  internal const val ERROR_CHANNEL_BLOCKED = "channel_blocked"

  private const val TAG = "T3UnifiedPush"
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

  @Volatile internal var connector: UnifiedPushConnector = SdkUnifiedPushConnector
  private val listeners = CopyOnWriteArrayList<() -> Unit>()

  fun addListener(listener: () -> Unit) {
    listeners.addIfAbsent(listener)
  }

  fun removeListener(listener: () -> Unit) {
    listeners.remove(listener)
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
    distributorPackage: String
  ): String {
    val prefs = preferences(context)
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      return fail(context, prefs, ERROR_PERMISSION_DENIED)
    }
    val distributor = chooseDistributor(context, distributorPackage)
      ?: return fail(context, prefs, ERROR_NO_DISTRIBUTOR)
    AgentNotifications.clearUnifiedPushDeliveryState(context)
    val revision = prefs.getLong(REVISION, 0)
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
      .putLong(REVISION, revision + 1)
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
    AgentNotifications.clearUnifiedPushDeliveryState(context)
    try {
      connector.unregister(context)
    } catch (error: Exception) {
      Log.w(TAG, "UnifiedPush unregister failed", error)
    }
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
      prefs.edit()
        .putBoolean(ENABLED, false)
        .putString(PHASE, PHASE_ERROR)
        .putString(ERROR, ERROR_NO_DISTRIBUTOR)
        .remove(SECRET)
        .remove(ENDPOINT)
        .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
        .apply()
      notifyChanged()
      return encode(context, prefs)
    }
    prefs.edit()
      .putString(PHASE, PHASE_REGISTERING)
      .remove(ERROR)
      .putString(DISTRIBUTOR, distributor)
      .putString(SECRET, prefs.getString(SECRET, null) ?: randomHex(32))
      .apply()
    requestRegistration(context, distributor)
    notifyChanged()
    return encode(context, prefs)
  }

  fun distributors(context: Context): List<String> = connector.distributors(context)

  /** A temporary endpoint comes from a fallback distributor, so the chosen one's endpoint stays. */
  @Synchronized
  fun onNewEndpoint(context: Context, endpoint: PushEndpoint) {
    val prefs = preferences(context)
    if (!isEnabledForRegistration(prefs)) return
    val editor = prefs.edit().remove(ERROR)
    if (endpoint.temporary) {
      editor.putString(PHASE, PHASE_TEMPORARILY_UNAVAILABLE)
    } else {
      val previousEndpoint = prefs.getString(ENDPOINT, null)
      val changed = previousEndpoint != endpoint.url
      if (changed && previousEndpoint != null) {
        editor.putString(SECRET, randomHex(32))
        AgentNotifications.clearUnifiedPushDeliveryState(context)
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
    if (!isEnabledForRegistration(prefs)) return
    prefs.edit().putString(PHASE, PHASE_ERROR).putString(ERROR, ERROR_REGISTRATION_FAILED).apply()
    notifyChanged()
  }

  /** The distributor dropped this registration; the server's copy is removed by the sync. */
  @Synchronized
  fun onUnregistered(context: Context) {
    val prefs = preferences(context)
    if (!isEnabledForRegistration(prefs)) return
    prefs.edit()
      .putBoolean(ENABLED, false)
      .putString(PHASE, PHASE_UNREGISTERED)
      .remove(SECRET)
      .remove(ENDPOINT)
      .remove(ERROR)
      .putLong(REVISION, prefs.getLong(REVISION, 0) + 1)
      .apply()
    AgentNotifications.clearUnifiedPushDeliveryState(context)
    notifyChanged()
  }

  @Synchronized
  fun onTempUnavailable(context: Context) {
    val prefs = preferences(context)
    if (!isEnabledForRegistration(prefs)) return
    prefs.edit().putString(PHASE, PHASE_TEMPORARILY_UNAVAILABLE).remove(ERROR).apply()
    notifyChanged()
  }

  /**
   * Opts this device in or out of Live Updates over UnifiedPush. Turning it off cancels the card at
   * once and bumps the revision so the server learns of the change; turning it on bumps the revision
   * so the sync registers with `liveUpdates: true` and the server sends the current card.
   */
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
      AgentNotifications.cancelUnifiedPushCard(context)
    } else {
      AgentNotifications.armUnifiedPushCard(context)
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
    val activitySubscriptionId: String? = null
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
      scheme = prefs.getString(SCHEME, null) ?: "t3code",
      activitySubscriptionId = prefs.getString(ACTIVITY_SUBSCRIPTION_ID, null)
    )
  }

  private fun isEnabledForRegistration(prefs: SharedPreferences): Boolean =
    prefs.getBoolean(ENABLED, false) && prefs.getString(PHASE, PHASE_DISABLED) != PHASE_DISABLED

  /** A distributor that was asked for by name must still be installed; none is swapped in. */
  private fun chooseDistributor(context: Context, requested: String?): String? {
    val available = connector.distributors(context)
    if (available.isEmpty()) return null
    if (!requested.isNullOrEmpty()) return requested.takeIf { it in available }
    return PREFERRED_DISTRIBUTOR.takeIf { it in available } ?: available.first()
  }

  private fun requestRegistration(context: Context, distributor: String) {
    try {
      connector.saveDistributor(context, distributor)
      connector.register(context)
    } catch (error: Exception) {
      Log.w(TAG, "UnifiedPush registration request failed", error)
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
    AgentNotifications.clearUnifiedPushDeliveryState(context)
    notifyChanged()
    return encode(context, prefs)
  }

  private fun notifyChanged() {
    listeners.forEach { listener ->
      try {
        listener()
      } catch (error: Exception) {
        Log.w(TAG, "UnifiedPush state listener failed", error)
      }
    }
  }

  /**
   * A live registration on a muted alert channel reports that in `error`, since Android drops
   * every alert then; the phase stays `ready`, and a recorded failure comes first.
   */
  private fun encode(context: Context, prefs: SharedPreferences): String = JSONObject()
    .put(ENABLED, prefs.getBoolean(ENABLED, false))
    .put(PHASE, prefs.getString(PHASE, PHASE_DISABLED))
    .put(ENVIRONMENT_ID, prefs.getString(ENVIRONMENT_ID, null) ?: JSONObject.NULL)
    .put(DEVICE_ID, prefs.getString(DEVICE_ID, null) ?: JSONObject.NULL)
    .put(ENDPOINT, prefs.getString(ENDPOINT, null) ?: JSONObject.NULL)
    .put(SECRET, prefs.getString(SECRET, null) ?: JSONObject.NULL)
    .put(DISTRIBUTOR, prefs.getString(DISTRIBUTOR, null) ?: JSONObject.NULL)
    .put(
      ERROR,
      prefs.getString(ERROR, null)
        ?: if (alertChannelMuted(context, prefs)) ERROR_CHANNEL_BLOCKED else JSONObject.NULL
    )
    .put(REVISION, prefs.getLong(REVISION, 0))
    .put(
      LAST_RECEIVED_AT,
      if (prefs.contains(LAST_RECEIVED_AT)) prefs.getLong(LAST_RECEIVED_AT, 0) else JSONObject.NULL
    )
    .put(LIVE_UPDATES, prefs.getBoolean(LIVE_UPDATES, false))
    .apply {
      prefs.getString(ACTIVITY_SUBSCRIPTION_ID, null)?.let { put(ACTIVITY_SUBSCRIPTION_ID, it) }
    }
    .toString()

  private fun alertChannelMuted(context: Context, prefs: SharedPreferences): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      prefs.getBoolean(ENABLED, false) &&
      prefs.getString(PHASE, PHASE_DISABLED) == PHASE_READY &&
      context.getSystemService(NotificationManager::class.java)
        .getNotificationChannel(AgentNotifications.ALERT_CHANNEL)?.importance ==
        NotificationManager.IMPORTANCE_NONE

  private fun randomHex(bytes: Int): String = ByteArray(bytes)
    .also { SecureRandom().nextBytes(it) }
    .joinToString("") { "%02x".format(it) }
}
