package com.margelo.nitro.app.t3platform

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.UnsupportedEncodingException
import java.net.URLDecoder
import java.security.GeneralSecurityException
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

class T3AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    T3AgentNotifications.dismiss(context)
  }
}

class T3AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    T3AgentNotifications.expire(context)
  }
}

class T3UnifiedPushActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    T3AgentNotifications.dismissUnifiedPushCard(context, intent)
  }
}

class T3UnifiedPushActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    T3AgentNotifications.expireUnifiedPushCard(context)
  }
}

/** Handles data pushes natively so delivery does not depend on a running JS bridge. */
object T3AgentNotifications {
  private const val STORE = "t3-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  internal const val ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "t3-agent-activity"
  private const val ALERT_TAG = "t3-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val ACTIVITY_ID = 73001
  private const val UP_STORE = "t3-unified-push-activity"
  private const val UP_ACTIVITY_TAG = "t3-up-agent-activity"
  private const val UP_ALERT_TAG = "t3-up-agent-alert"
  private const val UP_ALERT_THREAD_TAG = "$UP_ALERT_TAG-thread:"
  private const val UP_ACTIVITY_ID = 73002

  private const val V1_ACTIVITY_MIGRATED = "v1ActivityMigrated"
  private const val RECEIVED_SEQ = "receivedSeq"
  private const val DISPLAYED_SNAPSHOTS = "displayedSnapshots"
  private const val UP_ALARM_EXPIRES_AT_WALL = "upAlarmExpiresAtWall"
  private const val HAS_LEGACY_UNPERSISTED_CARD = "hasLegacyUnpersistedCard"
  internal const val EXTRA_DISMISSED_SNAPSHOTS = "t3_dismissed_snapshots"

  /** Everything that separates one stream's cards, dismissals and dedupe from the other's. */
  private data class Channel(
    val prefsName: String,
    val activityTag: String,
    val alertTag: String,
    val alertThreadTag: String,
    val activityId: Int,
    val useUpReceivers: Boolean,
  ) {
    val alertSummaryPrefix: String get() = "$alertTag-summary:"
  }

  private val fcmChannel = Channel(
    STORE, ACTIVITY_TAG, ALERT_TAG, ALERT_THREAD_TAG, ACTIVITY_ID, false,
  )
  private val upChannel = Channel(
    UP_STORE, UP_ACTIVITY_TAG, UP_ALERT_TAG, UP_ALERT_THREAD_TAG, UP_ACTIVITY_ID, true,
  )
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L

  private fun instKey(instanceId: String, key: String): String = "inst:$instanceId:$key"

  private fun instanceAlertTag(instanceId: String): String = "$UP_ALERT_TAG:$instanceId"

  private fun instanceAlertThreadTag(instanceId: String): String = "$UP_ALERT_TAG:$instanceId-thread:"

  private fun instanceAlertSummaryPrefix(instanceId: String): String = "$UP_ALERT_TAG:$instanceId-summary:"

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean,
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit().putString("deviceId", deviceId)
      .putString("userId", userId).putString("scheme", scheme)
      .putBoolean("enabled", true).putBoolean("ongoing", ongoingEnabled).apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context, fcmChannel)
    channels(context)
  }

  private fun prefs(context: Context, channel: Channel) =
    context.getSharedPreferences(channel.prefsName, Context.MODE_PRIVATE)

  @Synchronized
  fun clear(context: Context) {
    clearChannel(context, fcmChannel)
  }

  fun clearUnifiedPushDeliveryState(context: Context) = synchronized(T3UnifiedPush) {
    clearUnifiedPushDeliveryStateLocked(context)
  }

  @Synchronized
  private fun clearUnifiedPushDeliveryStateLocked(context: Context) {
    cancelActivity(context, upChannel)
    prefs(context, upChannel).edit().clear().commit()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == upChannel.activityTag ||
        it.tag == upChannel.alertTag ||
        it.tag?.startsWith("${upChannel.alertTag}:") == true ||
        it.tag?.startsWith(upChannel.alertThreadTag) == true ||
        it.tag?.startsWith(upChannel.alertSummaryPrefix) == true
    }.forEach { manager.cancel(it.tag, it.id) }
  }

  @Synchronized
  internal fun migrateLegacyUnifiedPushActivityState(context: Context) {
    val store = prefs(context, upChannel)
    if (store.getBoolean(V1_ACTIVITY_MIGRATED, false)) return
    val legacyKeys = listOf(
      "seenAlertsOrdered",
      "seenAlerts",
      "threadAlertTimes",
      "lastUpdate",
      "lastActive",
      "dismissed",
      "lastTerminal",
      "coveredTerminal",
      "expiresAt",
    )
    val hasLegacy = legacyKeys.any { store.contains(it) }
    val editor = store.edit().putBoolean(V1_ACTIVITY_MIGRATED, true)
    if (hasLegacy) {
      val seenOrdered = store.getString("seenAlertsOrdered", null)
        ?: store.getStringSet("seenAlerts", emptySet())?.takeIf { it.isNotEmpty() }?.joinToString("\n")
      if (seenOrdered != null) {
        editor.putString(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "seenAlertsOrdered"), seenOrdered)
      }
      store.getString("threadAlertTimes", null)?.let {
        editor.putString(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "threadAlertTimes"), it)
      }
      if (store.contains("lastUpdate")) {
        editor.putLong(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "lastUpdate"), store.getLong("lastUpdate", 0L))
      }
      if (store.contains("lastActive")) {
        editor.putBoolean(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "lastActive"), store.getBoolean("lastActive", false))
      }
      if (store.contains("dismissed")) {
        editor.putBoolean(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "dismissed"), store.getBoolean("dismissed", false))
      }
      store.getString("lastTerminal", null)?.let {
        editor.putString(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "lastTerminal"), it)
      }
      store.getString("coveredTerminal", null)?.let {
        editor.putString(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "coveredTerminal"), it)
      }
      if (store.contains("expiresAt")) {
        editor.putLong(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "expiresAt"), store.getLong("expiresAt", 0L))
      }
      if (store.getBoolean("lastActive", false) || store.getLong("expiresAt", 0L) > 0L) {
        editor.putBoolean(HAS_LEGACY_UNPERSISTED_CARD, true)
      }
    }
    if (editor.commit() && hasLegacy) {
      val cleanup = store.edit()
      legacyKeys.forEach { cleanup.remove(it) }
      cleanup.commit()
    }
  }

  @Synchronized
  internal fun clearUnifiedPushInstance(
    context: Context,
    instanceId: String,
    reaggregate: Boolean,
    nowWall: Long = System.currentTimeMillis(),
    nowElapsed: Long = SystemClock.elapsedRealtime(),
  ) {
    val store = prefs(context, upChannel)
    val prefix = "inst:$instanceId:"
    val editor = store.edit()
    store.all.keys.filter { it.startsWith(prefix) }.forEach { editor.remove(it) }
    val displayed = readDisplayedSnapshots(store).filterNot { it.instanceId == instanceId }
    editor.putString(DISPLAYED_SNAPSHOTS, encodeDisplayedSnapshots(displayed).toString())
    if (instanceId == UNIFIED_PUSH_DEFAULT_INSTANCE) editor.remove(HAS_LEGACY_UNPERSISTED_CARD)
    editor.commit()

    val alertTag = instanceAlertTag(instanceId)
    val threadPrefix = instanceAlertThreadTag(instanceId)
    val summaryPrefix = instanceAlertSummaryPrefix(instanceId)
    val manager = manager(context)
    manager.activeNotifications.filter { notification ->
      val tag = notification.tag ?: return@filter false
      tag == alertTag ||
        tag.startsWith(threadPrefix) ||
        tag.startsWith(summaryPrefix) ||
        (instanceId == UNIFIED_PUSH_DEFAULT_INSTANCE &&
          (tag == upChannel.alertTag ||
            tag.startsWith(upChannel.alertThreadTag) ||
            tag.startsWith(upChannel.alertSummaryPrefix)))
    }.forEach { manager.cancel(it.tag, it.id) }

    if (reaggregate) {
      reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
    }
  }

  private fun clearChannel(context: Context, channel: Channel) {
    cancelActivity(context, channel)
    prefs(context, channel).edit().clear().apply()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == channel.activityTag || it.tag == channel.alertTag ||
        it.tag?.startsWith(channel.alertThreadTag) == true ||
        it.tag?.startsWith(channel.alertSummaryPrefix) == true
    }.forEach { manager.cancel(it.tag, it.id) }
  }

  /** Whether the user silenced the channel agent alerts are posted to. */
  internal fun alertsBlocked(context: Context): Boolean {
    val channel = manager(context).getNotificationChannel(ALERT_CHANNEL) ?: return false
    return channel.importance == NotificationManager.IMPORTANCE_NONE
  }

  @Volatile private var threadOnScreen: String? = null

  fun setThreadOnScreen(path: String?) {
    threadOnScreen = path
  }

  @Synchronized
  fun dismiss(context: Context) {
    dismissCard(context, fcmChannel)
  }

  private fun dismissCard(context: Context, channel: Channel) {
    prefs(context, channel).edit().putBoolean("dismissed", true).apply()
    cancelActivity(context, channel)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = prefs(context, fcmChannel).getLong("expiresAt", 0)
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context, fcmChannel)
  }

  fun dismissUnifiedPushCard(
    context: Context,
    intent: Intent? = null,
    nowWall: Long = System.currentTimeMillis(),
    nowElapsed: Long = SystemClock.elapsedRealtime(),
  ) = synchronized(T3UnifiedPush) {
    dismissUnifiedPushCardLocked(context, intent, nowWall, nowElapsed)
  }

  @Synchronized
  private fun dismissUnifiedPushCardLocked(
    context: Context,
    intent: Intent?,
    nowWall: Long,
    nowElapsed: Long,
  ) {
    val store = prefs(context, upChannel)
    val hasSnapshotExtra = intent?.hasExtra(EXTRA_DISMISSED_SNAPSHOTS) == true
    val targets = if (hasSnapshotExtra) {
      decodeDisplayedSnapshots(intent?.getStringExtra(EXTRA_DISMISSED_SNAPSHOTS))
    } else {
      readDisplayedSnapshots(store)
    }
    if (hasSnapshotExtra && targets.isEmpty()) {
      return
    }
    val editor = store.edit()
    if (!hasSnapshotExtra || targets.any { it.instanceId == UNIFIED_PUSH_DEFAULT_INSTANCE }) {
      editor.remove(HAS_LEGACY_UNPERSISTED_CARD)
    }
    if (targets.isEmpty()) {
      for (instanceId in T3UnifiedPush.activeInstanceIds(context)) {
        editor.putBoolean(instKey(instanceId, "dismissed"), true)
      }
    } else {
      for (entry in targets) {
        if (entry.receivedSeq <= 0L) continue
        val currentSeq = store.getLong(instKey(entry.instanceId, "dismissedSeq"), 0L)
        editor.putLong(instKey(entry.instanceId, "dismissedSeq"), maxOf(currentSeq, entry.receivedSeq))
      }
    }
    editor.commit()
    reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
  }

  fun expireUnifiedPushCard(
    context: Context,
    nowWall: Long = System.currentTimeMillis(),
    nowElapsed: Long = SystemClock.elapsedRealtime(),
  ) = synchronized(T3UnifiedPush) {
    expireUnifiedPushCardLocked(context, nowWall, nowElapsed)
  }

  @Synchronized
  private fun expireUnifiedPushCardLocked(context: Context, nowWall: Long, nowElapsed: Long) {
    val store = prefs(context, upChannel)
    val legacyExpiresAt = store.getLong(instKey(UNIFIED_PUSH_DEFAULT_INSTANCE, "expiresAt"), 0L)
    if (store.getBoolean(HAS_LEGACY_UNPERSISTED_CARD, false) && legacyExpiresAt in 1..nowWall) {
      store.edit().remove(HAS_LEGACY_UNPERSISTED_CARD).commit()
    }
    reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
  }

  @Synchronized
  internal fun cancelUnifiedPushCard(context: Context) {
    cancelActivity(context, upChannel)
    val store = prefs(context, upChannel)
    val editor = store.edit()
      .putString(DISPLAYED_SNAPSHOTS, "[]")
      .remove(HAS_LEGACY_UNPERSISTED_CARD)
    store.all.keys.filter { it.endsWith(":snapshotJson") || it.endsWith(":lastActive") }.forEach {
      editor.remove(it)
    }
    for (instanceId in T3UnifiedPush.activeInstanceIds(context)) {
      editor.putBoolean(instKey(instanceId, "dismissed"), true)
    }
    editor.commit()
  }

  @Synchronized
  internal fun armUnifiedPushCard(context: Context) {
    val store = prefs(context, upChannel)
    val editor = store.edit()
    store.all.keys.filter { it.endsWith(":dismissed") || it.endsWith(":dismissedSeq") }.forEach {
      editor.remove(it)
    }
    editor.commit()
  }

  @Synchronized
  internal fun reaggregateUnifiedPushCard(
    context: Context,
    nowWall: Long = System.currentTimeMillis(),
    nowElapsed: Long = SystemClock.elapsedRealtime(),
  ) {
    reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
  }

  private fun reaggregateUnifiedPushCardLocked(
    context: Context,
    nowWall: Long,
    nowElapsed: Long,
  ) {
    val store = prefs(context, upChannel)
    if (!T3UnifiedPush.isLiveUpdatesEnabled(context)) {
      cancelActivity(context, upChannel)
      store.edit().putString(DISPLAYED_SNAPSHOTS, "[]").commit()
      return
    }
    val identities = T3UnifiedPush.activeIdentitiesByInstance(context)
    val snapshots = mutableListOf<LiveUpdateSnapshot>()
    val editor = store.edit()
    var pruned = false
    for ((instanceId, identity) in identities) {
      val raw = store.getString(instKey(instanceId, "snapshotJson"), null) ?: continue
      val parsed = decodeSnapshot(raw, instanceId, identity.environmentId, identity.serverLabel)
      if (parsed == null || UnifiedPushAggregation.remainingMs(parsed, nowWall, nowElapsed) <= 0L) {
        editor.remove(instKey(instanceId, "snapshotJson"))
        pruned = true
        continue
      }
      val dismissedSeq = store.getLong(instKey(instanceId, "dismissedSeq"), 0L)
      val legacyDismissed = store.getBoolean(instKey(instanceId, "dismissed"), false)
      val dismissed = (legacyDismissed && parsed.receivedSeq == 0L) ||
        (dismissedSeq > 0L && parsed.receivedSeq <= dismissedSeq)
      val covered = isCovered(store, store.getString(instKey(instanceId, "lastTerminal"), null), instanceId)
      if (!dismissed && !covered) {
        snapshots.add(parsed)
      }
    }
    if (pruned) editor.commit()

    val aggregated = UnifiedPushAggregation.aggregate(snapshots, nowWall, nowElapsed)
    if (aggregated == null) {
      if (store.getBoolean(HAS_LEGACY_UNPERSISTED_CARD, false)) return
      cancelActivity(context, upChannel)
      store.edit().putString(DISPLAYED_SNAPSHOTS, "[]").commit()
      return
    }

    store.edit()
      .remove(HAS_LEGACY_UNPERSISTED_CARD)
      .putString(DISPLAYED_SNAPSHOTS, encodeDisplayedSnapshots(aggregated.includedSnapshots).toString())
      .putLong(UP_ALARM_EXPIRES_AT_WALL, aggregated.earliestExpiresAtWall)
      .commit()
    channels(context)
    showUnifiedPushActivity(
      context = context,
      scheme = T3UnifiedPush.scheme(context),
      aggregated = aggregated,
    )
  }

  fun openLiveUpdateSettings(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < 36) return false
    val intent = Intent("android.settings.MANAGE_APP_PROMOTED_NOTIFICATIONS").apply {
      putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return runCatching {
      context.startActivity(intent)
      true
    }.getOrElse {
      runCatching {
        val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(fallback)
        true
      }.getOrDefault(false)
    }
  }

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val store = prefs(context, fcmChannel)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = store.getString("deviceId", null)
    val userId = store.getString("userId", null)
    val registered = store.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = store.getString("scheme", "t3nitro") ?: "t3nitro"
      val alerted = showAlert(context, store, fcmChannel, scheme, data, instanceId = null)
      updateActivity(
        context, store, fcmChannel, scheme, store.getBoolean("ongoing", false),
        data, updatedAt, alerted,
      )
    }
  }

  internal const val UNIFIED_PUSH_PROTOCOL = "t3-up-v1"
  private const val MAX_UNIFIED_PUSH_BYTES = 4096
  private const val MAX_ALERT_ID_LENGTH = 128
  private const val MAX_ALERT_TITLE_LENGTH = 120
  private const val MAX_ALERT_BODY_LENGTH = 608
  private const val MAX_PATH_LENGTH = 512
  private val UNIFIED_PUSH_SIGNATURE = Regex("^[a-f0-9]{64}$")

  /**
   * Routes a signed UnifiedPush payload strictly by `instance`. Ordinary alerts run independently
   * before Live Update aggregation so an incompatible or stale card never swallows an alert.
   */
  fun receiveUnifiedPush(
    context: Context,
    raw: ByteArray,
    instance: String,
    nowWall: Long = System.currentTimeMillis(),
    nowElapsed: Long = SystemClock.elapsedRealtime(),
  ) = synchronized(T3UnifiedPush) {
    val identity = T3UnifiedPush.identity(context, instance) ?: return@synchronized
    receiveUnifiedPushLocked(
      context = context,
      raw = raw,
      identity = identity,
      liveUpdates = T3UnifiedPush.isLiveUpdatesEnabled(context),
      nowWall = nowWall,
      nowElapsed = nowElapsed,
    )
  }

  @Synchronized
  private fun receiveUnifiedPushLocked(
    context: Context,
    raw: ByteArray,
    identity: T3UnifiedPush.Identity,
    liveUpdates: Boolean,
    nowWall: Long,
    nowElapsed: Long,
  ) {
    val decoded = decodeUnifiedPushFields(raw, identity, nowWall) ?: return
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
    channels(context)
    val store = prefs(context, upChannel)
    val alerted = decoded.alert?.let {
      showAlert(context, store, upChannel, identity.scheme, it, instanceId = identity.instanceId)
    } ?: false
    val sameSubscription = decoded.data["activity_subscription_id"] == identity.activitySubscriptionId
    val clearing = decoded.data["active"] == "false" &&
      decoded.data["activity_expires_at"] == "0" &&
      decoded.data["activity_phase"].orEmpty().isEmpty()
    if (decoded.hasActivity && sameSubscription && (liveUpdates || clearing)) {
      applyUnifiedPushActivity(
        context = context,
        store = store,
        identity = identity,
        liveUpdates = liveUpdates,
        data = decoded.data,
        updatedAt = decoded.updatedAt,
        alerted = alerted,
        clearing = clearing,
        nowWall = nowWall,
        nowElapsed = nowElapsed,
      )
    }
    T3UnifiedPush.markReceived(context, identity.instanceId, nowWall)
  }

  private fun applyUnifiedPushActivity(
    context: Context,
    store: SharedPreferences,
    identity: T3UnifiedPush.Identity,
    liveUpdates: Boolean,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean,
    clearing: Boolean,
    nowWall: Long,
    nowElapsed: Long,
  ) {
    val id = identity.instanceId
    val subId = identity.activitySubscriptionId.orEmpty()
    val storedSubId = store.getString(instKey(id, "lastSubId"), null)
    val sameStoredSub = storedSubId == null || storedSubId == subId
    val lastUpdate = if (sameStoredSub) store.getLong(instKey(id, "lastUpdate"), 0L) else 0L
    val terminal = singleTerminal(data)
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null && (updatedAt >= lastUpdate ||
        store.getString(instKey(id, "lastTerminal"), null) == covered)
    ) {
      store.edit().putString(instKey(id, "coveredTerminal"), covered).commit()
    }
    if (updatedAt <= lastUpdate) {
      if (isCovered(store, store.getString(instKey(id, "lastTerminal"), null), id)) {
        reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
      }
      return
    }
    val wasActive = store.getBoolean(instKey(id, "lastActive"), false)
    val editor = store.edit()
      .putString(instKey(id, "lastSubId"), subId)
      .putLong(instKey(id, "lastUpdate"), updatedAt)
      .putString(instKey(id, "lastTerminal"), terminal)

    if (clearing) {
      editor
        .putBoolean(instKey(id, "lastActive"), false)
        .remove(instKey(id, "coveredTerminal"))
        .remove(instKey(id, "snapshotJson"))
        .putBoolean(instKey(id, "dismissed"), false)
        .remove(instKey(id, "dismissedSeq"))
        .commit()
      if (id == UNIFIED_PUSH_DEFAULT_INSTANCE) {
        store.edit().remove(HAS_LEGACY_UNPERSISTED_CARD).commit()
      }
      reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
      return
    }

    val active = data["active"] == "true"
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = UnifiedPushAggregation.computeConservativeRemainingMs(
      expiresAt = expiresAt,
      updatedAt = updatedAt,
      receivedWallTime = nowWall,
    )
    editor.putBoolean(instKey(id, "lastActive"), active)
    if (remainingMs <= 0L || !liveUpdates) {
      editor
        .remove(instKey(id, "snapshotJson"))
        .putBoolean(instKey(id, "dismissed"), false)
        .remove(instKey(id, "dismissedSeq"))
        .commit()
      reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
      return
    }

    val nextSeq = store.getLong(RECEIVED_SEQ, 0L) + 1L
    val activityData = data.filterKeys { it == "active" || it.startsWith("activity_") }
    val snapshot = LiveUpdateSnapshot(
      instanceId = id,
      environmentId = identity.environmentId,
      serverLabel = identity.serverLabel,
      updatedAt = updatedAt,
      receivedSeq = nextSeq,
      receivedWallTime = nowWall,
      savedAtElapsed = nowElapsed,
      expiresAtWall = nowWall + remainingMs,
      expiresAtElapsed = nowElapsed + remainingMs,
      active = active,
      phase = data["activity_phase"].orEmpty(),
      data = activityData,
    )
    editor
      .putLong(RECEIVED_SEQ, nextSeq)
      .putString(instKey(id, "snapshotJson"), encodeSnapshot(snapshot).toString())
    if (active && !wasActive) {
      editor.putBoolean(instKey(id, "dismissed"), false).remove(instKey(id, "dismissedSeq"))
    }
    editor.commit()
    T3UnifiedPush.clearLegacyActivityRefresh(context, id)
    reaggregateUnifiedPushCardLocked(context, nowWall, nowElapsed)
  }

  internal data class UnifiedPushFields(
    val data: Map<String, String>,
    val alert: Map<String, String>?,
    val hasActivity: Boolean,
    val updatedAt: Long,
  )

  internal fun decodeUnifiedPush(
    raw: ByteArray,
    identity: T3UnifiedPush.Identity,
    nowWall: Long = System.currentTimeMillis(),
  ): Map<String, String>? = decodeUnifiedPushFields(raw, identity, nowWall)?.data

  private fun decodeUnifiedPushFields(
    raw: ByteArray,
    identity: T3UnifiedPush.Identity,
    nowWall: Long,
  ): UnifiedPushFields? {
    if (raw.isEmpty() || raw.size > MAX_UNIFIED_PUSH_BYTES) return null
    return try {
      val outer = JSONObject(String(raw, Charsets.UTF_8))
      val payload = outer.getString("payload")
      if (outer.getString("up") != "1" || payload.isEmpty()) return null
      if (!verifyUnifiedPushSignature(payload, outer.getString("signature"), identity.secret)) return null
      val decoded = Base64.decode(payload, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
      val inner = JSONObject(String(decoded, Charsets.UTF_8))
      val data = mutableMapOf<String, String>()
      for (key in inner.keys()) {
        val value = inner.get(key)
        if (value !is String) return null
        data[key] = value
      }
      val updatedAt = data["updated_at"]?.toLongOrNull() ?: return null
      if (data["t3_kind"] != "agent_activity" ||
        data["device_id"] != identity.deviceId ||
        data["environment_id"] != identity.environmentId ||
        updatedAt !in (nowWall - MAX_MESSAGE_AGE_MS)..(nowWall + MAX_MESSAGE_AGE_MS)
      ) {
        return null
      }
      val alert: Map<String, String>?
      if (data.containsKey("alert_id")) {
        if (!isAcceptableUnifiedPushAlert(data, identity, nowWall)) return null
        alert = data.filterKeys { it.startsWith("alert_") || it == "updated_at" }
      } else {
        alert = null
      }
      val hasActivity = data.containsKey("active")
      if (hasActivity && !isAcceptableUnifiedPushActivity(data, identity.environmentId)) {
        if (alert == null) return null
        return UnifiedPushFields(data, alert, false, updatedAt)
      }
      if (alert == null && !hasActivity) return null
      UnifiedPushFields(data, alert, hasActivity, updatedAt)
    } catch (_: JSONException) {
      null
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  /** HMAC-SHA256 over `t3-up-v1.` and the payload, keyed by the hex secret; the same on the server. */
  internal fun verifyUnifiedPushSignature(payload: String, signature: String, secretHex: String): Boolean {
    if (!UNIFIED_PUSH_SIGNATURE.matches(signature)) return false
    return try {
      val mac = Mac.getInstance("HmacSHA256")
      mac.init(SecretKeySpec(hexToBytes(secretHex), "HmacSHA256"))
      val expected = mac.doFinal("$UNIFIED_PUSH_PROTOCOL.$payload".toByteArray(Charsets.US_ASCII))
        .joinToString("") { "%02x".format(it) }
      MessageDigest.isEqual(
        expected.toByteArray(Charsets.US_ASCII),
        signature.toByteArray(Charsets.US_ASCII),
      )
    } catch (_: GeneralSecurityException) {
      false
    } catch (_: IllegalArgumentException) {
      false
    }
  }

  internal fun isAcceptableUnifiedPushAlert(
    data: Map<String, String>,
    identity: T3UnifiedPush.Identity,
    nowWall: Long = System.currentTimeMillis(),
  ): Boolean {
    if (data["t3_kind"] != "agent_activity") return false
    if (data["device_id"] != identity.deviceId) return false
    if (data["environment_id"] != identity.environmentId) return false
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return false
    if (updatedAt !in (nowWall - MAX_MESSAGE_AGE_MS)..(nowWall + MAX_MESSAGE_AGE_MS)) return false
    val alertId = data["alert_id"]
    if (alertId == null || !isCleanIdentifier(alertId, MAX_ALERT_ID_LENGTH)) return false
    data["alert_group"]?.let { if (!isCleanIdentifier(it, MAX_ALERT_ID_LENGTH)) return false }
    if (!isCleanIdentifier(data["alert_title"].orEmpty(), MAX_ALERT_TITLE_LENGTH)) return false
    if (!isCleanIdentifier(data["alert_body"].orEmpty(), MAX_ALERT_BODY_LENGTH)) return false
    return hasValidAlertPath(data["alert_path"], identity.environmentId, data["test"] == "1")
  }

  private val ACTIVITY_PHASES = setOf(
    "starting", "running", "waiting_for_approval", "waiting_for_input", "stale", "completed", "failed",
  )

  private fun isAcceptableUnifiedPushActivity(
    data: Map<String, String>,
    environmentId: String,
  ): Boolean {
    val active = data["active"]
    if (active != "true" && active != "false") return false
    val phase = data["activity_phase"].orEmpty()
    if (phase.isNotEmpty() && phase !in ACTIVITY_PHASES) return false
    val expiresAt = data["activity_expires_at"]?.toLongOrNull() ?: return false
    if (expiresAt < 0) return false
    if (!isCleanIdentifier(data["activity_title"].orEmpty(), MAX_ALERT_TITLE_LENGTH)) return false
    if (!isBoundedPlainLine(data["activity_chip"], 32)) return false
    if (!isBoundedPlainLine(data["activity_body"], 600)) return false
    val path = data["activity_path"] ?: return false
    val clearing = active == "false" && expiresAt == 0L && phase.isEmpty()
    if (path.length > MAX_PATH_LENGTH || !hasValidAlertPath(path, environmentId, clearing)) {
      return false
    }
    if (clearing) return true
    if (expiresAt == 0L || phase.isEmpty()) return false
    for (index in 0..4) {
      val line = data["activity_line_$index"] ?: continue
      if (!isBoundedPlainLine(line, 600)) return false
    }
    for ((key, value) in data) {
      if (!key.startsWith("activity_") && key != "active") continue
      if (key.startsWith("activity_line_")) {
        val index = key.removePrefix("activity_line_").toIntOrNull() ?: return false
        if (index !in 0..4) return false
      } else if (key !in ACTIVITY_ALLOWED_KEYS) {
        return false
      }
      if (value.codePointCount(0, value.length) > 600) return false
    }
    return true
  }

  private val ACTIVITY_ALLOWED_KEYS = setOf(
    "active",
    "activity_chip",
    "activity_title",
    "activity_phase",
    "activity_active_count",
    "activity_attention_count",
    "activity_subscription_id",
    "activity_body",
    "activity_path",
    "activity_expires_at",
  )

  private fun isBoundedPlainLine(value: String?, maxLength: Int): Boolean {
    if (value == null || value.length > maxLength) return false
    return value.none { Character.isISOControl(it) && it != '\t' }
  }

  internal fun hasValidAlertPath(path: String?, environmentId: String, test: Boolean): Boolean {
    if (path == null || path.isEmpty()) return false
    if (test) return path == "/"
    if (path.contains('?') || path.contains('#') || path.any { Character.isISOControl(it) }) {
      return false
    }
    val segments = path.split('/')
    if (segments.size != 4 || segments[0] != "" || segments[1] != "threads") return false
    val environment = segments[2]
    val thread = segments[3]
    if (environment.isEmpty() || thread.isEmpty()) return false
    return try {
      val decodedThread = URLDecoder.decode(thread, "UTF-8")
      URLDecoder.decode(environment, "UTF-8") == environmentId &&
        decodedThread != "." && decodedThread != ".." &&
        decodedThread.none { Character.isISOControl(it) }
    } catch (_: UnsupportedEncodingException) {
      false
    } catch (_: IllegalArgumentException) {
      false
    }
  }

  private fun isCleanIdentifier(value: String, maxLength: Int): Boolean =
    isWithinLength(value, maxLength) && value.none { Character.isISOControl(it) }

  private fun isWithinLength(value: String?, maxLength: Int): Boolean =
    value != null && value.isNotEmpty() && value.codePointCount(0, value.length) <= maxLength

  private fun hexToBytes(hex: String): ByteArray {
    require(hex.length % 2 == 0)
    return hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
  }

  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    store: SharedPreferences,
    channel: Channel,
    scheme: String,
    data: Map<String, String>,
    instanceId: String?,
  ): Boolean {
    val alertId = data["alert_id"]
    val seenKey = instanceId?.let { instKey(it, "seenAlertsOrdered") } ?: "seenAlertsOrdered"
    val seen = store.getString(seenKey, null)?.split('\n')
      ?: if (instanceId == null) store.getStringSet("seenAlerts", emptySet()).orEmpty().toList() else emptyList()
    if (alertId != null && alertId !in seen) {
      val resumed = runCatching {
        ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
      }.getOrDefault(false)
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val current = advanceThreadAlert(store, data, instanceId)
      if (!onScreen && current) {
        postAlert(context, channel, scheme, data, alertId, instanceId)
      }
      store.edit().remove("seenAlerts").putString(
        seenKey,
        (seen.takeLast(63) + alertId).joinToString("\n"),
      ).apply()
      return !onScreen && current && (
        Build.VERSION.SDK_INT < 26 ||
          manager(context).getNotificationChannel(ALERT_CHANNEL)?.importance !=
          NotificationManager.IMPORTANCE_NONE
        )
    }
    return false
  }

  private fun postAlert(
    context: Context,
    channel: Channel,
    scheme: String,
    data: Map<String, String>,
    alertId: String,
    instanceId: String?,
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    val baseTag = instanceId?.let(::instanceAlertTag) ?: channel.alertTag
    val threadTagPrefix = instanceId?.let(::instanceAlertThreadTag) ?: channel.alertThreadTag
    val tag = threadGroup?.let { "$threadTagPrefix$it" } ?: baseTag
    val id = if (threadGroup != null) {
      0
    } else if (instanceId != null) {
      "$instanceId:$alertId".hashCode()
    } else {
      alertId.hashCode()
    }
    val group = when {
      instanceId != null && threadGroup != null -> "$baseTag:$threadGroup"
      instanceId != null -> baseTag
      threadGroup != null -> threadGroup
      else -> channel.alertTag
    }
    val requestCode = if (instanceId != null) {
      "$instanceId:${threadGroup ?: alertId}".hashCode()
    } else {
      (threadGroup ?: alertId).hashCode()
    }
    val notification = base(context, ALERT_CHANNEL)
      .setContentTitle(title).setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setGroup(group)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], requestCode))
      .build()
    manager(context).notify(tag, id, notification)
    postGroupSummary(context, channel, scheme, group, data, instanceId)
  }

  private fun advanceThreadAlert(
    prefs: SharedPreferences,
    data: Map<String, String>,
    instanceId: String?,
  ): Boolean {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val at = data["updated_at"]?.toLongOrNull()
    if (group == null || at == null) return true
    val key = instanceId?.let { instKey(it, "threadAlertTimes") } ?: "threadAlertTimes"
    val times = prefs.getString(key, null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { groupKey -> parts[0].toLongOrNull()?.let { groupKey to it } }
      }
      .toMap()
    val late = at < (times[group] ?: Long.MIN_VALUE)
    if (!late) {
      val kept = (times - group).entries.toList().takeLast(63).map { "${it.value}\t${it.key}" }
      prefs.edit().putString(key, (kept + "$at\t$group").joinToString("\n")).apply()
    }
    return !late
  }

  private fun postGroupSummary(
    context: Context,
    channel: Channel,
    scheme: String,
    group: String,
    data: Map<String, String>,
    instanceId: String?,
  ) {
    val baseTag = instanceId?.let(::instanceAlertTag) ?: channel.alertTag
    val summaryPrefix = instanceId?.let(::instanceAlertSummaryPrefix) ?: channel.alertSummaryPrefix
    val children = manager(context).activeNotifications.filter {
      it.tag == baseTag && it.notification.group == group
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(Notification.EXTRA_TEXT))
    }
    val requestCode = if (instanceId != null) "$instanceId:summary:$group".hashCode() else 0
    val summary = base(context, ALERT_CHANNEL)
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], requestCode))
      .build()
    manager(context).notify("$summaryPrefix$group", 0, summary)
  }

  private fun updateActivity(
    context: Context,
    store: SharedPreferences,
    channel: Channel,
    scheme: String,
    ongoingEnabled: Boolean,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean,
  ) {
    val terminal = singleTerminal(data)
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(store, covered, updatedAt)
    val lastUpdate = store.getLong("lastUpdate", 0)
    if (updatedAt < lastUpdate) {
      if (isCovered(store, store.getString("lastTerminal", null), instanceId = null)) {
        cancelActivity(context, channel)
      }
      return
    }
    store.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(UNIFIED_PUSH_MAX_LIFETIME_MS)
    val wasActive = store.getBoolean("lastActive", false)
    store.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !ongoingEnabled) {
      cancelActivity(context, channel)
      store.edit().putBoolean("dismissed", false).apply()
      return
    }
    if (active && !wasActive) store.edit().putBoolean("dismissed", false).apply()
    if (store.getBoolean("dismissed", false) || isCovered(store, terminal, instanceId = null)) {
      cancelActivity(context, channel)
    } else {
      showFcmActivity(context, channel, scheme, data, active, remainingMs)
    }
  }

  private fun singleTerminal(data: Map<String, String>): String? {
    val phase = data["activity_phase"]
    val finished = phase == "completed" || phase == "failed"
    val single = data.containsKey("activity_line_0") && !data.containsKey("activity_line_1")
    val expiresAt = data["activity_expires_at"]
    return "${data["activity_path"]}\n$phase\n$expiresAt"
      .takeIf { finished && single && expiresAt != null }
  }

  private fun isCovered(prefs: SharedPreferences, terminal: String?, instanceId: String?): Boolean {
    val key = instanceId?.let { instKey(it, "coveredTerminal") } ?: "coveredTerminal"
    return terminal != null && terminal == prefs.getString(key, null)
  }

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showFcmActivity(
    context: Context,
    channel: Channel,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long,
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      channel.activityId,
      Intent(context, T3AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], channel.activityId)
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(remainingMs)
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(channel.activityTag, channel.activityId, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      val expiresAt = System.currentTimeMillis() + remainingMs
      prefs(context, channel).edit().putLong("expiresAt", expiresAt).apply()
      context.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
        AlarmManager.RTC_WAKEUP,
        expiresAt,
        expiryIntent(context, channel),
      )
    }
  }

  private fun showUnifiedPushActivity(
    context: Context,
    scheme: String,
    aggregated: AggregatedLiveUpdate,
  ) {
    val encodedSnapshots = encodeDisplayedSnapshots(aggregated.includedSnapshots).toString()
    val dismissBroadcast = Intent(context, T3UnifiedPushActivityDismissReceiver::class.java)
      .setData(Uri.parse("t3-up-dismiss://card?s=${Uri.encode(encodedSnapshots)}"))
      .putExtra(EXTRA_DISMISSED_SNAPSHOTS, encodedSnapshots)
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      upChannel.activityId,
      dismissBroadcast,
      PendingIntent.FLAG_IMMUTABLE,
    )
    val presentation = ActivityPresentation(
      data = aggregated.data,
      active = aggregated.active,
      serverCount = aggregated.serverCount,
    )
    val openThread = contentIntent(
      context,
      scheme,
      aggregated.data["activity_path"],
      upChannel.activityId,
    )
    val ongoing = aggregated.active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(aggregated.latestRemainingMs)
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(upChannel.activityTag, upChannel.activityId, builder.build())
    // Wake on the earliest server expiry while setTimeoutAfter uses the latest expiry.
    context.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
      AlarmManager.RTC_WAKEUP,
      aggregated.earliestExpiresAtWall,
      expiryIntent(context, upChannel),
    )
  }

  private fun expiryIntent(context: Context, channel: Channel): PendingIntent =
    PendingIntent.getBroadcast(
      context,
      channel.activityId,
      Intent(
        context,
        if (channel.useUpReceivers) T3UnifiedPushActivityExpiryReceiver::class.java
        else T3AgentActivityExpiryReceiver::class.java,
      ),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun cancelActivity(context: Context, channel: Channel) {
    manager(context).cancel(channel.activityTag, channel.activityId)
    if (channel.useUpReceivers) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context, channel))
      prefs(context, channel).edit().remove(UP_ALARM_EXPIRES_AT_WALL).apply()
    } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context, channel))
      prefs(context, channel).edit().remove("expiresAt").apply()
    }
  }

  private fun encodeSnapshot(snapshot: LiveUpdateSnapshot): JSONObject = JSONObject()
    .put("updatedAt", snapshot.updatedAt)
    .put("receivedSeq", snapshot.receivedSeq)
    .put("receivedWallTime", snapshot.receivedWallTime)
    .put("savedAtElapsed", snapshot.savedAtElapsed)
    .put("expiresAtWall", snapshot.expiresAtWall)
    .put("expiresAtElapsed", snapshot.expiresAtElapsed)
    .put("active", snapshot.active)
    .put("phase", snapshot.phase)
    .put("data", JSONObject().apply { snapshot.data.forEach { (k, v) -> put(k, v) } })

  private fun decodeSnapshot(
    raw: String,
    instanceId: String,
    environmentId: String,
    serverLabel: String,
  ): LiveUpdateSnapshot? = try {
    val obj = JSONObject(raw)
    val dataObj = obj.getJSONObject("data")
    val data = mutableMapOf<String, String>()
    for (key in dataObj.keys()) {
      data[key] = dataObj.getString(key)
    }
    LiveUpdateSnapshot(
      instanceId = instanceId,
      environmentId = environmentId,
      serverLabel = serverLabel,
      updatedAt = obj.getLong("updatedAt"),
      receivedSeq = obj.getLong("receivedSeq"),
      receivedWallTime = obj.getLong("receivedWallTime"),
      savedAtElapsed = obj.optLong("savedAtElapsed", 0L),
      expiresAtWall = obj.getLong("expiresAtWall"),
      expiresAtElapsed = obj.optLong("expiresAtElapsed", 0L),
      active = obj.getBoolean("active"),
      phase = obj.optString("phase", ""),
      data = data,
    )
  } catch (_: JSONException) {
    null
  }

  private fun encodeDisplayedSnapshots(entries: List<DisplayedLiveUpdateSnapshot>): JSONArray =
    JSONArray().apply {
      for (entry in entries) {
        put(
          JSONObject()
            .put("instanceId", entry.instanceId)
            .put("receivedSeq", entry.receivedSeq),
        )
      }
    }

  private fun readDisplayedSnapshots(store: SharedPreferences): List<DisplayedLiveUpdateSnapshot> =
    decodeDisplayedSnapshots(store.getString(DISPLAYED_SNAPSHOTS, null))

  private fun decodeDisplayedSnapshots(raw: String?): List<DisplayedLiveUpdateSnapshot> {
    if (raw == null) return emptyList()
    return try {
      val array = JSONArray(raw)
      (0 until array.length()).mapNotNull { index ->
        val item = array.getJSONObject(index)
        val instanceId = item.optString("instanceId")
        if (instanceId.isBlank()) null else DisplayedLiveUpdateSnapshot(instanceId, item.optLong("receivedSeq", 0L))
      }
    } catch (_: JSONException) {
      emptyList()
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannels(
        listOf(
          NotificationChannel(ALERT_CHANNEL, "Agent alerts", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(
            ACTIVITY_CHANNEL,
            "Ongoing agent activity",
            NotificationManager.IMPORTANCE_LOW,
          ),
        ),
      )
    }
  }

  private fun smallIconRes(context: Context): Int {
    val mark = context.resources.getIdentifier("agent_activity_mark", "drawable", context.packageName)
    return if (mark != 0) mark else context.applicationInfo.icon
  }

  private fun base(context: Context, channel: String): NotificationCompat.Builder =
    NotificationCompat.Builder(context, channel)
      .setPriority(if (channel == ALERT_CHANNEL) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
      .setDefaults(if (channel == ALERT_CHANNEL) Notification.DEFAULT_ALL else 0)
      .setSmallIcon(smallIconRes(context))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setShowWhen(false)

  private fun contentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int,
  ): PendingIntent? {
    val threadPath = path?.takeIf { it.startsWith("/threads/") }
    val route = threadPath?.takeUnless { it.contains('?') || it.contains('#') } ?: "/"
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse("$scheme:/$route"))
      .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }
}
