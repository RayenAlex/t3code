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
import android.provider.Settings
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import java.net.URLDecoder
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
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

/** Handles relay `t3_kind=agent_activity` FCM data pushes natively, matching apps/mobile. */
object T3AgentNotifications {
  private const val STORE = "t3-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  private const val ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "t3-agent-activity"
  private const val ALERT_TAG = "t3-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val ACTIVITY_ID = 73001
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L
  private const val MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L
  private const val MAX_UNIFIED_PUSH_BYTES = 4096
  private const val MAX_ALERT_ID_LENGTH = 128
  private const val MAX_ALERT_TITLE_LENGTH = 120
  private const val MAX_ALERT_BODY_LENGTH = 608
  private const val UNIFIED_PUSH_SIGNATURE_LENGTH = 64
  private const val UNIFIED_PUSH_PREFIX = "t3-up-v1."

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean,
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (
      prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit()
      .putString("deviceId", deviceId)
      .putString("userId", userId)
      .putString("scheme", scheme)
      .putBoolean("enabled", true)
      .putBoolean("ongoing", ongoingEnabled)
      .apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context)
    channels(context)
  }

  @Synchronized
  fun clear(context: Context) {
    cancelActivity(context)
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().clear().apply()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == ACTIVITY_TAG || it.tag == ALERT_TAG ||
        it.tag?.startsWith(ALERT_THREAD_TAG) == true ||
        it.tag?.startsWith("$ALERT_TAG-summary:") == true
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
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      .edit().putBoolean("dismissed", true).apply()
    cancelActivity(context)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      .getLong("expiresAt", 0)
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context)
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
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = prefs.getString("deviceId", null)
    val userId = prefs.getString("userId", null)
    val registered = prefs.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = prefs.getString("scheme", "t3nitro") ?: "t3nitro"
      val alerted = showAlert(context, prefs, scheme, data)
      updateActivity(context, prefs, data, updatedAt, alerted)
    }
  }

  /**
   * A UnifiedPush message, verified against this device's secret before anything is read from it. The
   * connector can call this in a process it just created, so it never waits for JS or the network.
   */
  @Synchronized
  fun receiveUnifiedPush(context: Context, raw: ByteArray) {
    if (raw.isEmpty() || raw.size > MAX_UNIFIED_PUSH_BYTES) return
    val identity = T3UnifiedPush.identity(context) ?: return
    val now = System.currentTimeMillis()
    val data = try {
      val outer = JSONObject(String(raw, Charsets.UTF_8))
      if (outer.optString("up") != "1") return
      val payload = outer.optString("payload")
      val signature = outer.optString("signature")
      if (payload.isEmpty() || !isLowerHex(signature, UNIFIED_PUSH_SIGNATURE_LENGTH)) return
      if (!verifyUnifiedPushSignature(payload, signature, identity.secret)) return
      val decoded = decodeUnifiedPushPayload(payload) ?: return
      if (!isAcceptableUnifiedPushAlert(decoded, identity, now)) return
      decoded
    } catch (_: Throwable) {
      return
    }
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
    channels(context)
    showAlert(context, context.getSharedPreferences(STORE, Context.MODE_PRIVATE), identity.scheme, data)
    T3UnifiedPush.markReceived(context, now)
  }

  fun verifyUnifiedPushSignature(payload: String, signature: String, secretHex: String): Boolean {
    val expected = runCatching { hmacSha256Hex(UNIFIED_PUSH_PREFIX + payload, secretHex) }
      .getOrNull() ?: return false
    return MessageDigest.isEqual(
      expected.toByteArray(Charsets.US_ASCII),
      signature.toByteArray(Charsets.US_ASCII),
    )
  }

  private fun hmacSha256Hex(text: String, secretHex: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(hexToBytes(secretHex), "HmacSHA256"))
    return mac.doFinal(text.toByteArray(Charsets.US_ASCII)).joinToString("") { "%02x".format(it) }
  }

  private fun hexToBytes(hex: String): ByteArray = ByteArray(hex.length / 2) { index ->
    (Character.digit(hex[index * 2], 16) shl 4 or Character.digit(hex[index * 2 + 1], 16)).toByte()
  }

  private fun isLowerHex(value: String, length: Int): Boolean =
    value.length == length && value.all { it in '0'..'9' || it in 'a'..'f' }

  private fun decodeUnifiedPushPayload(payload: String): Map<String, String>? {
    return try {
      val json = JSONObject(
        String(Base64.decode(payload, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8),
      )
      val data = HashMap<String, String>()
      for (key in json.keys()) {
        data[key] = json.get(key) as? String ?: return null
      }
      data
    } catch (_: Throwable) {
      null
    }
  }

  private fun isAcceptableUnifiedPushAlert(
    data: Map<String, String>,
    identity: T3UnifiedPush.Identity,
    now: Long,
  ): Boolean {
    if (data["t3_kind"] != "agent_activity") return false
    if (data["device_id"] != identity.deviceId) return false
    if (data["environment_id"] != identity.environmentId) return false
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return false
    if (kotlin.math.abs(now - updatedAt) > MAX_MESSAGE_AGE_MS) return false
    if (!isPlainAlertText(data["alert_id"], MAX_ALERT_ID_LENGTH)) return false
    if (!isPlainAlertText(data["alert_title"], MAX_ALERT_TITLE_LENGTH)) return false
    if (!isPlainAlertText(data["alert_body"], MAX_ALERT_BODY_LENGTH)) return false
    if (data.containsKey("alert_group") && !isPlainAlertText(data["alert_group"], MAX_ALERT_ID_LENGTH)) {
      return false
    }
    return isAcceptableUnifiedPushPath(data["alert_path"], identity.environmentId, data["test"] == "1")
  }

  private fun isPlainAlertText(value: String?, maxLength: Int): Boolean =
    value !== null && value.isNotEmpty() && value.codePointCount(0, value.length) <= maxLength &&
      value.none { it == '\n' || it == '\r' || it.code < 0x20 || it.code == 0x7f }

  private fun isAcceptableUnifiedPushPath(path: String?, environmentId: String, test: Boolean): Boolean {
    if (path.isNullOrEmpty()) return false
    if (path.any { it == '?' || it == '#' || it.code < 0x20 || it.code == 0x7f }) return false
    if (test) return path == "/"
    val segments = path.split('/')
    if (segments.size != 4 || segments[0].isNotEmpty() || segments[1] != "threads") return false
    if (segments[2].isEmpty() || segments[3].isEmpty()) return false
    return runCatching { URLDecoder.decode(segments[2], "UTF-8") == environmentId }.getOrDefault(false)
  }

  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>,
  ): Boolean {
    val alertId = data["alert_id"]
    val seen = prefs.getString("seenAlertsOrdered", null)?.split('\n')
      ?: prefs.getStringSet("seenAlerts", emptySet()).orEmpty().toList()
    if (alertId != null && alertId !in seen) {
      val resumed = runCatching {
        ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
      }.getOrDefault(false)
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val current = advanceThreadAlert(prefs, data)
      if (!onScreen && current) {
        postAlert(context, scheme, data, alertId)
      }
      prefs.edit().remove("seenAlerts").putString(
        "seenAlertsOrdered",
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
    scheme: String,
    data: Map<String, String>,
    alertId: String,
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    val tag = threadGroup?.let { "$ALERT_THREAD_TAG$it" } ?: ALERT_TAG
    val id = if (threadGroup != null) 0 else alertId.hashCode()
    val group = threadGroup ?: ALERT_TAG
    val notification = base(context, ALERT_CHANNEL)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setGroup(group)
      .setContentIntent(
        contentIntent(context, scheme, data["alert_path"], (threadGroup ?: alertId).hashCode()),
      )
      .build()
    manager(context).notify(tag, id, notification)
    postGroupSummary(context, scheme, group, data)
  }

  private fun advanceThreadAlert(prefs: SharedPreferences, data: Map<String, String>): Boolean {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val at = data["updated_at"]?.toLongOrNull()
    if (group == null || at == null) return true
    val times = prefs.getString("threadAlertTimes", null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
      }
      .toMap()
    val late = at < (times[group] ?: Long.MIN_VALUE)
    if (!late) {
      val kept = (times - group).entries.toList().takeLast(63).map { "${it.value}\t${it.key}" }
      prefs.edit().putString("threadAlertTimes", (kept + "$at\t$group").joinToString("\n")).apply()
    }
    return !late
  }

  private fun postGroupSummary(
    context: Context,
    scheme: String,
    group: String,
    data: Map<String, String>,
  ) {
    val children = manager(context).activeNotifications.filter {
      it.tag == ALERT_TAG && it.notification.group == group
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(Notification.EXTRA_TEXT))
    }
    val summary = base(context, ALERT_CHANNEL)
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], 0))
      .build()
    manager(context).notify("$ALERT_TAG-summary:$group", 0, summary)
  }

  private fun updateActivity(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean,
  ) {
    val terminal = singleTerminal(data)
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(prefs, covered, updatedAt)
    if (updatedAt < prefs.getLong("lastUpdate", 0)) {
      if (isCovered(prefs, prefs.getString("lastTerminal", null))) cancelActivity(context)
      return
    }
    prefs.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(MAX_LIFETIME_MS)
    val wasActive = prefs.getBoolean("lastActive", false)
    prefs.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !prefs.getBoolean("ongoing", false)) {
      cancelActivity(context)
      prefs.edit().putBoolean("dismissed", false).apply()
      return
    }
    if (active && !wasActive) prefs.edit().putBoolean("dismissed", false).apply()
    if (prefs.getBoolean("dismissed", false) || isCovered(prefs, terminal)) {
      cancelActivity(context)
    } else {
      val scheme = prefs.getString("scheme", "t3nitro") ?: "t3nitro"
      showActivity(context, scheme, data, active, remainingMs)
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

  private fun isCovered(prefs: SharedPreferences, terminal: String?) =
    terminal != null && terminal == prefs.getString("coveredTerminal", null)

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (
      updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showActivity(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long,
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      ACTIVITY_ID,
      Intent(context, T3AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], ACTIVITY_ID)
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing)
      .setOnlyAlertOnce(true)
      .setSilent(true)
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
    manager(context).notify(ACTIVITY_TAG, ACTIVITY_ID, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      val expiresAt = System.currentTimeMillis() + remainingMs
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        .putLong("expiresAt", expiresAt).apply()
      context.getSystemService(AlarmManager::class.java)
        .setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, expiresAt, expiryIntent(context))
    }
  }

  private fun expiryIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context,
    ACTIVITY_ID,
    Intent(context, T3AgentActivityExpiryReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
  )

  private fun cancelActivity(context: Context) {
    manager(context).cancel(ACTIVITY_TAG, ACTIVITY_ID)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context))
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().remove("expiresAt").apply()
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
      .setPriority(
        if (channel == ALERT_CHANNEL) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW,
      )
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
