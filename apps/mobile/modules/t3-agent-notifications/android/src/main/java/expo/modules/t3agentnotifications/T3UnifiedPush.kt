package expo.modules.t3agentnotifications

import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint

/** The connector calls this module makes. `register` reaches Android Keystore, which Robolectric lacks. */
internal interface UnifiedPushConnector {
  fun distributors(context: Context): List<String>

  fun saveDistributor(context: Context, distributor: String)

  fun register(context: Context, instance: String)

  fun unregister(context: Context, instance: String)
}

internal object SdkUnifiedPushConnector : UnifiedPushConnector {
  override fun distributors(context: Context): List<String> = UnifiedPush.getDistributors(context)

  override fun saveDistributor(context: Context, distributor: String) {
    UnifiedPush.saveDistributor(context, distributor)
  }

  override fun register(context: Context, instance: String) {
    UnifiedPush.register(context, instance = instance)
  }

  override fun unregister(context: Context, instance: String) {
    UnifiedPush.unregister(context, instance = instance)
  }
}

/**
 * Per-server UnifiedPush registrations stored as a single versioned JSON snapshot in their own
 * SharedPreferences file apart from the FCM store. Always acquire this object's monitor before
 * calling into `AgentNotifications`.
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
  internal const val ERROR_UNSUPPORTED = "unsupported"

  private const val TAG = "T3UnifiedPush"
  private const val STORE = "t3-unified-push"
  private const val DEFAULT_SCHEME = "t3code"
  private const val PREFERRED_DISTRIBUTOR = "io.heckel.ntfy"

  private const val STATE_V2 = "stateV2"
  private const val V1_MIGRATED = "v1Migrated"
  private const val PENDING_UNREGISTERS_V2 = "pendingUnregistersV2"
  private const val PENDING_DISTRIBUTOR_SAVE_V2 = "pendingDistributorSaveV2"
  private const val PENDING_REGISTERS_V2 = "pendingRegistersV2"
  private const val ENVIRONMENT_LABELS_V2 = "environmentLabelsV2"
  private const val LEGACY_ACTIVITY_REFRESH_V2 = "legacyActivityRefreshInstancesV2"

  private const val LEGACY_ENABLED = "enabled"
  private const val LEGACY_PHASE = "phase"
  private const val LEGACY_DEVICE_ID = "deviceId"
  private const val LEGACY_SECRET = "secret"
  private const val LEGACY_ENDPOINT = "endpoint"
  private const val LEGACY_DISTRIBUTOR = "distributor"
  private const val LEGACY_SCHEME = "scheme"
  private const val LEGACY_ENVIRONMENT_ID = "environmentId"
  private const val LEGACY_ERROR = "error"
  private const val LEGACY_REVISION = "revision"
  private const val LEGACY_LAST_RECEIVED_AT = "lastReceivedAt"
  private const val LEGACY_LIVE_UPDATES = "liveUpdates"
  private const val LEGACY_ACTIVITY_SUBSCRIPTION_ID = "activitySubscriptionId"
  private val LEGACY_KEYS = listOf(
    LEGACY_ENABLED,
    LEGACY_PHASE,
    LEGACY_DEVICE_ID,
    LEGACY_SECRET,
    LEGACY_ENDPOINT,
    LEGACY_DISTRIBUTOR,
    LEGACY_SCHEME,
    LEGACY_ENVIRONMENT_ID,
    LEGACY_ERROR,
    LEGACY_REVISION,
    LEGACY_LAST_RECEIVED_AT,
    LEGACY_LIVE_UPDATES,
    LEGACY_ACTIVITY_SUBSCRIPTION_ID,
  )

  private val VALID_PHASES = setOf(
    PHASE_DISABLED,
    PHASE_REGISTERING,
    PHASE_READY,
    PHASE_TEMPORARILY_UNAVAILABLE,
    PHASE_UNREGISTERED,
    PHASE_ERROR,
    "unsupported",
  )

  internal data class RegistrationRecord(
    val environmentId: String,
    val instanceId: String,
    val deviceId: String,
    val phase: String,
    val endpoint: String?,
    val secret: String?,
    val activitySubscriptionId: String?,
    val revision: Long,
    val lastReceivedAt: Long?,
    val error: String?,
  )

  internal data class StateV2(
    val enabled: Boolean,
    val liveUpdates: Boolean,
    val distributor: String?,
    val scheme: String,
    val revision: Long,
    val error: String?,
    val registrations: List<RegistrationRecord>,
  )

  internal data class Identity(
    val instanceId: String,
    val secret: String,
    val deviceId: String,
    val environmentId: String,
    val scheme: String,
    val activitySubscriptionId: String? = null,
    val serverLabel: String = "",
  )

  private sealed interface LoadedState {
    data class Valid(val state: StateV2) : LoadedState
    data object Unavailable : LoadedState
  }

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

  @Synchronized
  fun snapshot(context: Context): String = when (val loaded = loadState(context)) {
    LoadedState.Unavailable -> unavailableSnapshotJson()
    is LoadedState.Valid -> {
      val recovered = resumePendingConnectorWork(context, preferences(context), loaded.state)
      encode(context, recovered)
    }
  }

  @Synchronized
  fun configure(
    context: Context,
    scheme: String,
    enabled: Boolean,
    distributorPackage: String,
    environmentIdsJson: String,
  ): String {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return unavailableSnapshotJson()
    val state = loaded.state
    val targetIds = parseEnvironmentIds(environmentIdsJson) ?: return encode(context, state)
    val prefs = preferences(context)
    val effectiveScheme = scheme.ifBlank { state.scheme.ifBlank { DEFAULT_SCHEME } }

    if (!enabled || targetIds.isEmpty()) {
      val removedInstances = state.registrations.map { it.instanceId }
      val pending = (readStringList(prefs, PENDING_UNREGISTERS_V2) + removedInstances).distinct()
      val changed = state.enabled || state.registrations.isNotEmpty() || state.error != null ||
        state.scheme != effectiveScheme
      val next = state.copy(
        enabled = false,
        scheme = effectiveScheme,
        error = null,
        revision = if (changed) state.revision + 1 else state.revision,
        registrations = emptyList(),
      )
      persistState(prefs, next, pending, emptyList(), pendingDistributorSave = null, pendingRegisters = emptyList())
      removedInstances.forEach { AgentNotifications.clearUnifiedPushInstance(context, it, reaggregate = false) }
      AgentNotifications.reaggregateUnifiedPushCard(context)
      flushPendingUnregisters(context, prefs, pending)
      if (changed) notifyChanged()
      return encode(context, next)
    }

    val targetSet = targetIds.toSet()
    val preRemoved = state.registrations.filter { it.environmentId !in targetSet }
    val preRemovedIds = preRemoved.map { it.instanceId }
    val permissionGranted = NotificationManagerCompat.from(context).areNotificationsEnabled()
    val available = if (permissionGranted) distributors(context) else emptyList()
    val resolvedDistributor = if (permissionGranted) {
      resolveDistributor(distributorPackage, state.distributor, available)
    } else {
      null
    }

    if (!permissionGranted || resolvedDistributor == null) {
      val errorCode = if (!permissionGranted) ERROR_PERMISSION_DENIED else ERROR_NO_DISTRIBUTOR
      val remainingState = if (preRemoved.isNotEmpty()) {
        val pending = (readStringList(prefs, PENDING_UNREGISTERS_V2) + preRemovedIds).distinct()
        val pendingRegs = readStringList(prefs, PENDING_REGISTERS_V2) - preRemovedIds.toSet()
        val legacyRefresh = readStringList(prefs, LEGACY_ACTIVITY_REFRESH_V2) - preRemovedIds.toSet()
        val pruned = state.copy(
          scheme = effectiveScheme,
          revision = state.revision + 1L,
          registrations = state.registrations.filter { it.environmentId in targetSet },
        )
        persistState(
          prefs,
          pruned,
          pending,
          legacyRefresh,
          pendingDistributorSave = prefs.getString(PENDING_DISTRIBUTOR_SAVE_V2, null),
          pendingRegisters = pendingRegs,
        )
        preRemovedIds.forEach {
          AgentNotifications.clearUnifiedPushInstance(context, it, reaggregate = false)
        }
        AgentNotifications.reaggregateUnifiedPushCard(context)
        flushPendingUnregisters(context, prefs, pending)
        pruned
      } else {
        state
      }
      return failConfigure(context, prefs, remainingState, effectiveScheme, errorCode)
    }

    val switchingDistributor = state.distributor != null &&
      state.distributor != resolvedDistributor &&
      state.registrations.isNotEmpty()

    if (switchingDistributor) {
      val oldInstances = state.registrations.map { it.instanceId }
      val existingByEnv = state.registrations.associateBy { it.environmentId }
      val pending = (readStringList(prefs, PENDING_UNREGISTERS_V2) + oldInstances).distinct()
      val freshRegistrations = targetIds.map { envId ->
        val previous = existingByEnv[envId]
        RegistrationRecord(
          environmentId = envId,
          instanceId = UnifiedPushAggregation.instanceIdForEnvironment(envId, randomHex(8)),
          deviceId = previous?.deviceId ?: randomHex(16),
          phase = PHASE_REGISTERING,
          endpoint = null,
          secret = randomHex(32),
          activitySubscriptionId = randomHex(16),
          revision = (previous?.revision ?: 0L) + 1L,
          lastReceivedAt = null,
          error = null,
        )
      }
      val freshIds = freshRegistrations.map { it.instanceId }
      val next = state.copy(
        enabled = true,
        distributor = resolvedDistributor,
        scheme = effectiveScheme,
        error = null,
        revision = state.revision + 1,
        registrations = freshRegistrations,
      )
      persistState(
        prefs,
        next,
        pending,
        emptyList(),
        pendingDistributorSave = resolvedDistributor,
        pendingRegisters = freshIds,
      )
      oldInstances.forEach { AgentNotifications.clearUnifiedPushInstance(context, it, reaggregate = false) }
      AgentNotifications.reaggregateUnifiedPushCard(context)
      val finalState = resumePendingConnectorWork(context, prefs, next)
      notifyChanged()
      return encode(context, finalState)
    }

    val existingByEnv = state.registrations.associateBy { it.environmentId }
    val removed = preRemoved
    val removedInstanceIds = preRemovedIds
    val legacyRefresh = readStringList(prefs, LEGACY_ACTIVITY_REFRESH_V2).toMutableSet()
    legacyRefresh.removeAll(removedInstanceIds.toSet())
    var keptRotated = false
    val kept = targetIds.mapNotNull { envId ->
      val existing = existingByEnv[envId] ?: return@mapNotNull null
      if (state.liveUpdates && existing.instanceId in legacyRefresh) {
        legacyRefresh.remove(existing.instanceId)
        keptRotated = true
        existing.copy(
          activitySubscriptionId = randomHex(16),
          revision = existing.revision + 1L,
        )
      } else {
        existing
      }
    }
    val added = targetIds.filter { it !in existingByEnv }.map { envId ->
      RegistrationRecord(
        environmentId = envId,
        instanceId = UnifiedPushAggregation.instanceIdForEnvironment(envId, randomHex(8)),
        deviceId = randomHex(16),
        phase = PHASE_REGISTERING,
        endpoint = null,
        secret = randomHex(32),
        activitySubscriptionId = randomHex(16),
        revision = 1L,
        lastReceivedAt = null,
        error = null,
      )
    }
    val orderedByEnv = (kept + added).associateBy { it.environmentId }
    val mergedRegistrations = targetIds.mapNotNull { orderedByEnv[it] }
    val configChanged = !state.enabled ||
      state.scheme != effectiveScheme ||
      state.distributor != resolvedDistributor ||
      state.error != null ||
      removed.isNotEmpty() ||
      added.isNotEmpty() ||
      keptRotated
    val pending = (readStringList(prefs, PENDING_UNREGISTERS_V2) + removedInstanceIds).distinct()
    val addedIds = added.map { it.instanceId }
    val pendingRegs = (
      (readStringList(prefs, PENDING_REGISTERS_V2) - removedInstanceIds.toSet()) + addedIds
      ).distinct()
    val pendingDistSave = if (added.isNotEmpty()) {
      resolvedDistributor
    } else {
      prefs.getString(PENDING_DISTRIBUTOR_SAVE_V2, null)?.takeIf { it.isNotBlank() }
    }
    val next = state.copy(
      enabled = true,
      distributor = resolvedDistributor,
      scheme = effectiveScheme,
      error = null,
      revision = if (configChanged) state.revision + 1 else state.revision,
      registrations = mergedRegistrations,
    )
    if (configChanged || addedIds.isNotEmpty()) {
      persistState(
        prefs,
        next,
        pending,
        legacyRefresh.toList(),
        pendingDistributorSave = pendingDistSave,
        pendingRegisters = pendingRegs,
      )
    }
    if (removedInstanceIds.isNotEmpty()) {
      removedInstanceIds.forEach {
        AgentNotifications.clearUnifiedPushInstance(context, it, reaggregate = false)
      }
      AgentNotifications.reaggregateUnifiedPushCard(context)
    }
    val finalState = resumePendingConnectorWork(context, prefs, next)
    if (configChanged) notifyChanged()
    return encode(context, finalState)
  }

  /** Re-requests an endpoint for one server's existing instance without touching the global distributor. */
  @Synchronized
  fun refresh(context: Context, environmentId: String): String {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return unavailableSnapshotJson()
    val state = loaded.state
    if (!state.enabled) return encode(context, state)
    val target = state.registrations.firstOrNull { it.environmentId == environmentId }
      ?: return encode(context, state)
    val prefs = preferences(context)
    val distributor = state.distributor
    if (distributor.isNullOrEmpty() || distributor !in distributors(context)) {
      val updated = replaceRegistration(
        state,
        target.copy(phase = PHASE_ERROR, error = ERROR_NO_DISTRIBUTOR),
      )
      persistStateOnly(prefs, updated)
      notifyChanged()
      return encode(context, updated)
    }
    val needsSecret = target.secret == null
    val updatedTarget = target.copy(
      phase = PHASE_REGISTERING,
      error = null,
      secret = target.secret ?: randomHex(32),
      revision = if (needsSecret) target.revision + 1L else target.revision,
    )
    var updatedState = replaceRegistration(state, updatedTarget)
    val pendingRegs = readStringList(prefs, PENDING_REGISTERS_V2)
    if (updatedTarget.instanceId !in pendingRegs) {
      writeStringList(prefs, PENDING_REGISTERS_V2, pendingRegs + updatedTarget.instanceId)
    }
    persistStateOnly(prefs, updatedState)
    updatedState = resumePendingConnectorWork(context, prefs, updatedState)
    notifyChanged()
    return encode(context, updatedState)
  }

  @Synchronized
  fun setEnvironmentLabels(context: Context, labelsJson: String): String {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return unavailableSnapshotJson()
    val parsed = parseLabels(labelsJson) ?: return encode(context, loaded.state)
    val json = JSONObject()
    for ((envId, label) in parsed) json.put(envId, label)
    preferences(context).edit().putString(ENVIRONMENT_LABELS_V2, json.toString()).commit()
    AgentNotifications.reaggregateUnifiedPushCard(context)
    return encode(context, loaded.state)
  }

  fun distributors(context: Context): List<String> = runCatching { connector.distributors(context) }
    .getOrDefault(emptyList())

  @Synchronized
  fun onNewEndpoint(context: Context, endpoint: PushEndpoint, instance: String) {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return
    val state = loaded.state
    if (!state.enabled) return
    val existing = state.registrations.firstOrNull { it.instanceId == instance } ?: return
    if (existing.phase == PHASE_DISABLED) return
    val prefs = preferences(context)
    val updatedTarget = if (endpoint.temporary) {
      existing.copy(phase = PHASE_TEMPORARILY_UNAVAILABLE, error = null)
    } else {
      val changed = existing.endpoint != endpoint.url
      val rotateSecret = changed && existing.endpoint != null
      if (rotateSecret) {
        AgentNotifications.clearUnifiedPushInstance(context, instance, reaggregate = false)
      }
      existing.copy(
        endpoint = endpoint.url,
        secret = if (rotateSecret) randomHex(32) else existing.secret,
        phase = PHASE_READY,
        error = null,
        revision = if (changed) existing.revision + 1L else existing.revision,
      )
    }
    val next = replaceRegistration(state, updatedTarget)
    persistStateOnly(prefs, next)
    if (!endpoint.temporary) {
      val pendingRegs = readStringList(prefs, PENDING_REGISTERS_V2)
      if (instance in pendingRegs) {
        writeStringList(prefs, PENDING_REGISTERS_V2, pendingRegs - instance)
      }
      AgentNotifications.reaggregateUnifiedPushCard(context)
    }
    notifyChanged()
  }

  @Synchronized
  fun onRegistrationFailed(context: Context, instance: String) {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return
    val state = loaded.state
    if (!state.enabled) return
    val existing = state.registrations.firstOrNull { it.instanceId == instance } ?: return
    if (existing.phase == PHASE_DISABLED) return
    val next = replaceRegistration(
      state,
      existing.copy(phase = PHASE_ERROR, error = ERROR_REGISTRATION_FAILED),
    )
    persistStateOnly(preferences(context), next)
    notifyChanged()
  }

  @Synchronized
  fun onUnregistered(context: Context, instance: String) {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return
    val prefs = preferences(context)
    val pending = readStringList(prefs, PENDING_UNREGISTERS_V2)
    if (instance in pending) {
      writeStringList(prefs, PENDING_UNREGISTERS_V2, pending - instance)
    }
    val state = loaded.state
    val existing = state.registrations.firstOrNull { it.instanceId == instance } ?: return
    if (!state.enabled || existing.phase == PHASE_DISABLED) return
    val next = replaceRegistration(
      state,
      existing.copy(
        phase = PHASE_UNREGISTERED,
        secret = null,
        endpoint = null,
        error = null,
        revision = existing.revision + 1L,
      ),
    )
    persistStateOnly(prefs, next)
    AgentNotifications.clearUnifiedPushInstance(context, instance, reaggregate = true)
    notifyChanged()
  }

  @Synchronized
  fun onTempUnavailable(context: Context, instance: String) {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return
    val state = loaded.state
    if (!state.enabled) return
    val existing = state.registrations.firstOrNull { it.instanceId == instance } ?: return
    if (existing.phase == PHASE_DISABLED) return
    val next = replaceRegistration(
      state,
      existing.copy(phase = PHASE_TEMPORARILY_UNAVAILABLE, error = null),
    )
    persistStateOnly(preferences(context), next)
    notifyChanged()
  }

  @Synchronized
  fun setLiveUpdates(context: Context, enabled: Boolean): String {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return unavailableSnapshotJson()
    val state = loaded.state
    if (state.liveUpdates == enabled && state.registrations.all { it.activitySubscriptionId != null }) {
      return encode(context, state)
    }
    val prefs = preferences(context)
    val next = state.copy(
      liveUpdates = enabled,
      revision = state.revision + 1L,
      registrations = state.registrations.map { reg ->
        reg.copy(
          activitySubscriptionId = randomHex(16),
          revision = reg.revision + 1L,
        )
      },
    )
    persistState(prefs, next, readStringList(prefs, PENDING_UNREGISTERS_V2), emptyList())
    if (!enabled) {
      AgentNotifications.cancelUnifiedPushCard(context)
    } else {
      AgentNotifications.armUnifiedPushCard(context)
    }
    notifyChanged()
    return encode(context, next)
  }

  @Synchronized
  internal fun isLiveUpdatesEnabled(context: Context): Boolean {
    val loaded = loadState(context)
    return loaded is LoadedState.Valid && loaded.state.enabled && loaded.state.liveUpdates
  }

  @Synchronized
  internal fun activeInstanceIds(context: Context): List<String> {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid || !loaded.state.enabled) return emptyList()
    return loaded.state.registrations.map { it.instanceId }
  }

  @Synchronized
  internal fun identity(context: Context, instance: String): Identity? {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid || !loaded.state.enabled) return null
    val state = loaded.state
    val reg = state.registrations.firstOrNull { it.instanceId == instance } ?: return null
    if (reg.endpoint == null || reg.secret == null) return null
    val label = readLabels(preferences(context))[reg.environmentId].orEmpty()
    return Identity(
      instanceId = reg.instanceId,
      secret = reg.secret,
      deviceId = reg.deviceId,
      environmentId = reg.environmentId,
      scheme = state.scheme.ifBlank { DEFAULT_SCHEME },
      activitySubscriptionId = reg.activitySubscriptionId,
      serverLabel = label,
    )
  }

  @Synchronized
  internal fun activeIdentitiesByInstance(context: Context): Map<String, Identity> {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid || !loaded.state.enabled) return emptyMap()
    val state = loaded.state
    val labels = readLabels(preferences(context))
    val scheme = state.scheme.ifBlank { DEFAULT_SCHEME }
    return state.registrations.associate { reg ->
      reg.instanceId to Identity(
        instanceId = reg.instanceId,
        secret = reg.secret.orEmpty(),
        deviceId = reg.deviceId,
        environmentId = reg.environmentId,
        scheme = scheme,
        activitySubscriptionId = reg.activitySubscriptionId,
        serverLabel = labels[reg.environmentId].orEmpty(),
      )
    }
  }

  /** Records a delivery without bumping revision or emitting a state change. */
  @Synchronized
  internal fun markReceived(context: Context, instance: String, now: Long) {
    val loaded = loadState(context)
    if (loaded !is LoadedState.Valid) return
    val existing = loaded.state.registrations.firstOrNull { it.instanceId == instance } ?: return
    persistStateOnly(preferences(context), replaceRegistration(loaded.state, existing.copy(lastReceivedAt = now)))
  }

  @Synchronized
  internal fun clearLegacyActivityRefresh(context: Context, instance: String) {
    val prefs = preferences(context)
    val current = readStringList(prefs, LEGACY_ACTIVITY_REFRESH_V2)
    if (instance in current) {
      writeStringList(prefs, LEGACY_ACTIVITY_REFRESH_V2, current - instance)
    }
  }

  @Synchronized
  internal fun scheme(context: Context): String {
    val loaded = loadState(context)
    return if (loaded is LoadedState.Valid && loaded.state.scheme.isNotBlank()) {
      loaded.state.scheme
    } else {
      DEFAULT_SCHEME
    }
  }

  private fun failConfigure(
    context: Context,
    prefs: SharedPreferences,
    state: StateV2,
    effectiveScheme: String,
    error: String,
  ): String {
    val next = if (!state.enabled) {
      val failed = state.copy(
        enabled = false,
        scheme = effectiveScheme,
        error = error,
        registrations = emptyList(),
      )
      persistState(
        prefs,
        failed,
        readStringList(prefs, PENDING_UNREGISTERS_V2),
        emptyList(),
        pendingDistributorSave = null,
        pendingRegisters = emptyList(),
      )
      failed
    } else {
      val updated = state.copy(scheme = effectiveScheme, error = error)
      persistStateOnly(prefs, updated)
      updated
    }
    notifyChanged()
    return encode(context, next)
  }

  private fun resumePendingConnectorWork(
    context: Context,
    prefs: SharedPreferences,
    initial: StateV2,
  ): StateV2 {
    val pendingUnregisters = readStringList(prefs, PENDING_UNREGISTERS_V2)
    val pendingDistSave = prefs.getString(PENDING_DISTRIBUTOR_SAVE_V2, null)?.takeIf { it.isNotBlank() }
    val pendingRegisters = readStringList(prefs, PENDING_REGISTERS_V2)
    if (pendingUnregisters.isEmpty() && pendingDistSave == null && pendingRegisters.isEmpty()) {
      return initial
    }
    val allUnregistered = if (pendingUnregisters.isNotEmpty()) {
      flushPendingUnregisters(context, prefs, pendingUnregisters)
    } else {
      true
    }
    if (!initial.enabled) return initial

    var current = initial
    // Keep distributor switch and new registrations blocked until old-distributor unregisters drain.
    if (pendingDistSave != null && !allUnregistered) {
      val pendingSet = pendingRegisters.toSet()
      var mutated = false
      for (reg in current.registrations) {
        if (reg.instanceId in pendingSet && (reg.phase != PHASE_ERROR || reg.error != ERROR_REGISTRATION_FAILED)) {
          current = replaceRegistration(
            current,
            reg.copy(phase = PHASE_ERROR, error = ERROR_REGISTRATION_FAILED),
          )
          mutated = true
        }
      }
      if (mutated) persistStateOnly(prefs, current)
      return current
    }

    if (pendingDistSave != null) {
      try {
        connector.saveDistributor(context, pendingDistSave)
        prefs.edit().remove(PENDING_DISTRIBUTOR_SAVE_V2).commit()
      } catch (error: Exception) {
        Log.w(TAG, "UnifiedPush saveDistributor failed", error)
        val pendingSet = pendingRegisters.toSet()
        for (reg in current.registrations) {
          if (reg.instanceId in pendingSet) {
            current = replaceRegistration(
              current,
              reg.copy(phase = PHASE_ERROR, error = ERROR_REGISTRATION_FAILED),
            )
          }
        }
        persistStateOnly(prefs, current)
        return current
      }
    }

    if (pendingRegisters.isNotEmpty()) {
      val remainingRegs = pendingRegisters.toMutableList()
      for (instanceId in pendingRegisters) {
        val reg = current.registrations.firstOrNull { it.instanceId == instanceId }
        if (reg == null) {
          remainingRegs.remove(instanceId)
          writeStringList(prefs, PENDING_REGISTERS_V2, remainingRegs)
          continue
        }
        try {
          connector.register(context, instanceId)
          remainingRegs.remove(instanceId)
          writeStringList(prefs, PENDING_REGISTERS_V2, remainingRegs)
          if (reg.phase == PHASE_ERROR && reg.error == ERROR_REGISTRATION_FAILED) {
            current = replaceRegistration(current, reg.copy(phase = PHASE_REGISTERING, error = null))
            persistStateOnly(prefs, current)
          }
        } catch (error: Exception) {
          Log.w(TAG, "UnifiedPush registration request failed", error)
          if (reg.phase != PHASE_ERROR || reg.error != ERROR_REGISTRATION_FAILED) {
            current = replaceRegistration(
              current,
              reg.copy(phase = PHASE_ERROR, error = ERROR_REGISTRATION_FAILED),
            )
            persistStateOnly(prefs, current)
          }
        }
      }
    }
    return current
  }

  private fun flushPendingUnregisters(
    context: Context,
    prefs: SharedPreferences,
    pending: List<String>,
  ): Boolean {
    if (pending.isEmpty()) return true
    val remaining = pending.toMutableList()
    for (instanceId in pending) {
      try {
        connector.unregister(context, instanceId)
        remaining.remove(instanceId)
        writeStringList(prefs, PENDING_UNREGISTERS_V2, remaining)
      } catch (error: Exception) {
        Log.w(TAG, "UnifiedPush unregister failed", error)
      }
    }
    return remaining.isEmpty()
  }

  private fun resolveDistributor(
    requested: String,
    current: String?,
    available: List<String>,
  ): String? {
    if (available.isEmpty()) return null
    if (requested.isNotBlank()) return requested.takeIf { it in available }
    if (!current.isNullOrBlank() && current in available) return current
    return PREFERRED_DISTRIBUTOR.takeIf { it in available } ?: available.first()
  }

  private fun replaceRegistration(state: StateV2, next: RegistrationRecord): StateV2 =
    state.copy(
      registrations = state.registrations.map { if (it.instanceId == next.instanceId) next else it },
    )

  private fun loadState(context: Context): LoadedState {
    val prefs = preferences(context)
    if (prefs.contains(STATE_V2)) {
      val raw = prefs.getString(STATE_V2, null) ?: return LoadedState.Unavailable
      return decodeStateV2(raw) ?: LoadedState.Unavailable
    }
    return migrateFromV1(context, prefs)
  }

  private fun migrateFromV1(context: Context, prefs: SharedPreferences): LoadedState.Valid {
    val hasLegacy = LEGACY_KEYS.any { prefs.contains(it) }
    if (!hasLegacy) {
      val empty = StateV2(
        enabled = false,
        liveUpdates = false,
        distributor = null,
        scheme = "",
        revision = 0L,
        error = null,
        registrations = emptyList(),
      )
      persistState(prefs, empty, emptyList(), emptyList())
      return LoadedState.Valid(empty)
    }

    val legacyEnabled = prefs.getBoolean(LEGACY_ENABLED, false)
    val legacyLiveUpdates = prefs.getBoolean(LEGACY_LIVE_UPDATES, false)
    val legacyDistributor = prefs.getString(LEGACY_DISTRIBUTOR, null)?.takeIf { it.isNotBlank() }
    val legacyScheme = prefs.getString(LEGACY_SCHEME, null)?.takeIf { it.isNotBlank() } ?: DEFAULT_SCHEME
    val legacyRevision = prefs.getLong(LEGACY_REVISION, 0L).coerceAtLeast(0L)
    val legacyError = prefs.getString(LEGACY_ERROR, null)?.takeIf { it.isNotBlank() }
    val legacyPhase = prefs.getString(LEGACY_PHASE, PHASE_DISABLED) ?: PHASE_DISABLED
    val legacyEnvId = prefs.getString(LEGACY_ENVIRONMENT_ID, null)?.takeIf { it.isNotBlank() }
    val legacyDeviceId = prefs.getString(LEGACY_DEVICE_ID, null)?.takeIf { it.isNotBlank() }
    val legacyEndpoint = prefs.getString(LEGACY_ENDPOINT, null)?.takeIf { it.isNotBlank() }
    val legacySecret = prefs.getString(LEGACY_SECRET, null)?.takeIf { it.isNotBlank() }
    val legacySubId = prefs.getString(LEGACY_ACTIVITY_SUBSCRIPTION_ID, null)?.takeIf { it.isNotBlank() }
    val legacyLastReceived = if (prefs.contains(LEGACY_LAST_RECEIVED_AT)) {
      prefs.getLong(LEGACY_LAST_RECEIVED_AT, 0L)
    } else {
      null
    }

    val canMigrateActive = legacyEnabled &&
      legacyEnvId != null &&
      legacyDeviceId != null &&
      legacySecret != null

    val pending = mutableListOf<String>()
    val legacyRefresh = mutableListOf<String>()
    val migratedState = if (canMigrateActive) {
      AgentNotifications.migrateLegacyUnifiedPushActivityState(context)
      if (legacyLiveUpdates && legacyEndpoint != null) {
        legacyRefresh.add(UNIFIED_PUSH_DEFAULT_INSTANCE)
      }
      val migratedPhase = when {
        legacyPhase in VALID_PHASES && legacyPhase != PHASE_DISABLED -> legacyPhase
        legacyEndpoint != null -> PHASE_READY
        else -> PHASE_REGISTERING
      }
      val reg = RegistrationRecord(
        environmentId = legacyEnvId!!,
        instanceId = UNIFIED_PUSH_DEFAULT_INSTANCE,
        deviceId = legacyDeviceId!!,
        phase = migratedPhase,
        endpoint = legacyEndpoint,
        secret = legacySecret,
        activitySubscriptionId = legacySubId,
        revision = legacyRevision.coerceAtLeast(1L),
        lastReceivedAt = legacyLastReceived,
        error = legacyError,
      )
      StateV2(
        enabled = true,
        liveUpdates = legacyLiveUpdates,
        distributor = legacyDistributor,
        scheme = legacyScheme,
        revision = legacyRevision.coerceAtLeast(1L),
        error = null,
        registrations = listOf(reg),
      )
    } else {
      if (legacyEnabled && legacyEnvId == null && (legacyEndpoint != null || legacySecret != null)) {
        pending.add(UNIFIED_PUSH_DEFAULT_INSTANCE)
      }
      StateV2(
        enabled = false,
        liveUpdates = legacyLiveUpdates,
        distributor = legacyDistributor,
        scheme = legacyScheme,
        revision = legacyRevision,
        error = legacyError,
        registrations = emptyList(),
      )
    }

    val committed = prefs.edit()
      .putString(STATE_V2, serializeStateV2(migratedState).toString())
      .putBoolean(V1_MIGRATED, true)
      .putString(PENDING_UNREGISTERS_V2, JSONArray(pending).toString())
      .putString(LEGACY_ACTIVITY_REFRESH_V2, JSONArray(legacyRefresh).toString())
      .commit()
    if (committed) {
      val cleanup = prefs.edit()
      LEGACY_KEYS.forEach { cleanup.remove(it) }
      cleanup.commit()
    }
    return LoadedState.Valid(migratedState)
  }

  private fun persistStateOnly(prefs: SharedPreferences, state: StateV2) {
    prefs.edit()
      .putString(STATE_V2, serializeStateV2(state).toString())
      .putBoolean(V1_MIGRATED, true)
      .commit()
  }

  private fun persistState(
    prefs: SharedPreferences,
    state: StateV2,
    pendingUnregisters: List<String>,
    legacyActivityRefresh: List<String>,
    pendingDistributorSave: String? = prefs.getString(PENDING_DISTRIBUTOR_SAVE_V2, null),
    pendingRegisters: List<String> = readStringList(prefs, PENDING_REGISTERS_V2),
  ) {
    val editor = prefs.edit()
      .putString(STATE_V2, serializeStateV2(state).toString())
      .putBoolean(V1_MIGRATED, true)
      .putString(PENDING_UNREGISTERS_V2, JSONArray(pendingUnregisters.distinct()).toString())
      .putString(LEGACY_ACTIVITY_REFRESH_V2, JSONArray(legacyActivityRefresh.distinct()).toString())
      .putString(PENDING_REGISTERS_V2, JSONArray(pendingRegisters.distinct()).toString())
    if (pendingDistributorSave.isNullOrBlank()) {
      editor.remove(PENDING_DISTRIBUTOR_SAVE_V2)
    } else {
      editor.putString(PENDING_DISTRIBUTOR_SAVE_V2, pendingDistributorSave)
    }
    editor.commit()
  }

  private fun serializeStateV2(state: StateV2): JSONObject = JSONObject()
    .put("version", 2)
    .put("enabled", state.enabled)
    .put("liveUpdates", state.liveUpdates)
    .put("distributor", state.distributor ?: JSONObject.NULL)
    .put("scheme", state.scheme)
    .put("revision", state.revision)
    .put("error", state.error ?: JSONObject.NULL)
    .put(
      "registrations",
      JSONArray().apply {
        for (reg in state.registrations) {
          put(
            JSONObject()
              .put("environmentId", reg.environmentId)
              .put("instanceId", reg.instanceId)
              .put("deviceId", reg.deviceId)
              .put("phase", reg.phase)
              .put("endpoint", reg.endpoint ?: JSONObject.NULL)
              .put("secret", reg.secret ?: JSONObject.NULL)
              .put("activitySubscriptionId", reg.activitySubscriptionId ?: JSONObject.NULL)
              .put("revision", reg.revision)
              .put("lastReceivedAt", reg.lastReceivedAt ?: JSONObject.NULL)
              .put("error", reg.error ?: JSONObject.NULL),
          )
        }
      },
    )

  private fun decodeStateV2(raw: String): LoadedState.Valid? {
    return try {
      val root = JSONObject(raw)
      if (!root.has("version") || root.get("version") != 2) return null
      val array = root.getJSONArray("registrations")
      val registrations = (0 until array.length()).map { index ->
        val item = array.getJSONObject(index)
        val phase = item.getString("phase")
        if (phase !in VALID_PHASES) return null
        val envId = item.getString("environmentId")
        val instanceId = item.getString("instanceId")
        val deviceId = item.getString("deviceId")
        if (envId.isBlank() || instanceId.isBlank() || deviceId.isBlank()) return null
        RegistrationRecord(
          environmentId = envId,
          instanceId = instanceId,
          deviceId = deviceId,
          phase = phase,
          endpoint = item.nullableString("endpoint"),
          secret = item.nullableString("secret"),
          activitySubscriptionId = item.nullableString("activitySubscriptionId"),
          revision = item.getLong("revision").coerceAtLeast(0L),
          lastReceivedAt = if (item.isNull("lastReceivedAt")) null else item.getLong("lastReceivedAt"),
          error = item.nullableString("error"),
        )
      }
      LoadedState.Valid(
        StateV2(
          enabled = root.getBoolean("enabled"),
          liveUpdates = root.getBoolean("liveUpdates"),
          distributor = root.nullableString("distributor"),
          scheme = root.getString("scheme"),
          revision = root.getLong("revision").coerceAtLeast(0L),
          error = root.nullableString("error"),
          registrations = registrations,
        ),
      )
    } catch (_: JSONException) {
      null
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  private fun encode(context: Context, state: StateV2): String {
    val prefs = preferences(context)
    val channelMuted = alertChannelMuted(context)
    val legacyRefresh = if (state.liveUpdates) {
      readStringList(prefs, LEGACY_ACTIVITY_REFRESH_V2).toSet()
    } else {
      emptySet()
    }
    return JSONObject()
      .put("version", 2)
      .put("enabled", state.enabled)
      .put("liveUpdates", state.liveUpdates)
      .put("distributor", state.distributor ?: JSONObject.NULL)
      .put("scheme", state.scheme)
      .put("revision", state.revision)
      .put("error", state.error ?: JSONObject.NULL)
      .put(
        "registrations",
        JSONArray().apply {
          for (reg in state.registrations) {
            val effectiveError = reg.error
              ?: if (state.enabled && reg.phase == PHASE_READY && channelMuted) ERROR_CHANNEL_BLOCKED else null
            put(
              JSONObject()
                .put("environmentId", reg.environmentId)
                .put("instanceId", reg.instanceId)
                .put("deviceId", reg.deviceId)
                .put("phase", reg.phase)
                .put("endpoint", reg.endpoint ?: JSONObject.NULL)
                .put("secret", reg.secret ?: JSONObject.NULL)
                .put("activitySubscriptionId", reg.activitySubscriptionId ?: JSONObject.NULL)
                .put("revision", reg.revision)
                .put("lastReceivedAt", reg.lastReceivedAt ?: JSONObject.NULL)
                .put("error", effectiveError ?: JSONObject.NULL)
                .apply {
                  if (reg.instanceId in legacyRefresh) put("needsActivityRefresh", true)
                },
            )
          }
        },
      )
      .toString()
  }

  private fun alertChannelMuted(context: Context): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      context.getSystemService(NotificationManager::class.java)
        .getNotificationChannel(AgentNotifications.ALERT_CHANNEL)?.importance ==
        NotificationManager.IMPORTANCE_NONE

  private fun unavailableSnapshotJson(): String = JSONObject()
    .put("version", 2)
    .put("enabled", false)
    .put("liveUpdates", false)
    .put("distributor", JSONObject.NULL)
    .put("scheme", "")
    .put("revision", 0)
    .put("error", ERROR_UNSUPPORTED)
    .put("registrations", JSONArray())
    .toString()

  private fun parseEnvironmentIds(raw: String): List<String>? {
    return try {
      val array = JSONArray(raw)
      val seen = linkedSetOf<String>()
      for (i in 0 until array.length()) {
        val value = array.get(i)
        if (value !is String) return null
        val trimmed = value.trim()
        if (trimmed.isNotEmpty()) seen.add(trimmed)
      }
      seen.toList()
    } catch (_: JSONException) {
      null
    }
  }

  private fun parseLabels(raw: String): Map<String, String>? = try {
    val obj = JSONObject(raw)
    val out = linkedMapOf<String, String>()
    for (key in obj.keys()) {
      val value = obj.get(key)
      if (value !is String) continue
      val clean = UnifiedPushAggregation.sanitizeServerLabel(value)
      if (key.isNotBlank() && clean.isNotEmpty()) out[key] = clean
    }
    out
  } catch (_: JSONException) {
    null
  }

  private fun readLabels(prefs: SharedPreferences): Map<String, String> =
    prefs.getString(ENVIRONMENT_LABELS_V2, null)?.let(::parseLabels).orEmpty()

  private fun readStringList(prefs: SharedPreferences, key: String): List<String> = try {
    val raw = prefs.getString(key, null) ?: return emptyList()
    val array = JSONArray(raw)
    (0 until array.length()).mapNotNull { array.optString(it).takeIf(String::isNotBlank) }
  } catch (_: JSONException) {
    emptyList()
  }

  private fun writeStringList(prefs: SharedPreferences, key: String, values: List<String>) {
    prefs.edit().putString(key, JSONArray(values.distinct()).toString()).commit()
  }

  private fun JSONObject.nullableString(key: String): String? =
    if (!has(key) || isNull(key)) null else getString(key).takeIf { it.isNotEmpty() }

  private fun notifyChanged() {
    listeners.forEach { listener ->
      try {
        listener()
      } catch (error: Exception) {
        Log.w(TAG, "UnifiedPush state listener failed", error)
      }
    }
  }

  private fun randomHex(bytes: Int): String = ByteArray(bytes)
    .also { SecureRandom().nextBytes(it) }
    .joinToString("") { "%02x".format(it) }
}
