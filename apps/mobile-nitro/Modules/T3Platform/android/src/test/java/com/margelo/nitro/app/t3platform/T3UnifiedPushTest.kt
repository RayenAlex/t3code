package com.margelo.nitro.app.t3platform

import android.app.Activity
import android.app.AlarmManager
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
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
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
  var failSaveDistributor = false
  var failRegisterFor = mutableSetOf<String>()
  var failUnregisterFor = mutableSetOf<String>()

  override fun distributors(context: Context): List<String> = installed

  override fun saveDistributor(context: Context, distributor: String) {
    if (failSaveDistributor) throw RuntimeException("saveDistributor failed")
    calls.add("save:$distributor")
  }

  override fun register(context: Context, instance: String) {
    if (instance in failRegisterFor) throw RuntimeException("register failed")
    calls.add("register:$instance")
  }

  override fun unregister(context: Context, instance: String) {
    if (instance in failUnregisterFor) throw RuntimeException("unregister failed")
    calls.add("unregister:$instance")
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
    context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE).edit().clear().commit()
    context.getSharedPreferences("t3-agent-notifications", Context.MODE_PRIVATE).edit().clear().commit()
  }

  private fun state(): JSONObject = JSONObject(T3UnifiedPush.snapshot(context))

  private fun regOf(envId: String): JSONObject {
    val arr = state().getJSONArray("registrations")
    for (i in 0 until arr.length()) {
      val item = arr.getJSONObject(i)
      if (item.getString("environmentId") == envId) return item
    }
    throw AssertionError("Missing registration for $envId in ${state()}")
  }

  private fun configure(vararg envIds: String, enabled: Boolean = true, distributor: String = ""): JSONObject {
    return JSONObject(
      T3UnifiedPush.configure(
        context,
        "t3nitro-dev",
        enabled,
        distributor,
        JSONArray(envIds.toList()).toString(),
      ),
    )
  }

  private fun endpoint(url: String, temporary: Boolean = false) = PushEndpoint(url, null, temporary)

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
    return JSONObject()
      .put("up", up)
      .put("payload", payload)
      .put("signature", sign(payload, secretHex))
      .toString()
      .toByteArray(Charsets.UTF_8)
  }

  private fun alert(
    envId: String,
    deviceId: String,
    alertId: String,
    title: String,
    body: String,
    group: String = "shared-thread",
    now: Long = System.currentTimeMillis(),
  ) = JSONObject()
    .put("t3_kind", "agent_activity")
    .put("device_id", deviceId)
    .put("environment_id", envId)
    .put("updated_at", now.toString())
    .put("alert_id", alertId)
    .put("alert_group", group)
    .put("alert_title", title)
    .put("alert_body", body)
    .put("alert_path", "/threads/$envId/thread-1")

  private fun liveCard(
    envId: String,
    deviceId: String,
    subId: String,
    phase: String,
    title: String,
    active: Boolean,
    updatedAt: Long,
    expiresAt: Long,
    activeCount: Int = if (active) 1 else 0,
    attentionCount: Int = if (phase == "waiting_for_approval" || phase == "waiting_for_input") 1 else 0,
  ) = JSONObject()
    .put("t3_kind", "agent_activity")
    .put("device_id", deviceId)
    .put("environment_id", envId)
    .put("updated_at", updatedAt.toString())
    .put("active", active.toString())
    .put("activity_chip", if (active) "Active" else "")
    .put("activity_title", title)
    .put("activity_body", "$title · t3code")
    .put("activity_phase", phase)
    .put("activity_subscription_id", subId)
    .put("activity_active_count", activeCount.toString())
    .put("activity_attention_count", attentionCount.toString())
    .put("activity_path", "/threads/$envId/thread-1")
    .put("activity_expires_at", expiresAt.toString())
    .put("activity_line_0", "${UnifiedPushAggregation.statusForPhase(phase)}\t$title\tt3code")

  @Test
  fun migratesLegacyV1LosslesslyAsDefaultWithoutUnregistering() {
    val prefs = T3UnifiedPush.preferences(context)
    val secret = "a".repeat(64)
    val deviceId = "b".repeat(32)
    val subId = "c".repeat(32)
    prefs.edit()
      .putBoolean("enabled", true)
      .putString("phase", "ready")
      .putString("environmentId", "env-legacy")
      .putString("deviceId", deviceId)
      .putString("endpoint", "https://ntfy.example.test/legacy")
      .putString("secret", secret)
      .putString("distributor", "io.heckel.ntfy")
      .putString("scheme", "t3nitro-dev")
      .putBoolean("liveUpdates", true)
      .putString("activitySubscriptionId", subId)
      .putLong("revision", 5L)
      .putLong("lastReceivedAt", 1_700_000_000_000L)
      .commit()

    context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE).edit()
      .putString("seenAlertsOrdered", "old-alert")
      .putLong("lastUpdate", 1234L)
      .putBoolean("dismissed", true)
      .putString("coveredTerminal", "/threads/env-legacy/t\ncompleted\n999")
      .commit()

    val migrated = state()
    assertEquals(2, migrated.getInt("version"))
    assertTrue(migrated.getBoolean("enabled"))
    assertTrue(migrated.getBoolean("liveUpdates"))
    assertEquals("io.heckel.ntfy", migrated.getString("distributor"))
    assertTrue(connector.calls.isEmpty())

    val reg = regOf("env-legacy")
    assertEquals("default", reg.getString("instanceId"))
    assertEquals(deviceId, reg.getString("deviceId"))
    assertEquals("https://ntfy.example.test/legacy", reg.getString("endpoint"))
    assertEquals(secret, reg.getString("secret"))
    assertEquals(subId, reg.getString("activitySubscriptionId"))
    assertEquals(1_700_000_000_000L, reg.getLong("lastReceivedAt"))
    assertTrue(reg.getBoolean("needsActivityRefresh"))
    assertFalse(prefs.contains("endpoint"))

    val actPrefs = context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE)
    assertEquals("old-alert", actPrefs.getString("inst:default:seenAlertsOrdered", null))
    assertEquals(1234L, actPrefs.getLong("inst:default:lastUpdate", 0L))
    assertTrue(actPrefs.getBoolean("inst:default:dismissed", false))
    assertFalse(actPrefs.contains("seenAlertsOrdered"))

    // First online configure rotates activitySubscriptionId once while preserving credentials and instanceId.
    configure("env-legacy")
    val rotated = regOf("env-legacy")
    assertEquals("default", rotated.getString("instanceId"))
    assertEquals(deviceId, rotated.getString("deviceId"))
    assertEquals(secret, rotated.getString("secret"))
    assertNotEquals(subId, rotated.getString("activitySubscriptionId"))
    assertFalse(rotated.has("needsActivityRefresh"))
  }

  @Test
  fun corruptOrUnknownSnapshotVersionDecodesAsUnsupportedWithoutUnregistering() {
    T3UnifiedPush.preferences(context).edit()
      .putString("stateV2", """{"version":9,"enabled":true,"registrations":[]}""")
      .commit()
    val snap = state()
    assertEquals("unsupported", snap.getString("error"))
    assertFalse(snap.getBoolean("enabled"))
    assertEquals(0, snap.getJSONArray("registrations").length())
    assertTrue(connector.calls.isEmpty())

    configure("env-a", enabled = false)
    assertTrue(connector.calls.isEmpty())
    assertEquals("unsupported", state().getString("error"))
  }

  @Test
  fun multiServerInstancesAreIsolatedAndDistributorSwitchRotatesGeneration() {
    connector.installed = listOf("io.heckel.ntfy", "org.alt.push")
    configure("env-a", "env-b", distributor = "io.heckel.ntfy")
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    assertNotEquals(instA, instB)
    assertTrue(instA.startsWith("t3-"))

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/a"), instA)
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/b"), instB)
    assertEquals("ready", regOf("env-a").getString("phase"))
    assertEquals("ready", regOf("env-b").getString("phase"))

    // Plain refresh reuses existing instanceId without calling saveDistributor.
    connector.calls.clear()
    T3UnifiedPush.refresh(context, "env-a")
    assertEquals(listOf("register:$instA"), connector.calls)

    // Alerts with identical alert_id/alert_group never collide across instances.
    val now = System.currentTimeMillis()
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(alert("env-a", regA.getString("deviceId"), "same-id", "Alpha", "Body A", now = now), regA.getString("secret")),
      instA,
      nowWall = now,
    )
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(alert("env-b", regB.getString("deviceId"), "same-id", "Beta", "Body B", now = now), regB.getString("secret")),
      instB,
      nowWall = now,
    )
    val titles = manager.activeNotifications.mapNotNull {
      it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
    }
    assertTrue(titles.contains("Alpha"))
    assertTrue(titles.contains("Beta"))

    // Dropping env-a removes only env-a notifications and unregisters only instA.
    connector.calls.clear()
    configure("env-b", distributor = "io.heckel.ntfy")
    assertEquals(listOf("unregister:$instA"), connector.calls)
    val remainingTitles = manager.activeNotifications.mapNotNull {
      it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
    }
    assertFalse(remainingTitles.contains("Alpha"))
    assertTrue(remainingTitles.contains("Beta"))

    // Late callback for dropped instA is ignored.
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/stale"), instA)
    assertEquals(1, state().getJSONArray("registrations").length())

    // Switching distributor unregisters old instB and allocates a new generation instanceId while preserving deviceId.
    val devB = regOf("env-b").getString("deviceId")
    connector.calls.clear()
    configure("env-b", distributor = "org.alt.push")
    val newInstB = regOf("env-b").getString("instanceId")
    assertNotEquals(instB, newInstB)
    assertEquals(devB, regOf("env-b").getString("deviceId"))
    assertEquals(listOf("unregister:$instB", "save:org.alt.push", "register:$newInstB"), connector.calls)
  }

  @Test
  fun liveUpdatesAggregateAcrossServersRespectDismissAndScheduleEarliestAlarm() {
    configure("env-a", "env-b")
    T3UnifiedPush.setUnifiedPushLabelsForTest(context, """{"env-a":"Mac Studio","env-b":"NAS"}""")
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/a"), instA)
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/b"), instB)

    val now = System.currentTimeMillis()
    val expA = now + 60_000L
    val expB = now + 300_000L
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Build", true, now, expA),
        regA.getString("secret"),
      ),
      instA,
      nowWall = now,
      nowElapsed = 1_000L,
    )
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        liveCard("env-b", regB.getString("deviceId"), regB.getString("activitySubscriptionId"), "waiting_for_approval", "Deploy", true, now + 1, expB),
        regB.getString("secret"),
      ),
      instB,
      nowWall = now,
      nowElapsed = 1_000L,
    )

    val merged = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(merged)
    assertEquals("Approve", merged!!.notification.actions?.firstOrNull()?.title?.toString())
    val body = merged.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
    assertTrue(body.contains("NAS: Deploy"))
    assertTrue(body.contains("Mac Studio: Build"))
    assertNotNull(shadowOf(context.getSystemService(AlarmManager::class.java)).nextScheduledAlarm)

    // Expiring server A leaves server B visible.
    T3AgentNotifications.expireUnifiedPushCard(context, nowWall = expA + 1_000L, nowElapsed = 62_000L)
    val afterExpire = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(afterExpire)
    assertTrue(afterExpire!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Deploy") == true)

    // Dismissing hides B; clearing B and dismissing doesn't block a future cycle.
    T3AgentNotifications.dismissUnifiedPushCard(context, nowWall = expA + 2_000L, nowElapsed = 63_000L)
    assertNull(manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" })
  }

  private fun alertTitles(): List<String> = manager.activeNotifications.mapNotNull {
    it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
  }

  private fun randomSecret(): ByteArray = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }

  private fun readySingle(envId: String = "env-a"): JSONObject {
    configure(envId)
    val instId = regOf(envId).getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/up/aaa"), instId)
    return regOf(envId)
  }

  private fun deliverSingle(inner: JSONObject, secretHex: String, instanceId: String) {
    T3AgentNotifications.receiveUnifiedPush(context, envelope(inner, secretHex), instanceId)
  }

  @Test
  fun migratesRegisteringLegacyV1WithoutEndpointAndAcceptsLateDefaultEndpoint() {
    val prefs = T3UnifiedPush.preferences(context)
    val secret = "a".repeat(64)
    val deviceId = "b".repeat(32)
    prefs.edit()
      .putBoolean("enabled", true)
      .putString("phase", "registering")
      .putString("environmentId", "env-legacy")
      .putString("deviceId", deviceId)
      .putString("secret", secret)
      .putString("distributor", "io.heckel.ntfy")
      .putString("scheme", "t3nitro-dev")
      .putLong("revision", 2L)
      .commit()

    val migrated = state()
    assertTrue(migrated.getBoolean("enabled"))
    val reg = regOf("env-legacy")
    assertEquals("default", reg.getString("instanceId"))
    assertEquals("registering", reg.getString("phase"))
    assertTrue(reg.isNull("endpoint"))

    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/legacy-ready"), "default")
    val ready = regOf("env-legacy")
    assertEquals("ready", ready.getString("phase"))
    assertEquals("https://ntfy.example.test/legacy-ready", ready.getString("endpoint"))
  }

  @Test
  fun recoversMidDistributorSwitchAfterCrashAndPreservesPendingFlagsOnFailure() {
    connector.installed = listOf("io.heckel.ntfy", "org.alt.push")
    val prefs = T3UnifiedPush.preferences(context)
    val newInst = "t3-0123456789abcdef0123456789abcdef-fedcba9876543210"
    val persisted = JSONObject()
      .put("version", 2)
      .put("enabled", true)
      .put("liveUpdates", false)
      .put("distributor", "org.alt.push")
      .put("scheme", "t3nitro-dev")
      .put("revision", 3)
      .put("error", JSONObject.NULL)
      .put(
        "registrations",
        JSONArray().put(
          JSONObject()
            .put("environmentId", "env-a")
            .put("instanceId", newInst)
            .put("deviceId", "a".repeat(32))
            .put("phase", "registering")
            .put("endpoint", JSONObject.NULL)
            .put("secret", "1".repeat(64))
            .put("activitySubscriptionId", "2".repeat(32))
            .put("revision", 2)
            .put("lastReceivedAt", JSONObject.NULL)
            .put("error", JSONObject.NULL),
        ),
      )
    prefs.edit()
      .putBoolean("v1Migrated", true)
      .putString("stateV2", persisted.toString())
      .putString("pendingUnregistersV2", JSONArray(listOf("old-inst")).toString())
      .putString("pendingDistributorSaveV2", "org.alt.push")
      .putString("pendingRegistersV2", JSONArray(listOf(newInst)).toString())
      .commit()

    connector.failUnregisterFor.add("old-inst")
    connector.failSaveDistributor = true
    val failed = state()
    assertEquals("error", failed.getJSONArray("registrations").getJSONObject(0).getString("phase"))
    assertEquals("org.alt.push", prefs.getString("pendingDistributorSaveV2", null))
    assertEquals(JSONArray(listOf("old-inst")).toString(), prefs.getString("pendingUnregistersV2", null))
    assertEquals(JSONArray(listOf(newInst)).toString(), prefs.getString("pendingRegistersV2", null))

    connector.failUnregisterFor.clear()
    connector.failSaveDistributor = false
    connector.failRegisterFor.add(newInst)
    state()
    assertNull(prefs.getString("pendingDistributorSaveV2", null))
    assertEquals("[]", prefs.getString("pendingUnregistersV2", null))
    assertEquals(JSONArray(listOf(newInst)).toString(), prefs.getString("pendingRegistersV2", null))

    connector.failRegisterFor.clear()
    connector.calls.clear()
    val recovered = state()
    assertEquals("registering", recovered.getJSONArray("registrations").getJSONObject(0).getString("phase"))
    assertEquals("[]", prefs.getString("pendingRegistersV2", null))
    assertEquals(listOf("register:$newInst"), connector.calls)
  }

  @Test
  fun configureRemovesDroppedInstancesBeforePermissionOrDistributorChecks() {
    configure("env-a", "env-b")
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/a"), instA)
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/b"), instB)
    deliverSingle(alert("env-a", regA.getString("deviceId"), "id-a", "Title A", "Body A"), regA.getString("secret"), instA)
    assertTrue(alertTitles().contains("Title A"))

    shadowOf(manager).setNotificationsEnabled(false)
    connector.installed = emptyList()
    connector.calls.clear()
    val result = configure("env-b")
    assertEquals("permission_denied", result.getString("error"))
    assertTrue(connector.calls.contains("unregister:$instA"))
    assertFalse(alertTitles().contains("Title A"))
    assertEquals(1, result.getJSONArray("registrations").length())
    assertEquals("env-b", result.getJSONArray("registrations").getJSONObject(0).getString("environmentId"))
  }

  @Test
  fun snapshotBoundDismissIgnoresDelayedBroadcastAndAllowsNewActiveCycle() {
    configure("env-a", "env-b")
    T3UnifiedPush.setUnifiedPushLabelsForTest(context, """{"env-a":"Mac Studio","env-b":"NAS"}""")
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/a"), instA)
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/b"), instB)

    val now = System.currentTimeMillis()
    val exp = now + 120_000L
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Build 1", true, now, exp), regA.getString("secret")),
      instA,
      nowWall = now,
      nowElapsed = 1_000L,
    )
    // Newer update for env-a (seq 2) and env-b (seq 3).
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Build 2", true, now + 100, exp), regA.getString("secret")),
      instA,
      nowWall = now + 100,
      nowElapsed = 1_100L,
    )
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-b", regB.getString("deviceId"), regB.getString("activitySubscriptionId"), "running", "Deploy", true, now + 200, exp), regB.getString("secret")),
      instB,
      nowWall = now + 200,
      nowElapsed = 1_200L,
    )

    // Delayed dismiss carrying old instA seq=1 must NOT hide instA seq=2 or instB seq=3.
    val delayed = Intent().putExtra(
      T3AgentNotifications.EXTRA_DISMISSED_SNAPSHOTS,
      """[{"instanceId":"$instA","receivedSeq":1}]""",
    )
    T3AgentNotifications.dismissUnifiedPushCard(context, delayed, nowWall = now + 250, nowElapsed = 1_250L)
    val stillShown = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(stillShown)
    val stillText = stillShown!!.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
    assertTrue(stillText.contains("Build 2"))
    assertTrue(stillText.contains("Deploy"))

    // Dismissing current instA seq=2 hides only instA and keeps instB visible.
    val dismissA = Intent().putExtra(
      T3AgentNotifications.EXTRA_DISMISSED_SNAPSHOTS,
      """[{"instanceId":"$instA","receivedSeq":2}]""",
    )
    T3AgentNotifications.dismissUnifiedPushCard(context, dismissA, nowWall = now + 300, nowElapsed = 1_300L)
    val onlyB = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(onlyB)
    assertTrue(onlyB!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Deploy") == true)

    // Clearing and starting a new active cycle on env-a makes env-a visible again.
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        JSONObject()
          .put("t3_kind", "agent_activity")
          .put("device_id", regA.getString("deviceId"))
          .put("environment_id", "env-a")
          .put("updated_at", (now + 400).toString())
          .put("active", "false")
          .put("activity_phase", "")
          .put("activity_title", "Cleared")
          .put("activity_chip", "")
          .put("activity_body", "")
          .put("activity_path", "/")
          .put("activity_expires_at", "0")
          .put("activity_subscription_id", regA.getString("activitySubscriptionId")),
        regA.getString("secret"),
      ),
      instA,
      nowWall = now + 400,
      nowElapsed = 1_400L,
    )
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Build 3", true, now + 500, exp), regA.getString("secret")),
      instA,
      nowWall = now + 500,
      nowElapsed = 1_500L,
    )
    val reappeared = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(reappeared)
    assertTrue(reappeared!!.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty().contains("Build 3"))
  }

  @Test
  fun failedOldUnregisterBlocksSaveDistributorAndNewRegisterUntilRetry() {
    connector.installed = listOf("io.heckel.ntfy", "org.alt.push")
    configure("env-a", distributor = "io.heckel.ntfy")
    val oldInst = regOf("env-a").getString("instanceId")
    connector.calls.clear()
    connector.failUnregisterFor.add(oldInst)

    configure("env-a", distributor = "org.alt.push")
    val newInst = regOf("env-a").getString("instanceId")
    assertNotEquals(oldInst, newInst)
    assertFalse(connector.calls.any { it.startsWith("save:") })
    assertFalse(connector.calls.any { it.startsWith("register:") })

    connector.failUnregisterFor.clear()
    connector.calls.clear()
    state()
    assertEquals(listOf("unregister:$oldInst", "save:org.alt.push", "register:$newInst"), connector.calls)
  }

  @Test
  fun persistsPerItemConnectorProgressAndRefreshRegistersOnce() {
    val prefs = T3UnifiedPush.preferences(context)
    val instA = "t3-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111"
    val instB = "t3-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222"
    val persisted = JSONObject()
      .put("version", 2)
      .put("enabled", true)
      .put("liveUpdates", false)
      .put("distributor", "io.heckel.ntfy")
      .put("scheme", "t3nitro-dev")
      .put("revision", 2)
      .put("error", JSONObject.NULL)
      .put(
        "registrations",
        JSONArray()
          .put(
            JSONObject()
              .put("environmentId", "env-a")
              .put("instanceId", instA)
              .put("deviceId", "a".repeat(32))
              .put("phase", "registering")
              .put("endpoint", JSONObject.NULL)
              .put("secret", "1".repeat(64))
              .put("activitySubscriptionId", "3".repeat(32))
              .put("revision", 1)
              .put("lastReceivedAt", JSONObject.NULL)
              .put("error", JSONObject.NULL),
          )
          .put(
            JSONObject()
              .put("environmentId", "env-b")
              .put("instanceId", instB)
              .put("deviceId", "b".repeat(32))
              .put("phase", "registering")
              .put("endpoint", JSONObject.NULL)
              .put("secret", "2".repeat(64))
              .put("activitySubscriptionId", "4".repeat(32))
              .put("revision", 1)
              .put("lastReceivedAt", JSONObject.NULL)
              .put("error", JSONObject.NULL),
          ),
      )
    prefs.edit()
      .putBoolean("v1Migrated", true)
      .putString("stateV2", persisted.toString())
      .putString("pendingUnregistersV2", JSONArray(listOf("old-1", "old-2")).toString())
      .putString("pendingRegistersV2", JSONArray(listOf(instA, instB)).toString())
      .commit()

    connector.failUnregisterFor.add("old-2")
    connector.failRegisterFor.add(instB)
    state()
    assertEquals(JSONArray(listOf("old-2")).toString(), prefs.getString("pendingUnregistersV2", null))
    assertEquals(JSONArray(listOf(instB)).toString(), prefs.getString("pendingRegistersV2", null))

    connector.failUnregisterFor.clear()
    connector.failRegisterFor.clear()
    connector.calls.clear()
    state()
    assertEquals(listOf("unregister:old-2", "register:$instB"), connector.calls)

    prefs.edit().putString("pendingRegistersV2", JSONArray(listOf(instA)).toString()).commit()
    connector.calls.clear()
    T3UnifiedPush.refresh(context, "env-a")
    assertEquals(listOf("register:$instA"), connector.calls)
  }

  @Test
  fun deletePendingIntentIsImmutableAndDistinctPerSnapshotCard() {
    configure("env-a")
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val instA = regA.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint("https://ntfy.example.test/a"), instA)

    val now = System.currentTimeMillis()
    val exp = now + 120_000L
    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Card 1", true, now, exp), regA.getString("secret")),
      instA,
      nowWall = now,
      nowElapsed = 1_000L,
    )
    val notif1 = manager.activeNotifications.first { it.tag == "t3-up-agent-activity" }.notification
    val oldDeleteIntent = notif1.deleteIntent
    assertNotNull(oldDeleteIntent)

    T3AgentNotifications.receiveUnifiedPush(
      context,
      envelope(liveCard("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "running", "Card 2", true, now + 100, exp), regA.getString("secret")),
      instA,
      nowWall = now + 100,
      nowElapsed = 1_100L,
    )
    val notif2 = manager.activeNotifications.first { it.tag == "t3-up-agent-activity" }.notification
    assertNotEquals(oldDeleteIntent, notif2.deleteIntent)

    T3UnifiedPushActivityDismissReceiver().onReceive(context, shadowOf(oldDeleteIntent).savedIntent)
    val stillShown = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(stillShown)
    assertTrue(stillShown!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Card 2") == true)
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
  fun alertTextIsMeasuredInCodePoints() {
    val reg = readySingle()
    val deviceId = reg.getString("deviceId")
    val secret = reg.getString("secret")
    val instId = reg.getString("instanceId")
    val emojiTitle = "🚧".repeat(61)
    val shownTitle = emojiTitle.take(120)
    deliverSingle(alert("env-a", deviceId, "emoji-ok", emojiTitle, "🎉".repeat(400)), secret, instId)
    assertEquals(listOf(shownTitle), alertTitles())
    deliverSingle(alert("env-a", deviceId, "emoji-long", "Title", "🎉".repeat(609)), secret, instId)
    deliverSingle(alert("env-a", deviceId, "emoji-title-long", "🚧".repeat(121), "Body"), secret, instId)
    assertEquals(listOf(shownTitle), alertTitles())
  }

  @Test
  fun aTestAlertMayOnlyOpenTheRoot() {
    val reg = readySingle()
    val deviceId = reg.getString("deviceId")
    val secret = reg.getString("secret")
    val instId = reg.getString("instanceId")
    deliverSingle(alert("env-a", deviceId, "test-1", "Test", "Body").put("test", "1"), secret, instId)
    deliverSingle(
      alert("env-a", deviceId, "test-2", "Test", "Body").put("alert_path", "/threads/env-a/other").put("test", "1"),
      secret,
      instId,
    )
    assertTrue(alertTitles().isEmpty())
    assertTrue(regOf("env-a").isNull("lastReceivedAt"))
  }

  @Test
  fun aSignedTestAlertMayOpenTheRoot() {
    val reg = readySingle()
    val test = alert("env-a", reg.getString("deviceId"), "test-1", "任务已完成", "Project · Thread")
      .put("alert_path", "/")
      .put("test", "1")
    deliverSingle(test, reg.getString("secret"), reg.getString("instanceId"))
    assertEquals(listOf("任务已完成"), alertTitles())
  }

  @Test
  fun untrustedOrMistargetedAlertsAreDropped() {
    val reg = readySingle()
    val deviceId = reg.getString("deviceId")
    val secret = reg.getString("secret")
    val instId = reg.getString("instanceId")
    val now = System.currentTimeMillis()
    val rejected = listOf(
      "bad-signature" to (alert("env-a", deviceId, "bad-signature", "T", "B", now = now) to hex(randomSecret())),
      "other-device" to (alert("env-a", deviceId, "other-device", "T", "B", now = now).put("device_id", "device".padEnd(32, '0')) to secret),
      "other-environment" to (alert("env-a", deviceId, "other-environment", "T", "B", now = now).put("environment_id", "env-b") to secret),
      "stale" to (alert("env-a", deviceId, "stale", "T", "B", now = now - 11 * 60 * 1000) to secret),
      "future" to (alert("env-a", deviceId, "future", "T", "B", now = now + 11 * 60 * 1000) to secret),
      "missing-time" to (alert("env-a", deviceId, "missing-time", "T", "B", now = now).put("updated_at", "soon") to secret),
      "kind" to (alert("env-a", deviceId, "kind", "T", "B", now = now).put("t3_kind", "other") to secret),
      "path" to (alert("env-a", deviceId, "path", "T", "B", now = now).put("alert_path", "/threads/env-b/thread-1") to secret),
      "path-query" to (alert("env-a", deviceId, "path-query", "T", "B", now = now).put("alert_path", "/threads/env-a/thread-1?x=1") to secret),
      "path-hash" to (alert("env-a", deviceId, "path-hash", "T", "B", now = now).put("alert_path", "/threads/env-a/thread#1") to secret),
      "path-short" to (alert("env-a", deviceId, "path-short", "T", "B", now = now).put("alert_path", "/threads/env-a") to secret),
      "path-root" to (alert("env-a", deviceId, "path-root", "T", "B", now = now).put("alert_path", "/") to secret),
      "path-encoded" to (alert("env-a", deviceId, "path-encoded", "T", "B", now = now).put("alert_path", "/threads/%env-a/thread-1") to secret),
      "title" to (alert("env-a", deviceId, "title", "Line\nbreak", "B", now = now) to secret),
      "body" to (alert("env-a", deviceId, "body", "T", "", now = now) to secret),
      "id" to (alert("env-a", deviceId, "x".repeat(129), "T", "B", now = now) to secret),
      "group" to (alert("env-a", deviceId, "group", "T", "B", group = "\u0000", now = now) to secret),
      "field" to (alert("env-a", deviceId, "field", "T", "B", now = now).put("test", 1) to secret),
    )
    for ((name, payload) in rejected) {
      deliverSingle(payload.first, payload.second, instId)
      assertTrue("$name showed ${alertTitles()}", alertTitles().isEmpty())
      assertTrue("$name marked received", regOf("env-a").isNull("lastReceivedAt"))
    }
    val malformed = listOf(
      envelope(alert("env-a", deviceId, "legacy-version", "T", "B", now = now), secret, up = "2"),
      ByteArray(0),
      ByteArray(4097),
      "not json".toByteArray(),
      "{\"up\":\"1\"}".toByteArray(),
      "{\"up\":\"1\",\"payload\":\"!!!!\",\"signature\":\"${"0".repeat(64)}\"}".toByteArray(),
    )
    for (raw in malformed) {
      T3AgentNotifications.receiveUnifiedPush(context, raw, instId)
      assertTrue(alertTitles().isEmpty())
      assertTrue(regOf("env-a").isNull("lastReceivedAt"))
    }
  }

  @Test
  fun alertsStayHiddenWhileNotificationsAreOff() {
    val reg = readySingle()
    shadowOf(manager).setNotificationsEnabled(false)
    deliverSingle(alert("env-a", reg.getString("deviceId"), "alert-off", "Off", "Body"), reg.getString("secret"), reg.getString("instanceId"))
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
    val signed = alert("env-a", "device", "fcm-2", "FCM", "Body")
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
    val reg = readySingle()
    val revision = reg.getInt("revision")
    assertTrue(reg.isNull("error"))

    val alerts = NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_HIGH)
    manager.createNotificationChannel(alerts)
    assertTrue(regOf("env-a").isNull("error"))

    manager.deleteNotificationChannel("agent-alerts")
    manager.createNotificationChannel(
      NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_NONE),
    )
    assertEquals("channel_blocked", regOf("env-a").getString("error"))
    assertEquals("ready", regOf("env-a").getString("phase"))
    assertEquals(revision, regOf("env-a").getInt("revision"))

    configure("env-a", enabled = false)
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

private fun T3UnifiedPush.setUnifiedPushLabelsForTest(context: Context, json: String) {
  setEnvironmentLabels(context, json)
}
