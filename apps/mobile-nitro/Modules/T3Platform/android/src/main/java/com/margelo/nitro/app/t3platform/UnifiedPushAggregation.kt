package com.margelo.nitro.app.t3platform

import java.security.MessageDigest

internal const val UNIFIED_PUSH_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L
internal const val UNIFIED_PUSH_DEFAULT_INSTANCE = "default"
private const val MAX_AGGREGATED_ROWS = 5
private const val MAX_SERVER_LABEL_LENGTH = 24

internal data class UnifiedPushRow(
  val status: String,
  val title: String,
  val project: String,
)

internal data class LiveUpdateSnapshot(
  val instanceId: String,
  val environmentId: String,
  val serverLabel: String,
  val updatedAt: Long,
  val receivedSeq: Long,
  val receivedWallTime: Long,
  val savedAtElapsed: Long,
  val expiresAtWall: Long,
  val expiresAtElapsed: Long,
  val active: Boolean,
  val phase: String,
  val data: Map<String, String>,
)

internal data class DisplayedLiveUpdateSnapshot(
  val instanceId: String,
  val receivedSeq: Long,
)

internal data class AggregatedLiveUpdate(
  val data: Map<String, String>,
  val active: Boolean,
  val serverCount: Int,
  val earliestRemainingMs: Long,
  val latestRemainingMs: Long,
  val earliestExpiresAtWall: Long,
  val includedSnapshots: List<DisplayedLiveUpdateSnapshot>,
)

internal object UnifiedPushAggregation {
  fun instanceIdForEnvironment(environmentId: String, generationHex: String): String {
    val digest = MessageDigest.getInstance("SHA-256")
      .digest(environmentId.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }
    return "t3-${digest.take(32)}-$generationHex"
  }

  fun sanitizeServerLabel(raw: String): String =
    raw.replace(Regex("[\\r\\n\\t\\p{Cntrl}]+"), " ").trim().take(MAX_SERVER_LABEL_LENGTH)

  fun computeConservativeRemainingMs(
    expiresAt: Long,
    updatedAt: Long,
    receivedWallTime: Long,
    maxLifetimeMs: Long = UNIFIED_PUSH_MAX_LIFETIME_MS,
  ): Long {
    val base = maxOf(updatedAt, receivedWallTime)
    return (expiresAt - base).coerceIn(0L, maxLifetimeMs)
  }

  fun remainingMs(snapshot: LiveUpdateSnapshot, nowWall: Long, nowElapsed: Long): Long {
    val remainingWall = snapshot.expiresAtWall - nowWall
    val remaining = if (snapshot.savedAtElapsed > 0L && nowElapsed >= snapshot.savedAtElapsed) {
      minOf(remainingWall, snapshot.expiresAtElapsed - nowElapsed)
    } else {
      remainingWall
    }
    return remaining.coerceAtLeast(0L)
  }

  fun phasePriority(phase: String): Int = when (phase) {
    "waiting_for_approval", "waiting_for_input" -> 4
    "failed" -> 3
    "starting", "running" -> 2
    "stale" -> 1
    else -> 0
  }

  fun statusForPhase(phase: String): String = when (phase) {
    "starting" -> "Connecting"
    "running" -> "Working"
    "waiting_for_approval" -> "Approval"
    "waiting_for_input" -> "Input"
    "stale" -> "Waiting"
    "completed" -> "Done"
    "failed" -> "Failed"
    else -> "Waiting"
  }

  private fun isFinishedStatus(status: String): Boolean = status == "Done" || status == "Failed"

  private fun needsUserStatus(status: String): Boolean = status == "Approval" || status == "Input"

  fun parseRows(data: Map<String, String>): List<UnifiedPushRow> = (0 until MAX_AGGREGATED_ROWS).mapNotNull {
    val parts = data["activity_line_$it"]?.split('\t', limit = 3) ?: return@mapNotNull null
    if (parts.size != 3 || parts[1].isBlank()) {
      null
    } else {
      UnifiedPushRow(parts[0].take(40), parts[1].take(120), parts[2].take(120))
    }
  }

  fun effectiveActiveCount(snapshot: LiveUpdateSnapshot, rows: List<UnifiedPushRow>): Int {
    snapshot.data["activity_active_count"]?.toIntOrNull()?.takeIf { it >= 0 }?.let { return it }
    if (rows.isNotEmpty()) return rows.count { !isFinishedStatus(it.status) }
    return if (snapshot.active) 1 else 0
  }

  fun effectiveAttentionCount(snapshot: LiveUpdateSnapshot, rows: List<UnifiedPushRow>): Int {
    snapshot.data["activity_attention_count"]?.toIntOrNull()?.takeIf { it >= 0 }?.let { return it }
    if (rows.isNotEmpty()) return rows.count { needsUserStatus(it.status) }
    return if (phasePriority(snapshot.phase) == 4) 1 else 0
  }

  internal fun envFingerprint(environmentId: String): String =
    MessageDigest.getInstance("SHA-256")
      .digest(environmentId.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }

  private fun formatLabelWithFingerprint(base: String, fingerprint: String, length: Int): String {
    val suffix = " (${fingerprint.take(length)})"
    val maxBase = (MAX_SERVER_LABEL_LENGTH - suffix.length).coerceAtLeast(1)
    return base.take(maxBase).trimEnd() + suffix
  }

  fun disambiguateServerLabels(snapshots: List<LiveUpdateSnapshot>): Map<String, String> {
    val uniqueEnvs = snapshots.distinctBy { it.environmentId }
    val baseByEnv = uniqueEnvs.associate { snapshot ->
      val clean = sanitizeServerLabel(snapshot.serverLabel)
      snapshot.environmentId to clean.ifEmpty { snapshot.environmentId.take(12) }
    }
    val fpByEnv = uniqueEnvs.associate { it.environmentId to envFingerprint(it.environmentId) }
    val labelByEnv = baseByEnv.toMutableMap()
    val suffixLenByEnv = mutableMapOf<String, Int>()
    while (true) {
      val collisions = labelByEnv.entries
        .groupBy({ it.value }, { it.key })
        .values
        .filter { it.size > 1 }
      if (collisions.isEmpty()) break
      var progressed = false
      for (group in collisions) {
        for (envId in group) {
          val currentLen = suffixLenByEnv[envId] ?: 0
          val nextLen = when (currentLen) {
            0 -> 4
            4 -> 6
            6 -> 8
            else -> currentLen
          }
          if (nextLen != currentLen) {
            suffixLenByEnv[envId] = nextLen
            labelByEnv[envId] = formatLabelWithFingerprint(
              baseByEnv.getValue(envId),
              fpByEnv.getValue(envId),
              nextLen,
            )
            progressed = true
          }
        }
      }
      if (!progressed) break
    }
    return labelByEnv
  }

  fun aggregate(
    snapshots: List<LiveUpdateSnapshot>,
    nowWall: Long,
    nowElapsed: Long,
  ): AggregatedLiveUpdate? {
    val valid = snapshots
      .map { it to remainingMs(it, nowWall, nowElapsed).coerceAtMost(UNIFIED_PUSH_MAX_LIFETIME_MS) }
      .filter { (_, remaining) -> remaining > 0L }
    if (valid.isEmpty()) return null

    if (valid.size == 1) {
      val (single, remaining) = valid.single()
      return AggregatedLiveUpdate(
        data = single.data,
        active = single.active,
        serverCount = 1,
        earliestRemainingMs = remaining,
        latestRemainingMs = remaining,
        earliestExpiresAtWall = nowWall + remaining,
        includedSnapshots = listOf(DisplayedLiveUpdateSnapshot(single.instanceId, single.receivedSeq)),
      )
    }

    val ordered = valid.sortedWith(
      compareByDescending<Pair<LiveUpdateSnapshot, Long>> { phasePriority(it.first.phase) }
        .thenByDescending { it.first.receivedSeq }
        .thenBy { it.first.environmentId },
    )
    val orderedSnapshots = ordered.map { it.first }
    val winner = orderedSnapshots.first()
    val labels = disambiguateServerLabels(orderedSnapshots)

    var totalActive = 0
    var totalAttention = 0
    val rowsByServer = orderedSnapshots.map { snapshot ->
      val parsed = parseRows(snapshot.data)
      totalActive += effectiveActiveCount(snapshot, parsed)
      totalAttention += effectiveAttentionCount(snapshot, parsed)
      val sourceRows = if (parsed.isNotEmpty()) {
        parsed
      } else {
        val fallbackTitle = snapshot.data["activity_title"]?.takeIf { it.isNotBlank() }
          ?: snapshot.data["activity_body"]?.takeIf { it.isNotBlank() }
          ?: "Agent activity"
        listOf(UnifiedPushRow(statusForPhase(snapshot.phase), fallbackTitle, ""))
      }
      val prefix = labels[snapshot.environmentId] ?: sanitizeServerLabel(snapshot.environmentId)
      sourceRows.map { row ->
        val cleanTitle = row.title.replace(Regex("[\\r\\n\\t]+"), " ").trim()
        val cleanProject = row.project.replace(Regex("[\\r\\n\\t]+"), " ").trim()
        val cleanStatus = row.status.replace(Regex("[\\r\\n\\t]+"), " ").trim()
        val prefixed = if (prefix.isNotEmpty()) "$prefix: $cleanTitle" else cleanTitle
        UnifiedPushRow(cleanStatus.take(40), prefixed.take(120), cleanProject.take(120))
      }
    }

    val mergedRows = mutableListOf<UnifiedPushRow>()
    val indices = IntArray(rowsByServer.size)
    // Put winner's first row at slot 0, then one row from each remaining server before round-robin.
    for (serverIdx in rowsByServer.indices) {
      if (mergedRows.size >= MAX_AGGREGATED_ROWS) break
      val rows = rowsByServer[serverIdx]
      if (rows.isNotEmpty()) {
        mergedRows.add(rows[0])
        indices[serverIdx] = 1
      }
    }
    var addedInRound = true
    while (mergedRows.size < MAX_AGGREGATED_ROWS && addedInRound) {
      addedInRound = false
      for (serverIdx in rowsByServer.indices) {
        if (mergedRows.size >= MAX_AGGREGATED_ROWS) break
        val rows = rowsByServer[serverIdx]
        val nextIdx = indices[serverIdx]
        if (nextIdx < rows.size) {
          mergedRows.add(rows[nextIdx])
          indices[serverIdx] = nextIdx + 1
          addedInRound = true
        }
      }
    }

    val active = totalActive > 0
    val mergedData = mutableMapOf<String, String>()
    mergedData["active"] = active.toString()
    mergedData["activity_phase"] = winner.phase
    mergedData["activity_active_count"] = totalActive.toString()
    mergedData["activity_attention_count"] = totalAttention.toString()
    mergedData["activity_path"] = winner.data["activity_path"] ?: "/"
    winner.data["activity_title"]?.let { mergedData["activity_title"] = it }
    winner.data["activity_chip"]?.let { mergedData["activity_chip"] = it }
    winner.data["activity_body"]?.let { mergedData["activity_body"] = it }
    mergedRows.forEachIndexed { index, row ->
      mergedData["activity_line_$index"] = "${row.status}\t${row.title}\t${row.project}"
    }

    val earliest = ordered.minOf { it.second }
    val latest = ordered.maxOf { it.second }
    return AggregatedLiveUpdate(
      data = mergedData,
      active = active,
      serverCount = ordered.size,
      earliestRemainingMs = earliest,
      latestRemainingMs = latest,
      earliestExpiresAtWall = nowWall + earliest,
      includedSnapshots = orderedSnapshots.map {
        DisplayedLiveUpdateSnapshot(it.instanceId, it.receivedSeq)
      },
    )
  }
}
