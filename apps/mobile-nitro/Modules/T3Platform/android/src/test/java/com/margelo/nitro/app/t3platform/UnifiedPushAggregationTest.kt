package com.margelo.nitro.app.t3platform

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
