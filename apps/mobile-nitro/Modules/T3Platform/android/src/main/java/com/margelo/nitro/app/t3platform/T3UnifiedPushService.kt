package com.margelo.nitro.app.t3platform

import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * Bound by the connector when a push arrives, also in a process it just created. Each callback
 * finishes natively: verification and the alert never wait for JS.
 */
class T3UnifiedPushService : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    T3UnifiedPush.onNewEndpoint(applicationContext, endpoint)
  }

  override fun onMessage(message: PushMessage, instance: String) {
    T3AgentNotifications.receiveUnifiedPush(applicationContext, message.content)
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    T3UnifiedPush.onRegistrationFailed(applicationContext)
  }

  override fun onUnregistered(instance: String) {
    T3UnifiedPush.onUnregistered(applicationContext)
  }

  override fun onTempUnavailable(instance: String) {
    T3UnifiedPush.onTempUnavailable(applicationContext)
  }
}
