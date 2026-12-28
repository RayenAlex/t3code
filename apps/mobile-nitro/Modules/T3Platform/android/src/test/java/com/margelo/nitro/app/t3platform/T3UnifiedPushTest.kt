package com.margelo.nitro.app.t3platform

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Base64
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import com.margelo.nitro.core.Callback
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.unifiedpush.android.connector.data.PushEndpoint

private class RecordingConnector : T3UnifiedPushConnector {
  val calls = mutableListOf<String>()
  var installed = listOf("io.heckel.ntfy")

  override fun distributors(context: Context): List<String> = installed

  override fun saveDistributor(context: Context, distributor: String) {
    calls.add("save:$distributor")
  }

  override fun register(context: Context) {
    calls.add("register")
  }

  override fun unregister(context: Context) {
    calls.add("unregister")
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class T3UnifiedPushTest {
  private lateinit var context: Context
  private lateinit var manager: NotificationManager
  private val connector = RecordingConnector()
  private var changes = 0

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    (ProcessLifecycleOwner.get().lifecycle as LifecycleRegistry).currentState = Lifecycle.State.CREATED
    val launcher = ComponentName(context, Activity::class.java)
    shadowOf(context.packageManager).addActivityIfNotPresent(launcher)
    shadowOf(context.packageManager).addIntentFilterForActivity(
      launcher,
      IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) },
    )
    T3UnifiedPush.connector = connector
    changes = 0
    T3UnifiedPush.setListener(Callback.Arity0<Unit> { changes++ })
    T3UnifiedPush.preferences(context).edit().clear().commit()
    context.getSharedPreferences("t3-agent-notifications", Context.MODE_PRIVATE).edit().clear().commit()
  }

  private fun state(): JSONObject = JSONObject(T3UnifiedPush.snapshot(context))

  private fun alertTitles(): List<String> = manager.activeNotifications.mapNotNull {
    it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
  }

  private fun enable(environmentId: String = "env-a"): JSONObject {
    T3UnifiedPush.enable(context, "t3nitro-dev", environmentId, "")
    return state()
  }

  private fun ready(): JSONObject {
    enable()
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    return state()
  }

  private fun endpoint(url: String, temporary: Boolean = false) = PushEndpoint(url, null, temporary)

  private fun randomSecret(): ByteArray = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }

  private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

  private fun unhex(hex: String): ByteArray = ByteArray(hex.length / 2) { index ->
    hex.substring(index * 2, index * 2 + 2).toInt(16).toByte()
  }

  private fun sign(payload: String, secretHex: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(unhex(secretHex), "HmacSHA256"))
    return hex(mac.doFinal("t3-up-v1.$payload".toByteArray(Charsets.US_ASCII)))
  }

  private fun envelope(inner: JSONObject, secretHex: String, up: String = "1"): ByteArray {
    val payload = Base64.encodeToString(
      inner.toString().toByteArray(Charsets.UTF_8),
      Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
    )
    return JSONObject().put("up", up).put("payload", payload).put("signature", sign(payload, secretHex))
      .toString().toByteArray(Charsets.UTF_8)
  }

  private fun alert(
    deviceId: String,
    environmentId: String,
    alertId: String,
    updatedAt: Long = System.currentTimeMillis(),
  ) = JSONObject()
    .put("t3_kind", "agent_activity")
    .put("device_id", deviceId)
    .put("environment_id", environmentId)
    .put("alert_id", alertId)
    .put("alert_group", "group-$alertId")
    .put("alert_title", "任务已完成")
    .put("alert_body", "Project · Thread")
    .put("alert_path", "/threads/$environmentId/thread-1")
    .put("updated_at", updatedAt.toString())

  private fun deliver(inner: JSONObject, secretHex: String) {
    T3AgentNotifications.receiveUnifiedPush(context, envelope(inner, secretHex))
  }

  @Test
  fun fixedServerVectorsVerifyWithTheSharedKey() {
    val secretHex = hex(ByteArray(32) { it.toByte() })
    assertTrue(T3AgentNotifications.verifyUnifiedPushSignature(alertPayload, alertSignature, secretHex))
    assertTrue(T3AgentNotifications.verifyUnifiedPushSignature(testPayload, testSignature, secretHex))
    assertFalse(
      T3AgentNotifications.verifyUnifiedPushSignature(
        alertPayload.dropLast(1) + if (alertPayload.endsWith("A")) "B" else "A",
        alertSignature,
        secretHex,
      ),
    )
    assertFalse(
      T3AgentNotifications.verifyUnifiedPushSignature(
        alertPayload,
        alertSignature.dropLast(1) + if (alertSignature.endsWith("a")) "b" else "a",
        secretHex,
      ),
    )
    assertFalse(T3AgentNotifications.verifyUnifiedPushSignature(alertPayload, alertSignature, hex(randomSecret())))
    assertFalse(T3AgentNotifications.verifyUnifiedPushSignature(alertPayload, alertSignature, "not-hex"))
    assertFalse(T3AgentNotifications.verifyUnifiedPushSignature(alertPayload, alertSignature, ""))
  }

  @Test
  fun enableStoresARegisteringStateAndAsksTheDistributor() {
    val state = enable()
    assertTrue(state.getBoolean("enabled"))
    assertEquals("registering", state.getString("phase"))
    assertTrue(state.isNull("error"))
    assertTrue(state.isNull("endpoint"))
    assertTrue(state.isNull("lastReceivedAt"))
    assertFalse(state.getBoolean("liveUpdates"))
    assertEquals("io.heckel.ntfy", state.getString("distributor"))
    assertTrue(Regex("^[a-f0-9]{32}$").matches(state.getString("deviceId")))
    assertTrue(Regex("^[a-f0-9]{64}$").matches(state.getString("secret")))
    assertEquals(1, state.getInt("revision"))
    assertEquals("env-a", state.getString("environmentId"))
    assertEquals(listOf("save:io.heckel.ntfy", "register"), connector.calls)
    assertEquals(1, changes)
    assertEquals(
      setOf(
        "enabled",
        "phase",
        "environmentId",
        "deviceId",
        "endpoint",
        "secret",
        "distributor",
        "error",
        "revision",
        "lastReceivedAt",
        "liveUpdates",
      ),
      state.keys().asSequence().toSet(),
    );
  }

  @Test
  fun theSnapshotNamesTheEnvironmentItWasEnabledFor() {
    assertTrue(state().isNull("environmentId"))
    T3UnifiedPush.enable(context, "t3nitro-dev", "env-b", "")
    assertEquals("env-b", state().getString("environmentId"))
    T3UnifiedPush.disable(context)
    assertTrue(state().isNull("environmentId"))
    T3UnifiedPush.enable(context, "t3nitro-dev", "env-c", "")
    T3UnifiedPush.onUnregistered(context)
    assertEquals("env-c", state().getString("environmentId"))
  }

  @Test
  fun alertTextIsMeasuredInCodePoints() {
    val state = ready()
    val deviceId = state.getString("deviceId")
    val secret = state.getString("secret")
    val emojiTitle = "🚧".repeat(61)
    val shownTitle = emojiTitle.take(120)
    val shown = alert(deviceId, "env-a", "emoji-ok")
      .put("alert_title", emojiTitle)
      .put("alert_body", "🎉".repeat(400))
    deliver(shown, secret)
    assertEquals(listOf(shownTitle), alertTitles())
    deliver(alert(deviceId, "env-a", "emoji-long").put("alert_body", "🎉".repeat(609)), secret)
    deliver(alert(deviceId, "env-a", "emoji-title-long").put("alert_title", "🚧".repeat(121)), secret)
    assertEquals(listOf(shownTitle), alertTitles())
  }

  @Test
  fun aTestAlertMayOnlyOpenTheRoot() {
    val state = ready()
    val deviceId = state.getString("deviceId")
    val secret = state.getString("secret")
    deliver(alert(deviceId, "env-a", "test-1").put("test", "1"), secret)
    deliver(alert(deviceId, "env-a", "test-2").put("alert_path", "/threads/env-a/other").put("test", "1"), secret)
    assertTrue(alertTitles().isEmpty())
    assertTrue(state().isNull("lastReceivedAt"))
  }

  @Test
  fun enableWithoutNotificationPermissionOrDistributorFailsClosed() {
    shadowOf(manager).setNotificationsEnabled(false)
    val denied = enable()
    assertFalse(denied.getBoolean("enabled"))
    assertEquals("error", denied.getString("phase"))
    assertEquals("permission_denied", denied.getString("error"))
    assertTrue(denied.isNull("secret"))
    assertTrue(connector.calls.isEmpty())

    shadowOf(manager).setNotificationsEnabled(true)
    connector.installed = emptyList()
    val missing = enable()
    assertFalse(missing.getBoolean("enabled"))
    assertEquals("error", missing.getString("phase"))
    assertEquals("no_distributor", missing.getString("error"))
    assertTrue(connector.calls.isEmpty())
  }

  @Test
  fun distributorChoicePrefersTheRequestThenNtfy() {
    connector.installed = listOf("com.other", "io.heckel.ntfy")
    T3UnifiedPush.enable(context, "t3nitro", "env-a", "com.other")
    assertEquals("com.other", state().getString("distributor"))
    T3UnifiedPush.enable(context, "t3nitro", "env-a", "")
    assertEquals("io.heckel.ntfy", state().getString("distributor"))
    connector.installed = listOf("com.other")
    T3UnifiedPush.enable(context, "t3nitro", "env-a", "io.heckel.ntfy")
    assertEquals("com.other", state().getString("distributor"))
  }

  @Test
  fun reEnablingRotatesTheSecretAndKeepsTheDeviceId() {
    val first = enable()
    T3UnifiedPush.disable(context)
    val second = enable()
    assertEquals(first.getString("deviceId"), second.getString("deviceId"))
    assertNotEquals(first.getString("secret"), second.getString("secret"))
    assertEquals(3, second.getInt("revision"))
  }

  @Test
  fun aPermanentEndpointBecomesReadyAndBumpsTheRevisionOncePerChange() {
    enable()
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    assertEquals("ready", state().getString("phase"))
    assertEquals("https://ntfy.example.test/up/aaa", state().getString("endpoint"))
    assertEquals(2, state().getInt("revision"))
    assertEquals(2, changes)

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    assertEquals(2, state().getInt("revision"))
    assertEquals(3, changes)

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/bbb"))
    assertEquals("https://ntfy.example.test/up/bbb", state().getString("endpoint"))
    assertEquals(3, state().getInt("revision"))
  }

  @Test
  fun aTemporaryEndpointNeverReplacesTheChosenOne() {
    enable()
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/temp", temporary = true))
    assertEquals("temporarily_unavailable", state().getString("phase"))
    assertTrue(state().isNull("endpoint"))
    assertEquals(1, state().getInt("revision"))

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/temp", temporary = true))
    assertEquals("temporarily_unavailable", state().getString("phase"))
    assertEquals("https://ntfy.example.test/up/aaa", state().getString("endpoint"))
    assertEquals(2, state().getInt("revision"))
  }

  @Test
  fun distributorFailuresChangeThePhaseWithoutABump() {
    enable()
    T3UnifiedPush.onRegistrationFailed(context)
    assertEquals("error", state().getString("phase"))
    assertEquals("registration_failed", state().getString("error"))
    assertTrue(state().getBoolean("enabled"))
    assertEquals(1, state().getInt("revision"))

    T3UnifiedPush.onTempUnavailable(context)
    assertEquals("temporarily_unavailable", state().getString("phase"))
    assertTrue(state().isNull("error"))
    assertEquals(1, state().getInt("revision"))

    T3UnifiedPush.onUnregistered(context)
    assertFalse(state().getBoolean("enabled"))
    assertEquals("unregistered", state().getString("phase"))
    assertTrue(state().isNull("secret"))
    assertTrue(state().isNull("endpoint"))
    assertEquals(2, state().getInt("revision"))
    assertEquals(4, changes)
  }

  @Test
  fun disableStopsReceivingAtOnceAndIgnoresLateCallbacks() {
    val enabled = enable()
    val late = enabled.getString("secret")
    T3UnifiedPush.disable(context)
    val disabled = state()
    assertFalse(disabled.getBoolean("enabled"))
    assertEquals("disabled", disabled.getString("phase"))
    assertTrue(disabled.isNull("secret"))
    assertTrue(disabled.isNull("endpoint"))
    assertTrue(disabled.isNull("environmentId"))
    assertEquals(2, disabled.getInt("revision"))
    assertEquals(listOf("save:io.heckel.ntfy", "register", "unregister"), connector.calls)

    val before = changes
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/late"))
    T3UnifiedPush.onRegistrationFailed(context)
    T3UnifiedPush.onTempUnavailable(context)
    T3UnifiedPush.onUnregistered(context)
    assertEquals(before, changes)
    assertEquals("disabled", state().getString("phase"))
    assertTrue(state().isNull("endpoint"))
    assertEquals(2, state().getInt("revision"))

    val raw = envelope(alert("device", "env-a", "late"), late)
    T3AgentNotifications.receiveUnifiedPush(context, raw)
    assertTrue(alertTitles().isEmpty())
  }

  @Test
  fun refreshOnlyRunsWhileEnabledAndKeepsTheSecret() {
    assertEquals("disabled", T3UnifiedPush.refresh(context).let { JSONObject(it).getString("phase") })
    assertTrue(connector.calls.isEmpty())

    val enabled = enable()
    connector.calls.clear()
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    connector.calls.clear()
    val refreshed = JSONObject(T3UnifiedPush.refresh(context))
    assertEquals("registering", refreshed.getString("phase"))
    assertEquals(enabled.getString("secret"), refreshed.getString("secret"))
    assertEquals(2, refreshed.getInt("revision"))
    assertEquals(listOf("save:io.heckel.ntfy", "register"), connector.calls)

    connector.calls.clear()
    connector.installed = emptyList()
    val missing = JSONObject(T3UnifiedPush.refresh(context))
    assertEquals("error", missing.getString("phase"))
    assertEquals("no_distributor", missing.getString("error"))
    assertTrue(missing.getBoolean("enabled"))
    assertTrue(connector.calls.isEmpty())
  }

  @Test
  fun aSignedAlertForThisDeviceIsShown() {
    val state = ready()
    deliver(alert(state.getString("deviceId"), "env-a", "alert-1"), state.getString("secret"))
    assertEquals(listOf("任务已完成"), alertTitles())
    assertTrue(state().getLong("lastReceivedAt") > 0)
    assertEquals(2, changes)

    deliver(alert(state.getString("deviceId"), "env-a", "alert-1"), state.getString("secret"))
    assertEquals(listOf("任务已完成"), alertTitles())
  }

  @Test
  fun liveUpdatesRejectOtherPathsAndOldEndpointsWithoutChangingFcm() {
    val registration = ready()
    val deviceId = registration.getString("deviceId")
    val secret = registration.getString("secret")
    val now = System.currentTimeMillis()
    val hash = hex(MessageDigest.getInstance("SHA-256").digest("user:fcm".toByteArray()))
    val fcm = mapOf(
      "device_id" to "fcm", "user_hash" to hash, "updated_at" to now.toString(),
      "active" to "true", "activity_path" to "/threads/env-a/thread-1",
    )
    T3AgentNotifications.configure(context, "fcm", "user", "t3nitro-dev", true)
    T3AgentNotifications.receive(context, fcm)
    fun hasCard(tag: String) = manager.activeNotifications.any { it.tag == tag }
    val upTag = "t3-up-agent-activity"
    val fcmTag = "t3-agent-activity"
    assertTrue(hasCard(fcmTag))

    val update = JSONObject()
      .put("t3_kind", "agent_activity")
      .put("device_id", deviceId)
      .put("environment_id", "env-a")
      .put("updated_at", now.toString())
      .put("active", "true")
      .put("activity_phase", "running")
      .put("activity_chip", "Active")
      .put("activity_title", "1 active agent")
      .put("activity_body", "Working")
      .put("activity_expires_at", (now + 60_000).toString())
      .put("activity_path", "/threads/env-a/thread-1")
    deliver(update, secret)
    assertFalse(hasCard(upTag))

    T3UnifiedPush.setLiveUpdates(context, true)
    val firstSubscription = state().getString("activitySubscriptionId")
    update.put("activity_subscription_id", firstSubscription)
    deliver(update.put("activity_path", "/threads/env-b/thread-1"), secret)
    assertFalse(hasCard(upTag))
    deliver(update.put("activity_path", "/threads/env-a/thread-1"), secret)
    assertTrue(hasCard(upTag))

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/new"))
    assertFalse(hasCard(upTag))
    assertTrue(hasCard(fcmTag))
    deliver(update, secret)
    assertFalse(hasCard(upTag))
    deliver(update, state().getString("secret"))
    assertTrue(hasCard(upTag))

    T3UnifiedPush.setLiveUpdates(context, false)
    assertFalse(hasCard(upTag))
    assertTrue(hasCard(fcmTag))
    deliver(alert(deviceId, "env-a", "alert-after-opt-out"), state().getString("secret"))
    assertTrue(alertTitles().contains("任务已完成"))
  }

  @Test
  fun optOutClearSetsWatermarkAndLatePreviousSubscriptionsNeverRepaint() {
    ready()
    val now = System.currentTimeMillis()
    fun receive(activity: String, timestamp: Long, subscriptionId: String, alertId: String? = null) {
      val running = activity == "running"
      val native = state()
      val data = if (alertId == null) JSONObject() else {
        alert(native.getString("deviceId"), "env-a", alertId, timestamp)
      }
      data.put("t3_kind", "agent_activity")
        .put("device_id", native.getString("deviceId"))
        .put("environment_id", "env-a")
        .put("updated_at", timestamp.toString())
        .put("active", running.toString())
        .put("activity_phase", activity)
        .put("activity_chip", if (running) "Active" else "")
        .put("activity_title", if (running) "1 active agent" else "Agent work completed")
        .put("activity_body", if (running) "Working" else "")
        .put("activity_expires_at", if (running) (now + 60_000).toString() else "0")
        .put("activity_path", if (running) "/threads/env-a/thread-1" else "/")
        .put("activity_subscription_id", subscriptionId)
      deliver(data, native.getString("secret"))
    }
    fun hasCard() = manager.activeNotifications.any { it.tag == "t3-up-agent-activity" }

    T3UnifiedPush.setLiveUpdates(context, true)
    val first = state().getString("activitySubscriptionId")
    receive("running", now, first)
    assertTrue(hasCard())

    T3UnifiedPush.setLiveUpdates(context, false)
    val disabled = state().getString("activitySubscriptionId")
    receive("", now + 20, disabled)
    val store = context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE)
    assertEquals(now + 20, store.getLong("lastUpdate", 0))
    assertFalse(hasCard())

    T3UnifiedPush.setLiveUpdates(context, true)
    val reenabled = state().getString("activitySubscriptionId")
    receive("running", now + 30, first, alertId = "ordinary-alert")
    receive("running", now + 19, reenabled)
    assertFalse(hasCard())
    assertTrue(alertTitles().contains("任务已完成"))

    receive("", now + 40, reenabled)
    receive("running", now + 50, first)
    receive("running", now + 39, reenabled)
    assertFalse(hasCard())

    receive("running", now + 60, reenabled)
    receive("", now + 70, disabled)
    assertTrue(hasCard())
  }

  @Test
  fun aSignedTestAlertMayOpenTheRoot() {
    val state = ready()
    val test = alert(state.getString("deviceId"), "env-a", "test-1").put("alert_path", "/").put("test", "1")
    deliver(test, state.getString("secret"))
    assertEquals(listOf("任务已完成"), alertTitles())
  }

  @Test
  fun untrustedOrMistargetedAlertsAreDropped() {
    val state = ready()
    val deviceId = state.getString("deviceId")
    val secret = state.getString("secret")
    val now = System.currentTimeMillis()
    val rejected = listOf(
      "bad-signature" to (alert(deviceId, "env-a", "bad-signature") to hex(randomSecret())),
      "other-device" to (alert(deviceId, "env-a", "other-device").put("device_id", "device".padEnd(32, '0')) to secret),
      "other-environment" to (alert(deviceId, "env-a", "other-environment").put("environment_id", "env-b") to secret),
      "stale" to (alert(deviceId, "env-a", "stale", now - 11 * 60 * 1000) to secret),
      "future" to (alert(deviceId, "env-a", "future", now + 11 * 60 * 1000) to secret),
      "missing-time" to (alert(deviceId, "env-a", "missing-time").put("updated_at", "soon") to secret),
      "kind" to (alert(deviceId, "env-a", "kind").put("t3_kind", "other") to secret),
      "path" to (alert(deviceId, "env-a", "path").put("alert_path", "/threads/env-b/thread-1") to secret),
      "path-query" to (alert(deviceId, "env-a", "path-query").put("alert_path", "/threads/env-a/thread-1?x=1") to secret),
      "path-hash" to (alert(deviceId, "env-a", "path-hash").put("alert_path", "/threads/env-a/thread#1") to secret),
      "path-short" to (alert(deviceId, "env-a", "path-short").put("alert_path", "/threads/env-a") to secret),
      "path-root" to (alert(deviceId, "env-a", "path-root").put("alert_path", "/") to secret),
      "path-encoded" to (alert(deviceId, "env-a", "path-encoded").put("alert_path", "/threads/%env-a/thread-1") to secret),
      "title" to (alert(deviceId, "env-a", "title").put("alert_title", "Line\nbreak") to secret),
      "body" to (alert(deviceId, "env-a", "body").put("alert_body", "") to secret),
      "id" to (alert(deviceId, "env-a", "id").put("alert_id", "x".repeat(129)) to secret),
      "group" to (alert(deviceId, "env-a", "group").put("alert_group", "\u0000") to secret),
      "field" to (alert(deviceId, "env-a", "field").put("test", 1) to secret),
    )
    for ((name, payload) in rejected) {
      deliver(payload.first, payload.second)
      assertTrue("$name showed ${alertTitles()}", alertTitles().isEmpty())
      assertTrue("$name marked received", state().isNull("lastReceivedAt"))
    }
    val malformed = listOf(
      envelope(alert(deviceId, "env-a", "legacy-version"), secret, up = "2"),
      ByteArray(0),
      ByteArray(4097),
      "not json".toByteArray(),
      "{\"up\":\"1\"}".toByteArray(),
      "{\"up\":\"1\",\"payload\":\"!!!!\",\"signature\":\"${"0".repeat(64)}\"}".toByteArray(),
    )
    for (raw in malformed) {
      T3AgentNotifications.receiveUnifiedPush(context, raw)
      assertTrue(alertTitles().isEmpty())
      assertTrue(state().isNull("lastReceivedAt"))
    }
  }

  @Test
  fun alertsStayHiddenWhileNotificationsAreOff() {
    val state = ready()
    shadowOf(manager).setNotificationsEnabled(false)
    deliver(alert(state.getString("deviceId"), "env-a", "alert-off"), state.getString("secret"))
    assertTrue(alertTitles().isEmpty())
  }

  @Test
  fun theFcmEntranceStillRequiresTheUserHash() {
    T3AgentNotifications.configure(context, "device", "user", "t3nitro-dev", false)
    val now = System.currentTimeMillis().toString()
    val base = mapOf(
      "t3_kind" to "agent_activity",
      "device_id" to "device",
      "updated_at" to now,
      "alert_id" to "fcm-1",
      "alert_title" to "FCM alert",
      "alert_body" to "Body",
      "alert_path" to "/threads/env-a/thread-1",
    )
    T3AgentNotifications.receive(context, base + ("up" to "1"))
    assertTrue(alertTitles().isEmpty())
    T3AgentNotifications.receive(context, base + ("up" to "1") + ("user_hash" to "0".repeat(64)))
    assertTrue(alertTitles().isEmpty())
    val signed = alert("device", "env-a", "fcm-2")
    T3AgentNotifications.receive(
      context,
      base + mapOf("up" to "1", "payload" to signed.toString(), "signature" to "0".repeat(64)),
    )
    assertTrue(alertTitles().isEmpty())

    val hash = hex(MessageDigest.getInstance("SHA-256").digest("user:device".toByteArray()))
    T3AgentNotifications.receive(context, base + ("user_hash" to hash))
    assertEquals(listOf("FCM alert"), alertTitles())
  }

  @Test
  fun aCacheReadTellsAMissingFileFromOneItCannotRead() {
    val directory = File(context.cacheDir, "t3code/cache-read-${System.nanoTime()}").apply { mkdirs() }
    assertNull(existingCacheFile(File(directory, "never-saved.json")))
    assertNull(existingCacheFile(File(directory, "gone/saved.json")))
    assertThrows(IOException::class.java) { existingCacheFile(directory) }
    val saved = File(directory, "saved.json").apply { writeText("{\"theme\":\"dark\"}") }
    assertEquals(saved, existingCacheFile(saved))
    assertEquals("{\"theme\":\"dark\"}", existingCacheFile(saved)?.readText(Charsets.UTF_8))
  }

  @Test
  fun aSilencedAlertChannelIsReportedWithoutLeavingReady() {
    val state = enable()
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"))
    val ready = state()
    val revision = ready.getInt("revision")
    assertTrue(ready.isNull("error"))

    val alerts = NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_HIGH)
    manager.createNotificationChannel(alerts)
    assertTrue(state().isNull("error"))

    manager.deleteNotificationChannel("agent-alerts")
    manager.createNotificationChannel(
      NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_NONE),
    )
    assertEquals("channel_blocked", state().getString("error"))
    assertEquals("ready", state().getString("phase"))
    assertEquals(revision, state().getInt("revision"))

    T3UnifiedPush.disable(context)
    assertTrue(state().isNull("error"))
  }

  companion object {
    private val alertPayload: String =
      listOf(
        "eyJ0M19raW5kIjoiYWdlbnRfYWN0aXZpdHkiLCJkZXZpY2VfaWQiOiIwMTIz",
        "NDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsImVudmlyb25tZW50X2lk",
        "IjoidXAtdGVzdC1lbnZpcm9ubWVudCIsImFsZXJ0X2lkIjoiZDIzZTc3MGM4",
        "ZDlhMzhlMDYxMjU2MDkyOThkNDJiN2MyZTJkZjNkN2MxNjE3YzQzZWRiNzQz",
        "NDkwMjExOTdjMCIsImFsZXJ0X2dyb3VwIjoiNzQ3NzkxYzc0YzcxNTY2MThi",
        "YjM0YTI3ZmVjMmY5Mzg1MWFlMzE4YzYyMDA1NTY1NWZiMmViNzMxMmIwYWM5",
        "NCIsImFsZXJ0X3RpdGxlIjoi5Lu75Yqh5bey5a6M5oiQIiwiYWxlcnRfYm9k",
        "eSI6IlByb2plY3QgwrcgVGhyZWFkIiwiYWxlcnRfcGF0aCI6Ii90aHJlYWRz",
        "L3VwLXRlc3QtZW52aXJvbm1lbnQvdXAtdGhyZWFkIiwidXBkYXRlZF9hdCI6",
        "IjE3NjY5MDQwMDAwMDAifQ",
      ).joinToString("")
    private val alertSignature: String =
      listOf(
        "84141a47",
        "cd992008",
        "dd36def7",
        "8bd5d9a6",
        "738ea4fb",
        "1a761ad1",
        "db1733d1",
        "e1a07c83",
      ).joinToString("")
    private val testPayload: String =
      listOf(
        "eyJ0M19raW5kIjoiYWdlbnRfYWN0aXZpdHkiLCJkZXZpY2VfaWQiOiIwMTIz",
        "NDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsImVudmlyb25tZW50X2lk",
        "IjoidXAtdGVzdC1lbnZpcm9ubWVudCIsImFsZXJ0X2lkIjoiNjBlMDViZDFi",
        "MTk1YWYyZjk0MTEyZmE3MTk3YTVjODgyODkwNTg4NDBjZTdjNmRmOTY5Mzc1",
        "NmJjNjI1MGY1NSIsImFsZXJ0X2dyb3VwIjoiMDA1ZDFkNjFhMjUwN2Y0NmJm",
        "MTM0ZmU2NmM2ZTFlYTZjN2I5MmJhZmVkYjhhZjY0NjRmNmIxNmM1NzE1YjE3",
        "ZiIsImFsZXJ0X3RpdGxlIjoiVDMgQ29kZSDmtYvor5XpgJrnn6UiLCJhbGVy",
        "dF9ib2R5IjoiVW5pZmllZFB1c2gg5bey5oiQ5Yqf6YCB6L6-IiwiYWxlcnRf",
        "cGF0aCI6Ii8iLCJ1cGRhdGVkX2F0IjoiMTc2NjkwNDAwMDAwMCIsInRlc3Qi",
        "OiIxIn0",
      ).joinToString("")
    private val testSignature: String =
      listOf(
        "b137cfb7",
        "a5933da4",
        "54502e59",
        "918244ab",
        "9d477aae",
        "17d57592",
        "76dee56c",
        "21b344bf",
      ).joinToString("")
  }
}
