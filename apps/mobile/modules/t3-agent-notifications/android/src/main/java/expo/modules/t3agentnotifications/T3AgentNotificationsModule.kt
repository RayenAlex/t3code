package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  // The event carries no state: it never holds the secret or endpoint, and JS re-reads on arrival.
  private val stateListener: () -> Unit = { sendEvent(T3UnifiedPush.STATE_CHANGED_EVENT) }

  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }

    Events(T3UnifiedPush.STATE_CHANGED_EVENT)

    OnStartObserving { T3UnifiedPush.addListener(stateListener) }

    OnStopObserving { T3UnifiedPush.removeListener(stateListener) }

    AsyncFunction("getUnifiedPushState") { T3UnifiedPush.snapshot(context()) }

    AsyncFunction("configureUnifiedPush") {
        scheme: String,
        enabled: Boolean,
        distributorPackage: String,
        environmentIdsJson: String
      ->
      T3UnifiedPush.configure(context(), scheme, enabled, distributorPackage, environmentIdsJson)
    }

    AsyncFunction("setUnifiedPushLiveUpdates") { enabled: Boolean ->
      T3UnifiedPush.setLiveUpdates(context(), enabled)
    }

    AsyncFunction("refreshUnifiedPush") { environmentId: String ->
      T3UnifiedPush.refresh(context(), environmentId)
    }

    AsyncFunction("setUnifiedPushEnvironmentLabels") { labelsJson: String ->
      T3UnifiedPush.setEnvironmentLabels(context(), labelsJson)
    }

    AsyncFunction("getUnifiedPushDistributors") { T3UnifiedPush.distributors(context()) }
  }

  // The application context outlives any Activity; the connector may deliver without one.
  private fun context(): Context =
    requireNotNull(appContext.reactContext) { "The React context is not available yet." }
      .applicationContext
}
