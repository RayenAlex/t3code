package expo.modules.t3agentnotifications

import android.app.Activity
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Base64
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.unifiedpush.android.connector.data.PushEndpoint

class UnifiedPushAggregationTest {
  private fun snap(
    instanceId: String,
    envId: String,
    label: String,
    phase: String,
    seq: Long,
    expiresAtWall: Long,
    rows: List<Triple<String, String, String>>,
    active: Boolean = true,
    activeCount: Int? = null,
    attentionCount: Int? = null,
  ): LiveUpdateSnapshot {
    val data = mutableMapOf(
      "active" to active.toString(),
      "activity_phase" to phase,
      "activity_path" to "/threads/$envId/t-$seq",
    )
    if (activeCount != null) data["activity_active_count"] = activeCount.toString()
    if (attentionCount != null) data["activity_attention_count"] = attentionCount.toString()
    rows.forEachIndexed { idx, (s, t, p) -> data["activity_line_$idx"] = "$s\t$t\t$p" }
    return LiveUpdateSnapshot(
      instanceId = instanceId,
      environmentId = envId,
      serverLabel = label,
      updatedAt = 1_000L,
      receivedSeq = seq,
      receivedWallTime = 1_000L,
      savedAtElapsed = 100L,
      expiresAtWall = expiresAtWall,
      expiresAtElapsed = 100L + (expiresAtWall - 1_000L),
      active = active,
      phase = phase,
      data = data,
    )
  }

  @Test
  fun conservativeRemainingClampsFastServerClocks() {
    assertEquals(
      50_000L,
      UnifiedPushAggregation.computeConservativeRemainingMs(
        expiresAt = 150_000L,
        updatedAt = 100_000L,
        receivedWallTime = 50_000L,
      ),
    )
    assertEquals(
      UNIFIED_PUSH_MAX_LIFETIME_MS,
      UnifiedPushAggregation.computeConservativeRemainingMs(
        expiresAt = 100_000_000_000L,
        updatedAt = 1_000L,
        receivedWallTime = 1_000L,
      ),
    )
  }

  @Test
  fun singleServerPreservesPresentationWithoutPrefix() {
    val single = snap("inst-a", "env-a", "Mac", "running", 1, 61_000L, listOf(Triple("Working", "Fix bug", "t3")))
    val result = UnifiedPushAggregation.aggregate(listOf(single), 1_000L, 100L)
    assertNotNull(result)
    assertEquals(1, result!!.serverCount)
    assertEquals("Working\tFix bug\tt3", result.data["activity_line_0"])
    assertEquals(60_000L, result.earliestRemainingMs)
    assertEquals(60_000L, result.latestRemainingMs)
  }

  @Test
  fun multiServerPicksWinnerByPriorityDisambiguatesLabelsAndRoundRobinsRows() {
    val s1 = snap(
      "inst-a",
      "env-aaaa",
      "Studio",
      "running",
      seq = 10,
      expiresAtWall = 301_000L,
      rows = listOf(
        Triple("Working", "A1", "p1"),
        Triple("Working", "A2", "p1"),
        Triple("Working", "A3", "p1"),
      ),
      activeCount = 3,
      attentionCount = 0,
    )
    val s2 = snap(
      "inst-b",
      "env-bbbb",
      "Studio",
      "waiting_for_approval",
      seq = 5,
      expiresAtWall = 61_000L,
      rows = listOf(
        Triple("Approval", "B1", "p2"),
        Triple("Working", "B2", "p2"),
      ),
      activeCount = 2,
      attentionCount = 1,
    )
    val s3 = snap(
      "inst-c",
      "env-cccc",
      "NAS",
      "failed",
      seq = 8,
      expiresAtWall = 121_000L,
      rows = listOf(Triple("Failed", "C1", "p3")),
      activeCount = 0,
      attentionCount = 0,
    )
    val result = UnifiedPushAggregation.aggregate(listOf(s1, s2, s3), 1_000L, 100L)
    assertNotNull(result)
    val agg = result!!
    assertEquals(3, agg.serverCount)
    assertEquals("waiting_for_approval", agg.data["activity_phase"])
    assertEquals("/threads/env-bbbb/t-5", agg.data["activity_path"])
    assertEquals("5", agg.data["activity_active_count"])
    assertEquals("1", agg.data["activity_attention_count"])
    assertEquals(60_000L, agg.earliestRemainingMs)
    assertEquals(300_000L, agg.latestRemainingMs)
    val fpA = UnifiedPushAggregation.envFingerprint("env-aaaa").take(4)
    val fpB = UnifiedPushAggregation.envFingerprint("env-bbbb").take(4)
    assertEquals("Approval\tStudio ($fpB): B1\tp2", agg.data["activity_line_0"])
    assertTrue(agg.data["activity_line_1"]!!.contains("NAS: C1"))
    assertTrue(agg.data["activity_line_2"]!!.contains("Studio ($fpA): A1"))
    assertTrue(agg.data["activity_line_3"]!!.contains("Studio ($fpB): B2"))
    assertTrue(agg.data["activity_line_4"]!!.contains("Studio ($fpA): A2"))
  }

  @Test
  fun allExpiredReturnsNull() {
    val expired = snap("inst-a", "env-a", "Mac", "running", 1, 500L, listOf(Triple("Working", "Old", "p")))
    assertNull(UnifiedPushAggregation.aggregate(listOf(expired), 1_000L, 100L))
  }

  @Test
  fun instanceIdFormatUsesStableSha256Prefix() {
    val id = UnifiedPushAggregation.instanceIdForEnvironment("env-a", "0123456789abcdef")
    assertTrue(id.matches(Regex("^t3-[a-f0-9]{32}-0123456789abcdef$")))
  }

  @Test
  fun longDuplicateServerLabelsKeepDistinctSuffixesWithinLimit() {
    val shared = "ProductionBuildServerClusterXX"
    val commonPrefix = "shared-env-prefix-012345"
    val envA = "$commonPrefix-a"
    val envB = "$commonPrefix-b"
    val s1 = snap("inst-a", envA, shared, "running", 1, 61_000L, listOf(Triple("Working", "A", "p1")))
    val s2 = snap("inst-b", envB, shared, "waiting_for_approval", 2, 61_000L, listOf(Triple("Approval", "B", "p2")))
    val agg = UnifiedPushAggregation.aggregate(listOf(s1, s2), 1_000L, 100L)
    assertNotNull(agg)
    val line0 = agg!!.data["activity_line_0"]!!.split('\t')[1]
    val line1 = agg.data["activity_line_1"]!!.split('\t')[1]
    val label0 = line0.substringBefore(": ")
    val label1 = line1.substringBefore(": ")
    val fpA = UnifiedPushAggregation.envFingerprint(envA).take(4)
    val fpB = UnifiedPushAggregation.envFingerprint(envB).take(4)
    assertTrue("Expected distinct labels, got '$label0' and '$label1'", label0 != label1)
    assertTrue(label0.length <= 24)
    assertTrue(label1.length <= 24)
    assertTrue(label0.endsWith("($fpB)"))
    assertTrue(label1.endsWith("($fpA)"))
  }

  @Test
  fun crossGroupLiteralLabelCollisionExpandsFingerprintGlobally() {
    val fp1 = UnifiedPushAggregation.envFingerprint("env-1").take(4)
    val s1 = snap("inst-1", "env-1", "Studio", "running", 1, 61_000L, listOf(Triple("Working", "1", "p")))
    val s2 = snap("inst-2", "env-2", "Studio", "running", 2, 61_000L, listOf(Triple("Working", "2", "p")))
    val s3 = snap("inst-3", "env-3", "Studio ($fp1)", "running", 3, 61_000L, listOf(Triple("Working", "3", "p")))
    val labels = UnifiedPushAggregation.disambiguateServerLabels(listOf(s1, s2, s3))
    assertEquals(3, labels.size)
    assertEquals(3, labels.values.distinct().size)
    assertTrue(labels.values.all { it.length <= 24 })
  }
}

private class MultiInstanceFakeConnector : UnifiedPushConnector {
  val calls = mutableListOf<String>()
  var installed = listOf("io.heckel.ntfy", "org.alt.push")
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
@Config(sdk = [34], manifest = Config.NONE)
class UnifiedPushMultiServerRobolectricTest {
  private lateinit var context: Context
  private lateinit var manager: NotificationManager
  private val connector = MultiInstanceFakeConnector()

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
    throw AssertionError("Missing registration for $envId")
  }

  private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

  private fun unhex(hex: String): ByteArray = ByteArray(hex.length / 2) { index ->
    hex.substring(index * 2, index * 2 + 2).toInt(16).toByte()
  }

  private fun sign(payload: String, secretHex: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(unhex(secretHex), "HmacSHA256"))
    return hex(mac.doFinal("t3-up-v1.$payload".toByteArray(Charsets.US_ASCII)))
  }

  private fun envelope(inner: JSONObject, secretHex: String): ByteArray {
    val payload = Base64.encodeToString(
      inner.toString().toByteArray(Charsets.UTF_8),
      Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
    )
    return JSONObject()
      .put("up", "1")
      .put("payload", payload)
      .put("signature", sign(payload, secretHex))
      .toString()
      .toByteArray(Charsets.UTF_8)
  }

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
      .putString("scheme", "t3code-dev")
      .putBoolean("liveUpdates", true)
      .putString("activitySubscriptionId", subId)
      .putLong("revision", 5L)
      .commit()

    context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE).edit()
      .putString("seenAlertsOrdered", "old-alert")
      .putLong("lastUpdate", 1234L)
      .commit()

    val migrated = state()
    assertEquals(2, migrated.getInt("version"))
    assertTrue(connector.calls.isEmpty())
    val reg = regOf("env-legacy")
    assertEquals("default", reg.getString("instanceId"))
    assertEquals(subId, reg.getString("activitySubscriptionId"))
    assertTrue(reg.getBoolean("needsActivityRefresh"))
    assertEquals(
      "old-alert",
      context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE)
        .getString("inst:default:seenAlertsOrdered", null),
    )

    T3UnifiedPush.configure(context, "t3code-dev", true, "", JSONArray(listOf("env-legacy")).toString())
    val rotated = regOf("env-legacy")
    assertEquals("default", rotated.getString("instanceId"))
    assertNotEquals(subId, rotated.getString("activitySubscriptionId"))
    assertFalse(rotated.has("needsActivityRefresh"))
  }

  @Test
  fun isolatesAlertsAggregatesLiveUpdatesAndSchedulesEarliestAlarm() {
    T3UnifiedPush.configure(context, "t3code-dev", true, "io.heckel.ntfy", JSONArray(listOf("env-a", "env-b")).toString())
    T3UnifiedPush.setEnvironmentLabels(context, """{"env-a":"Mac Studio","env-b":"NAS"}""")
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/a", null, false), instA)
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/b", null, false), instB)

    val now = System.currentTimeMillis()
    val expA = now + 60_000L
    val expB = now + 300_000L
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        JSONObject()
          .put("t3_kind", "agent_activity")
          .put("device_id", regA.getString("deviceId"))
          .put("environment_id", "env-a")
          .put("updated_at", now.toString())
          .put("alert_id", "same-id")
          .put("alert_group", "g")
          .put("alert_title", "Alpha")
          .put("alert_body", "A")
          .put("alert_path", "/threads/env-a/t1")
          .put("active", "true")
          .put("activity_chip", "Active")
          .put("activity_title", "Build")
          .put("activity_body", "Build · t3code")
          .put("activity_phase", "running")
          .put("activity_subscription_id", regA.getString("activitySubscriptionId"))
          .put("activity_active_count", "1")
          .put("activity_attention_count", "0")
          .put("activity_path", "/threads/env-a/t1")
          .put("activity_expires_at", expA.toString())
          .put("activity_line_0", "Working\tBuild\tt3code"),
        regA.getString("secret"),
      ),
      instA,
      nowWall = now,
      nowElapsed = 1_000L,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        JSONObject()
          .put("t3_kind", "agent_activity")
          .put("device_id", regB.getString("deviceId"))
          .put("environment_id", "env-b")
          .put("updated_at", (now + 1).toString())
          .put("alert_id", "same-id")
          .put("alert_group", "g")
          .put("alert_title", "Beta")
          .put("alert_body", "B")
          .put("alert_path", "/threads/env-b/t1")
          .put("active", "true")
          .put("activity_chip", "Review")
          .put("activity_title", "Deploy")
          .put("activity_body", "Deploy · t3code")
          .put("activity_phase", "waiting_for_approval")
          .put("activity_subscription_id", regB.getString("activitySubscriptionId"))
          .put("activity_active_count", "1")
          .put("activity_attention_count", "1")
          .put("activity_path", "/threads/env-b/t1")
          .put("activity_expires_at", expB.toString())
          .put("activity_line_0", "Approval\tDeploy\tt3code"),
        regB.getString("secret"),
      ),
      instB,
      nowWall = now,
      nowElapsed = 1_000L,
    )

    val titles = manager.activeNotifications.mapNotNull {
      it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
    }
    assertTrue(titles.contains("Alpha"))
    assertTrue(titles.contains("Beta"))
    val merged = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(merged)
    assertEquals("Approve", merged!!.notification.actions?.firstOrNull()?.title?.toString())
    val body = merged.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
    assertTrue(body.contains("NAS: Deploy"))
    assertTrue(body.contains("Mac Studio: Build"))
    assertNotNull(shadowOf(context.getSystemService(AlarmManager::class.java)).nextScheduledAlarm)

    AgentNotifications.expireUnifiedPushCard(context, nowWall = expA + 1_000L, nowElapsed = 62_000L)
    val afterExpire = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(afterExpire)
    assertTrue(afterExpire!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Deploy") == true)

    AgentNotifications.dismissUnifiedPushCard(context, nowWall = expA + 2_000L, nowElapsed = 63_000L)
    assertNull(manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" })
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
      .putString("scheme", "t3code-dev")
      .putLong("revision", 2L)
      .commit()

    val migrated = state()
    assertTrue(migrated.getBoolean("enabled"))
    val reg = regOf("env-legacy")
    assertEquals("default", reg.getString("instanceId"))
    assertEquals("registering", reg.getString("phase"))
    assertTrue(reg.isNull("endpoint"))

    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/legacy-ready", null, false), "default")
    val ready = regOf("env-legacy")
    assertEquals("ready", ready.getString("phase"))
    assertEquals("https://ntfy.example.test/legacy-ready", ready.getString("endpoint"))
  }

  @Test
  fun recoversMidDistributorSwitchAfterCrashAndPreservesPendingFlagsOnFailure() {
    val prefs = T3UnifiedPush.preferences(context)
    val newInst = "t3-0123456789abcdef0123456789abcdef-fedcba9876543210"
    val persisted = JSONObject()
      .put("version", 2)
      .put("enabled", true)
      .put("liveUpdates", false)
      .put("distributor", "org.alt.push")
      .put("scheme", "t3code-dev")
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
    T3UnifiedPush.configure(context, "t3code-dev", true, "io.heckel.ntfy", JSONArray(listOf("env-a", "env-b")).toString())
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/a", null, false), instA)
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/b", null, false), instB)
    val now = System.currentTimeMillis()
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(
        JSONObject()
          .put("t3_kind", "agent_activity")
          .put("device_id", regA.getString("deviceId"))
          .put("environment_id", "env-a")
          .put("updated_at", now.toString())
          .put("alert_id", "id-a")
          .put("alert_group", "g")
          .put("alert_title", "Title A")
          .put("alert_body", "Body A")
          .put("alert_path", "/threads/env-a/t1"),
        regA.getString("secret"),
      ),
      instA,
      nowWall = now,
    )
    assertTrue(
      manager.activeNotifications.any {
        it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == "Title A"
      },
    )

    shadowOf(manager).setNotificationsEnabled(false)
    connector.installed = emptyList()
    connector.calls.clear()
    val result = JSONObject(
      T3UnifiedPush.configure(context, "t3code-dev", true, "", JSONArray(listOf("env-b")).toString()),
    )
    assertEquals("permission_denied", result.getString("error"))
    assertTrue(connector.calls.contains("unregister:$instA"))
    assertFalse(
      manager.activeNotifications.any {
        it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == "Title A"
      },
    )
    assertEquals(1, result.getJSONArray("registrations").length())
    assertEquals("env-b", result.getJSONArray("registrations").getJSONObject(0).getString("environmentId"))
  }

  @Test
  fun snapshotBoundDismissIgnoresDelayedBroadcastAndAllowsNewActiveCycle() {
    T3UnifiedPush.configure(context, "t3code-dev", true, "io.heckel.ntfy", JSONArray(listOf("env-a", "env-b")).toString())
    T3UnifiedPush.setEnvironmentLabels(context, """{"env-a":"Mac Studio","env-b":"NAS"}""")
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val regB = regOf("env-b")
    val instA = regA.getString("instanceId")
    val instB = regB.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/a", null, false), instA)
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/b", null, false), instB)

    val now = System.currentTimeMillis()
    val exp = now + 120_000L
    fun livePayload(envId: String, deviceId: String, subId: String, title: String, updatedAt: Long) = JSONObject()
      .put("t3_kind", "agent_activity")
      .put("device_id", deviceId)
      .put("environment_id", envId)
      .put("updated_at", updatedAt.toString())
      .put("active", "true")
      .put("activity_chip", "Active")
      .put("activity_title", title)
      .put("activity_body", "$title · t3code")
      .put("activity_phase", "running")
      .put("activity_subscription_id", subId)
      .put("activity_active_count", "1")
      .put("activity_attention_count", "0")
      .put("activity_path", "/threads/$envId/t1")
      .put("activity_expires_at", exp.toString())
      .put("activity_line_0", "Working\t$title\tt3code")

    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(livePayload("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "Build 1", now), regA.getString("secret")),
      instA,
      nowWall = now,
      nowElapsed = 1_000L,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(livePayload("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "Build 2", now + 100), regA.getString("secret")),
      instA,
      nowWall = now + 100,
      nowElapsed = 1_100L,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(livePayload("env-b", regB.getString("deviceId"), regB.getString("activitySubscriptionId"), "Deploy", now + 200), regB.getString("secret")),
      instB,
      nowWall = now + 200,
      nowElapsed = 1_200L,
    )

    val delayed = Intent().putExtra(
      AgentNotifications.EXTRA_DISMISSED_SNAPSHOTS,
      """[{"instanceId":"$instA","receivedSeq":1}]""",
    )
    AgentNotifications.dismissUnifiedPushCard(context, delayed, nowWall = now + 250, nowElapsed = 1_250L)
    val stillShown = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(stillShown)
    val stillText = stillShown!!.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
    assertTrue(stillText.contains("Build 2"))
    assertTrue(stillText.contains("Deploy"))

    val dismissA = Intent().putExtra(
      AgentNotifications.EXTRA_DISMISSED_SNAPSHOTS,
      """[{"instanceId":"$instA","receivedSeq":2}]""",
    )
    AgentNotifications.dismissUnifiedPushCard(context, dismissA, nowWall = now + 300, nowElapsed = 1_300L)
    val onlyB = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(onlyB)
    assertTrue(onlyB!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Deploy") == true)

    AgentNotifications.receiveUnifiedPush(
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
    AgentNotifications.receiveUnifiedPush(
      context,
      envelope(livePayload("env-a", regA.getString("deviceId"), regA.getString("activitySubscriptionId"), "Build 3", now + 500), regA.getString("secret")),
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
    T3UnifiedPush.configure(context, "t3code-dev", true, "io.heckel.ntfy", JSONArray(listOf("env-a")).toString())
    val oldInst = regOf("env-a").getString("instanceId")
    connector.calls.clear()
    connector.failUnregisterFor.add(oldInst)

    T3UnifiedPush.configure(context, "t3code-dev", true, "org.alt.push", JSONArray(listOf("env-a")).toString())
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
      .put("scheme", "t3code-dev")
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

    // Calling refresh while env-a is already queued in pendingRegistersV2 must invoke register once.
    prefs.edit().putString("pendingRegistersV2", JSONArray(listOf(instA)).toString()).commit()
    connector.calls.clear()
    T3UnifiedPush.refresh(context, "env-a")
    assertEquals(listOf("register:$instA"), connector.calls)
  }

  @Test
  fun deletePendingIntentIsImmutableAndDistinctPerSnapshotCard() {
    T3UnifiedPush.configure(context, "t3code-dev", true, "io.heckel.ntfy", JSONArray(listOf("env-a")).toString())
    T3UnifiedPush.setLiveUpdates(context, true)
    val regA = regOf("env-a")
    val instA = regA.getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/a", null, false), instA)

    val now = System.currentTimeMillis()
    val exp = now + 120_000L
    fun livePayload(title: String, updatedAt: Long) = JSONObject()
      .put("t3_kind", "agent_activity")
      .put("device_id", regA.getString("deviceId"))
      .put("environment_id", "env-a")
      .put("updated_at", updatedAt.toString())
      .put("active", "true")
      .put("activity_chip", "Active")
      .put("activity_title", title)
      .put("activity_body", "$title · t3code")
      .put("activity_phase", "running")
      .put("activity_subscription_id", regA.getString("activitySubscriptionId"))
      .put("activity_active_count", "1")
      .put("activity_attention_count", "0")
      .put("activity_path", "/threads/env-a/t1")
      .put("activity_expires_at", exp.toString())
      .put("activity_line_0", "Working\t$title\tt3code")

    AgentNotifications.receiveUnifiedPush(context, envelope(livePayload("Card 1", now), regA.getString("secret")), instA, nowWall = now, nowElapsed = 1_000L)
    val notif1 = manager.activeNotifications.first { it.tag == "t3-up-agent-activity" }.notification
    val oldDeleteIntent = notif1.deleteIntent
    assertNotNull(oldDeleteIntent)

    AgentNotifications.receiveUnifiedPush(context, envelope(livePayload("Card 2", now + 100), regA.getString("secret")), instA, nowWall = now + 100, nowElapsed = 1_100L)
    val notif2 = manager.activeNotifications.first { it.tag == "t3-up-agent-activity" }.notification
    assertNotEquals(oldDeleteIntent, notif2.deleteIntent)

    UnifiedPushActivityDismissReceiver().onReceive(context, shadowOf(oldDeleteIntent).savedIntent)
    val stillShown = manager.activeNotifications.firstOrNull { it.tag == "t3-up-agent-activity" }
    assertNotNull(stillShown)
    assertTrue(stillShown!!.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Card 2") == true)
  }
}
