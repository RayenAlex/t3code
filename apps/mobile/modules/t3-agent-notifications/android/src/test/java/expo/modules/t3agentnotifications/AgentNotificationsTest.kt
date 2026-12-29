package expo.modules.t3agentnotifications

import android.app.Activity
import android.app.AlarmManager
import android.app.Application
import android.app.NotificationChannel
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs

abstract class AgentNotificationsFixture {
  protected lateinit var context: Application
  protected lateinit var manager: NotificationManager
  protected lateinit var lifecycle: LifecycleRegistry

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    lifecycle = ProcessLifecycleOwner.get().lifecycle as LifecycleRegistry
    lifecycle.currentState = Lifecycle.State.CREATED

    val launcher = ComponentName(context, Activity::class.java)
    shadowOf(context.packageManager).addActivityIfNotPresent(launcher)
    shadowOf(context.packageManager).addIntentFilterForActivity(
      launcher,
      IntentFilter(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_LAUNCHER)
      }
    )
    AgentNotifications.clear(context)
    AgentNotifications.clearUnifiedPushDeliveryState(context)
    context.getSharedPreferences("t3-unified-push", Context.MODE_PRIVATE).edit().clear().commit()
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.setThreadOnScreen("/threads/environment/thread")
  }

  protected fun update(alertId: String, active: Boolean) = mapOf(
    "device_id" to "device",
    "user_hash" to "60a4ea94a99303630c40fff23f4de5c06a8f978289a3889f31edfac3b89f85d7",
    "updated_at" to System.currentTimeMillis().toString(),
    "active" to active.toString(),
    "activity_title" to "1 active agent",
    "activity_body" to "Test thread · Working",
    "activity_path" to "/threads/environment/thread",
    "alert_id" to alertId,
    "alert_group" to "environment/thread",
    "alert_title" to "Test thread",
    "alert_body" to "Done: Test project",
    "alert_path" to "/threads/environment/thread",
  )
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsTest : AgentNotificationsFixture() {
  @Test
  fun alertHistoryEvictsOnlyTheOldestEntryAfterCapacity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    for (id in 0..64) AgentNotifications.receive(context, update("alert-$id", false))
    lifecycle.currentState = Lifecycle.State.CREATED
    for (id in 1..64) AgentNotifications.receive(context, update("alert-$id", false))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("alert-0", false))
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun alertsStackByThreadGroup() {
    AgentNotifications.receive(context, update("grouped", false))
    assertEquals("environment/thread", manager.activeNotifications.single().notification.group)
  }

  @Test
  fun missingLauncherDoesNotDiscardTheAlert() {
    shadowOf(context.packageManager).removeActivity(ComponentName(context, Activity::class.java))
    AgentNotifications.receive(context, update("no-launcher", false))
    assertEquals(
      "Test thread",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun foregroundAlertsForThreadsThatAreNotOnScreen() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.setThreadOnScreen("/threads/environment/other")
    AgentNotifications.receive(context, update("elsewhere", false))
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun foregroundSuppressesAlertsWhileOngoingActivityStillUpdatesAndClears() {
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(context, update("attention", true))

    val ongoing = manager.activeNotifications.single()
    assertEquals("t3-agent-activity", ongoing.tag)
    assertEquals("1 active agent", ongoing.notification.extras.getString(Notification.EXTRA_TITLE))
    assertTrue(ongoing.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)

    AgentNotifications.receive(context, update("completion", false))

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun retryOfForegroundSuppressedAlertDoesNotAppearAfterBackgrounding() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val suppressed = update("foreground-completion", false)
    AgentNotifications.receive(context, suppressed)
    lifecycle.currentState = Lifecycle.State.CREATED

    AgentNotifications.receive(context, suppressed)

    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receive(context, update("later-background-completion", false))

    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun returningToForegroundSuppressesNewAlertsWithoutRemovingPreviousOnes() {
    AgentNotifications.receive(context, update("background-completion", false))
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(
      context,
      update("foreground-completion", false) + ("alert_body" to "Suppressed in foreground")
    )

    val alert = manager.activeNotifications.single().notification
    val text = alert.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    assertEquals("Done: Test project", text)
  }

  @Test
  fun repeatedThreadAlertsReplaceOneNotificationAndClear() {
    val earlier = (System.currentTimeMillis() - 1000).toString()
    val late = mapOf("alert_body" to "Late", "updated_at" to earlier)
    AgentNotifications.receive(context, update("first", false))
    AgentNotifications.receive(context, update("second", false) + ("alert_body" to "Failed"))
    AgentNotifications.receive(context, update("late", false) + late)

    val alert = manager.activeNotifications.single()
    val text = alert.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    assertEquals("Failed", text)
    manager.cancel(alert.tag, alert.id)
    AgentNotifications.receive(context, update("late-after-swipe", false) + late)
    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.clear(context)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun groupedAlertDisplaysEveryThreadAndRetriesStaySilent() {
    val titles = (1..5).map { "Thread $it " + "x".repeat(111) }.joinToString(", ")
    // The relay omits alert_group when one alert covers several threads.
    val grouped = update("group-completion", false) - "alert_group" + mapOf(
      "alert_title" to "5 agents finished",
      "alert_body" to titles,
      "alert_path" to "/",
    )

    AgentNotifications.receive(context, grouped)
    AgentNotifications.receive(
      context,
      grouped + ("alert_body" to "A retry must not replace this alert")
    )

    val alert = manager.activeNotifications.single()
    assertEquals("5 agents finished", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(titles, alert.notification.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals("t3code-dev://", shadowOf(alert.notification.contentIntent).savedIntent.dataString)
  }

  @Test
  fun foregroundGroupForOtherThreadsAlertsOnceAcrossBackgroundRetry() {
    val grouped = update("group-attention", true) - "alert_group" + mapOf(
      "alert_title" to "2 agents need attention",
      "alert_body" to "First thread, Second thread",
      "alert_path" to "/",
    )
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, grouped)
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
    lifecycle.currentState = Lifecycle.State.CREATED
    AgentNotifications.receive(context, grouped)

    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
  }

  @Test
  fun reopeningSameAccountPreservesCardsDeduplicationAndDismissal() {
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    assertEquals(2, manager.activeNotifications.size)
    AgentNotifications.dismiss(context)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, message)
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun changingAccountOrDeviceClearsOldCardsAndRejectsOldPushes() {
    AgentNotifications.receive(context, update("attention", true))
    AgentNotifications.configure(context, "device", "different-user", "t3code-dev", true)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.configure(context, "different-device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.clear(context)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun expandedActivityShowsFiveRowsAndUsesThePriorityThreadRoute() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val lines =
      listOf(
        "Approval: First · Project",
        "Input: Second · Project",
        "Failed: Third · Project",
        "Working: Fourth · Project",
        "Done: Fifth · Project"
      )
    AgentNotifications.receive(
      context,
      update("attention", true) +
        lines.mapIndexed { index, line -> "activity_line_$index" to line }.toMap()
    )
    val card = manager.activeNotifications.single().notification
    assertEquals(lines.joinToString("\n"), card.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals(
      "t3code-dev://threads/environment/thread",
      shadowOf(card.contentIntent).savedIntent.dataString
    )
  }

  @Test
  fun quietWorkUsesAbsoluteRelayLifetimeInsteadOfTenMinuteRemoval() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 2 * 60 * 60 * 1000L
    AgentNotifications.receive(
      context,
      update("work", true) + ("activity_expires_at" to expiresAt.toString())
    )
    val card = manager.activeNotifications.single().notification
    assertTimeout(card, 119 * 60 * 1000L..120 * 60 * 1000L)
  }

  @Test
  fun finishedCardIsRetainedSilentlyAndExpiresAtTheOriginalDeadline() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 15 * 60 * 1000L
    val finished = update("finished", false) + mapOf(
      "activity_title" to "Agent work failed",
      "activity_body" to "Failed: Test thread · Project",
      "activity_expires_at" to expiresAt.toString(),
    )
    AgentNotifications.receive(context, finished)
    val card = manager.activeNotifications.single().notification
    assertEquals("Agent work failed", card.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(Build.VERSION.SDK_INT >= 36, card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTimeout(card, 1..15 * 60 * 1000L)
    AgentNotifications.receive(
      context,
      finished + ("activity_expires_at" to (System.currentTimeMillis() - 1).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun dismissalIncludesFinishedReplaysAndANewRunRearmsTheCard() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context)
    val finished =
      update("finished", false) +
        ("activity_expires_at" to (System.currentTimeMillis() + 900000).toString())
    AgentNotifications.receive(context, finished)
    AgentNotifications.receive(context, finished)
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("new-work", true))
    assertEquals("t3-agent-activity", manager.activeNotifications.single().tag)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun severalThreadsListEveryRowWithItsStatusAndActionsFollowThePriorityThread() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val title = "A long thread title that should wrap rather than disappear"
    val data = update("attention", true) + mapOf(
      "activity_line_0" to "Approval	$title	Project",
      "activity_line_1" to "Working	Another thread	Other project",
      "activity_phase" to "waiting_for_approval",
      "activity_active_count" to "8",
      "activity_attention_count" to "1",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("1 needs you", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("8 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Approval $title · Project\nWorking Another thread · Other project",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(
      "Approval $title · Project",
      card.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertEquals(listOf("Approve", "Dismiss"), card.actions.map { it.title.toString() })
    assertEquals(
      "t3code-dev://threads/environment/thread",
      shadowOf(card.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Approve", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_phase" to "waiting_for_input",
        "activity_attention_count" to "2",
        "activity_path" to "/threads/another-environment/another-thread",
      )
    )
    val next = manager.activeNotifications.single().notification
    assertEquals("2 need you", next.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", next.actions[0].title.toString())
    assertEquals(
      "t3code-dev://threads/another-environment/another-thread",
      shadowOf(next.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Answer", next.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
  }

  @Test
  fun waitingCardsIgnoreMutableThreadTimestampsEvenAfterRename() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val now = System.currentTimeMillis()
    for (phase in listOf("waiting_for_approval", "waiting_for_input")) {
      val status = if (phase == "waiting_for_approval") "Approval" else "Input"
      for ((title, updatedAt) in listOf("Original" to now - 1200000L, "Renamed" to now)) {
        AgentNotifications.receive(
          context,
          update("waiting", true) + mapOf(
            "activity_line_0" to "$status\t$title\tProject",
            "activity_phase" to phase,
            "activity_since" to updatedAt.toString()
          )
        )
        val card = manager.activeNotifications.single().notification
        assertEquals(title, card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
      }
    }
  }

  @Test
  fun aSingleThreadUsesItsTitleAndNeverShowsAProgressBar() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("work", true) + mapOf(
      "activity_line_0" to "Working	Update dashboard	Project",
      "activity_phase" to "running",
    )
    AgentNotifications.receive(context, data)
    val working = manager.activeNotifications.single().notification
    assertEquals(
      "Update dashboard",
      working.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals(
      "Working Project",
      working.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(null, working.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals("Working", working.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertFalse(working.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
    for (phase in listOf(
      "waiting_for_approval",
      "waiting_for_input",
      "stale",
      "failed",
      "completed"
    )) {
      val active = phase != "failed" && phase != "completed"
      AgentNotifications.receive(
        context,
        data + mapOf(
          "activity_phase" to phase,
          "active" to active.toString(),
          "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
        )
      )
      val card = manager.activeNotifications.single().notification
      assertEquals(
        "android.app.Notification\$BigTextStyle",
        card.extras.getString(Notification.EXTRA_TEMPLATE)
      )
      assertEquals(
        active || Build.VERSION.SDK_INT >= 36,
        NotificationCompat.isRequestPromotedOngoing(card)
      )
      if (!active) {
        assertEquals(
          if (Build.VERSION.SDK_INT < 36) {
            null
          } else if (phase == "failed") {
            "Failed"
          } else {
            "Done"
          },
          card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
        )
        assertEquals(if (Build.VERSION.SDK_INT >= 36) 1 else 0, card.actions?.size ?: 0)
      }
    }
  }

  @Test
  fun olderRelayRowsStillSelectTheNativeStateAndAction() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(
      context,
      update("input", true) + mapOf(
        "activity_line_0" to "Input	Choose an icon	Project",
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Choose an icon", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", card.actions.first().title.toString())
    assertEquals(2, card.actions.size)
    assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
  }

  @Test
  fun multipleAgentsUseTheChipCountAndFinishedThreadsRemainInTheSummary() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("multiple", true) + mapOf(
      "activity_line_0" to "Working	Build feature	Project",
      "activity_line_1" to "Done	Write tests	Project",
      "activity_phase" to "running",
      "activity_active_count" to "2",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("2 live", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertEquals("2 working", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Project · 2 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Working Build feature\nDone Write tests",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    AgentNotifications.receive(context, data + ("activity_active_count" to "15"))
    assertEquals(
      "9+ live",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_line_0" to "Failed	Build feature	Project",
        "activity_phase" to "failed",
        "activity_active_count" to "0",
        "active" to "false",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
      )
    )
    val finished = manager.activeNotifications.single().notification
    assertEquals(
      "Finished, 1 failed",
      finished.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals("Project · 2 threads", finished.extras.getString(Notification.EXTRA_SUB_TEXT))
  }

  private fun assertTimeout(card: Notification, expected: LongRange) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      assertTrue(card.timeoutAfter in expected)
      assertTrue(
        shadowOf(context.getSystemService(AlarmManager::class.java)).scheduledAlarms.isEmpty()
      )
    } else {
      val alarm = shadowOf(
        context.getSystemService(AlarmManager::class.java)
      ).scheduledAlarms.single()
      assertTrue(alarm.triggerAtTime - System.currentTimeMillis() in expected)
      assertEquals(AlarmManager.RTC_WAKEUP, alarm.type)
    }
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryRemovesOnlyTheCardAndCannotRemoveANewerRun() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    val expiresAt = System.currentTimeMillis() + 900000
    AgentNotifications.receive(
      context,
      update("done", false) + ("activity_expires_at" to expiresAt.toString())
    )
    val oldExpiry = alarms.scheduledAlarms.single().operation!!
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    val receiver = AgentActivityExpiryReceiver()
    receiver.onReceive(context, shadowOf(oldExpiry).savedIntent)
    AgentNotifications.expire(context, expiresAt + 60_000)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.expire(context, expiresAt + 2 * 60 * 60 * 1000L)
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    assertTrue(alarms.scheduledAlarms.isEmpty())
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryIsCancelledOnDismissDisableAndSignOut() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("work", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.clear(context)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun alertsAndActivityUseVersionAppropriatePriorityAndPromotion() {
    AgentNotifications.receive(context, update("work", true))
    val alerts = manager.activeNotifications.filter { it.tag.startsWith("t3-agent-alert") }
    val alert = alerts.single().notification
    val card = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      assertEquals(Notification.PRIORITY_HIGH, alert.priority)
      assertTrue(alert.defaults and Notification.DEFAULT_SOUND != 0)
      assertEquals(Notification.PRIORITY_LOW, card.priority)
      assertEquals(0, card.defaults)
    } else {
      assertEquals(
        NotificationManager.IMPORTANCE_HIGH,
        manager.getNotificationChannel(alert.channelId).importance
      )
      assertEquals(
        NotificationManager.IMPORTANCE_LOW,
        manager.getNotificationChannel(card.channelId).importance
      )
    }
    assertTrue(NotificationCompat.isRequestPromotedOngoing(card))
    assertFalse(NotificationCompat.isRequestPromotedOngoing(alert))
    // Robolectric's API 36 image predates the shipped Live Update rules;
    // its hasPromotableCharacteristics() incorrectly requires colorization.
    assertFalse(card.extras.getBoolean(NotificationCompat.EXTRA_COLORIZED))
    assertTrue(card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertEquals(Notification.VISIBILITY_PRIVATE, card.visibility)
  }

  @Test
  fun liveUpdateChipChangesWithActivityAndShowsDoneOnCompletion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    assertEquals(
      "Active",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(context, update("input", true) + ("activity_chip" to "Review"))
    val activeCard = manager.activeNotifications.single().notification
    assertEquals(
      "Review",
      activeCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertTrue(NotificationCompat.isRequestPromotedOngoing(activeCard))

    AgentNotifications.receive(
      context,
      update("done", false) + mapOf(
        "activity_chip" to "Review",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString()
      )
    )
    val finishedCard = manager.activeNotifications.single().notification
    val promoted = Build.VERSION.SDK_INT >= 36
    assertEquals(
      if (promoted) "Done" else null,
      finishedCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertEquals(promoted, NotificationCompat.isRequestPromotedOngoing(finishedCard))
    assertEquals(promoted, finishedCard.flags and Notification.FLAG_ONGOING_EVENT != 0)
  }

  @Test
  fun blankTitleCannotMakeAnActivityIneligibleForPromotion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true) + ("activity_title" to "  "))
    assertEquals(
      "Agent activity",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun expiredMalformedAndFutureMessagesCannotDisplayOrPoisonLaterUpdates() {
    val invalid = update("invalid", true)
    AgentNotifications.receive(context, invalid - "updated_at")
    AgentNotifications.receive(context, invalid + ("updated_at" to "invalid"))
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() - 600001).toString())
    )
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() + 3600000).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("valid", true))
    assertEquals(2, manager.activeNotifications.size)
  }

  @Test
  fun deniedPermissionDoesNotConsumeAnAlertBeforeTheUserAllowsNotifications() {
    shadowOf(manager).setNotificationsEnabled(false)
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    assertTrue(manager.activeNotifications.isEmpty())
    shadowOf(manager).setNotificationsEnabled(true)
    AgentNotifications.receive(context, message)
    assertEquals(2, manager.activeNotifications.size)
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 33, 36], manifest = Config.NONE)
class AgentNotificationChannelsTest {
  @Test
  fun mutedAlertChannelKeepsTheSameActivityThroughCompletionUntilDismissedOrExpired() {
    val context = RuntimeEnvironment.getApplication()
    val manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    AgentNotifications.clear(context)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    val running = mapOf(
      "device_id" to "device",
      "user_hash" to "60a4ea94a99303630c40fff23f4de5c06a8f978289a3889f31edfac3b89f85d7",
      "updated_at" to System.currentTimeMillis().toString(),
      "active" to "true",
      "activity_title" to "Agent activity"
    )
    manager.createNotificationChannel(
      NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_NONE)
    )
    AgentNotifications.receive(context, running)
    val initialCard = manager.activeNotifications.single()
    assertEquals("t3-agent-activity", initialCard.tag)

    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(
      context,
      running + mapOf(
        "activity_phase" to "waiting_for_approval",
        "activity_attention_count" to "1"
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Approve", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    val finished = running + mapOf(
      "active" to "false",
      "activity_phase" to "completed",
      "activity_line_0" to "Done\tTest thread\tTest project",
      "activity_expires_at" to (System.currentTimeMillis() + 900000).toString()
    )
    AgentNotifications.receive(context, finished)
    AgentNotifications.receive(context, finished)
    val completedCard = manager.activeNotifications.single()
    assertEquals(initialCard.id, completedCard.id)
    assertEquals(initialCard.tag, completedCard.tag)
    assertEquals("agent-activity", completedCard.notification.channelId)
    assertEquals(
      "Test thread",
      completedCard.notification.extras.getString(Notification.EXTRA_TITLE)
    )
    assertEquals(
      "Done Test project",
      completedCard.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    val promoted = Build.VERSION.SDK_INT >= 36
    assertEquals(promoted, NotificationCompat.isRequestPromotedOngoing(completedCard.notification))
    assertEquals(
      promoted,
      completedCard.notification.flags and Notification.FLAG_ONGOING_EVENT != 0
    )
    assertEquals(
      if (promoted) "Done" else null,
      completedCard.notification.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )

    if (promoted) {
      val dismiss = completedCard.notification.actions.single()
      assertEquals("Dismiss", dismiss.title.toString())
      AgentActivityDismissReceiver().onReceive(context, shadowOf(dismiss.actionIntent).savedIntent)
    } else {
      AgentNotifications.dismiss(context)
    }
    AgentNotifications.receive(context, finished)
    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receive(context, running)
    assertEquals("t3-agent-activity", manager.activeNotifications.single().tag)
    AgentNotifications.receive(
      context,
      finished + ("activity_expires_at" to (System.currentTimeMillis() - 1).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsCompletionTest : AgentNotificationsFixture() {
  private fun finished(alertId: String, expiresAt: Long) = update(alertId, false) + mapOf(
    "activity_line_0" to "Done\tTest thread\tTest project",
    "activity_phase" to "completed",
    "activity_expires_at" to expiresAt.toString(),
  )

  @Test
  fun backgroundCompletionAlertsAndClearsOngoingActivity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("running", true))
    lifecycle.currentState = Lifecycle.State.CREATED

    val expiresAt = System.currentTimeMillis() + 900000
    val completion = finished("completion", expiresAt)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion.filterKeys { !it.startsWith("alert_") })

    val alert = manager.activeNotifications.single()
    assertTrue(alert.tag.startsWith("t3-agent-alert"))
    assertEquals("Test thread", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertFalse(alert.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })

    // An alert for another thread, or a card that also lists another result, stays.
    AgentNotifications.receive(
      context,
      finished("other-thread", expiresAt + 60000) + ("alert_path" to "/threads/other/thread")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.receive(
      context,
      finished("with-muted-result", expiresAt + 120000) +
        ("activity_line_1" to "Done\tMuted thread\tOther project")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
  }

  @Test
  @Config(sdk = [26, 33, 36])
  fun blockedAlertChannelKeepsTheFinishedCard() {
    manager.getNotificationChannel("agent-alerts").importance = NotificationManager.IMPORTANCE_NONE
    AgentNotifications.receive(
      context,
      finished("completion", System.currentTimeMillis() + 900000)
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
  }

  @Test
  fun reorderedActivityDoesNotEraseNewerCardOrDropAnIndependentAlert() {
    val now = System.currentTimeMillis()
    AgentNotifications.receive(context, update("new", true) + ("updated_at" to now.toString()))
    AgentNotifications.receive(
      context,
      finished("older-alert", now + 900000) + ("updated_at" to (now - 1000).toString())
    )
    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    // A newer replay of a finish can show its card before the original alert lands.
    val finish = finished("finish", now + 960000)
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 2000).toString())
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.receive(
      context,
      finish + mapOf("updated_at" to (now + 1000).toString(), "alert_body" to "Finished")
    )
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    val alert = manager.activeNotifications.single().notification
    assertEquals("Finished", alert.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    AgentNotifications.receive(
      context,
      finished("previous-run", now + 900000) + ("updated_at" to now.toString())
    )
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 3000).toString())
    )
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    shadowOf(manager).setNotificationsEnabled(false)
    AgentNotifications.receive(context, update("revoked-permission", true))
    assertEquals(1, manager.activeNotifications.size)
  }
}

private class FakeUnifiedPushConnector : UnifiedPushConnector {
  var installed = listOf("io.heckel.ntfy", "com.other.push")
  var failRegistration = false
  val calls = mutableListOf<String>()

  override fun distributors(context: Context): List<String> = installed

  override fun saveDistributor(context: Context, distributor: String) {
    calls += "save:$distributor"
  }

  override fun register(context: Context, instance: String) {
    calls += "register:$instance"
    if (failRegistration) throw IllegalStateException("distributor gone")
  }

  override fun unregister(context: Context, instance: String) {
    calls += "unregister:$instance"
  }
}

// Signed by the server's `signUnifiedPushPayload`; the same bytes must verify here.
// Short segments: a long literal does not survive every editor and relay intact.
private val SERVER_TEST_SECRET = "0123456789abcdef".repeat(4)
private val SERVER_TEST_PAYLOAD = listOf(
  "eyJ0M19raW5kIjoiYWdlbnRfYWN0aXZpdHkiLCJkZXZpY2VfaWQiOiIwMTIz",
  "NDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsImVudmlyb25tZW50X2lk",
  "IjoiZW52LXRlc3QtMSIsImFsZXJ0X2lkIjoiMDEyMzQ1Njc4OWFiY2RlZjAx",
  "MjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2Rl",
  "ZiIsImFsZXJ0X2dyb3VwIjoiZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1",
  "NDMyMTBmZWRjYmE5ODc2NTQzMjEwZmVkY2JhOTg3NjU0MzIxMCIsImFsZXJ0",
  "X3RpdGxlIjoi5Lu75Yqh5bey5a6M5oiQIiwiYWxlcnRfYm9keSI6Iumhueeb",
  "rkEgwrcg5rWL6K-V5Lya6K-dIiwiYWxlcnRfcGF0aCI6Ii90aHJlYWRzL2Vu",
  "di10ZXN0LTEvdGhyZWFkLTEyMyIsInVwZGF0ZWRfYXQiOiIxNzk4Mzg3MjAw",
  "MDAwIn0"
).joinToString("")
private val SERVER_TEST_SIGNATURE = listOf(
  "3860f6a5",
  "39a4dc86",
  "cfc5aea7",
  "d480d767",
  "020554c7",
  "819a2fc5",
  "3440f647",
  "3d74e13e"
).joinToString("")

class UnifiedPushSignatureTest {
  private val identity = T3UnifiedPush.Identity(
    instanceId = "default",
    secret = "a".repeat(64),
    deviceId = "b".repeat(32),
    environmentId = "env-test-1",
    scheme = "t3code"
  )

  @Test
  fun verifiesTheServersSignatureOverTheSameBytes() {
    assertTrue(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD, SERVER_TEST_SIGNATURE, SERVER_TEST_SECRET))
    assertFalse(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD + "x", SERVER_TEST_SIGNATURE, SERVER_TEST_SECRET))
    assertFalse(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD, SERVER_TEST_SIGNATURE, "0".repeat(64)))
    assertFalse(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD, SERVER_TEST_SIGNATURE.uppercase(), SERVER_TEST_SECRET))
    assertFalse(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD, SERVER_TEST_SIGNATURE.dropLast(1), SERVER_TEST_SECRET))
    assertFalse(AgentNotifications.verifySignature(SERVER_TEST_PAYLOAD, SERVER_TEST_SIGNATURE, "f".repeat(63)))
  }

  @Test
  fun opensOnlyThisEnvironmentsThreadPath() {
    assertTrue(AgentNotifications.hasValidAlertPath("/threads/env-test-1/thread-1", "env-test-1", false))
    assertTrue(AgentNotifications.hasValidAlertPath("/threads/env%2Dtest%2D1/thread%201", "env-test-1", false))
    for (path in listOf(
      "/threads/other-env/thread-1",
      "/threads/env-test-1",
      "/threads/env-test-1/thread-1/extra",
      "/threads/env-test-1/",
      "/threads//thread-1",
      "threads/env-test-1/thread-1",
      "https://evil",
      "/threads/env-test-1/thread-1?x=1",
      "/threads/env-test-1/thread-1#f",
      "/threads/env-test-1/thread\u00011",
      "/",
      "",
    )) {
      assertFalse(path, AgentNotifications.hasValidAlertPath(path, "env-test-1", false))
    }
    assertTrue(AgentNotifications.hasValidAlertPath("/", "env-test-1", true))
    assertFalse(AgentNotifications.hasValidAlertPath("/threads/env-test-1/thread-1", "env-test-1", true))
    assertFalse(AgentNotifications.hasValidAlertPath(null, "env-test-1", false))
  }

  @Test
  fun rejectsIdentifiersThatWouldCorruptTheAlertHistory() {
    fun acceptable(alertId: String, group: String? = null) = AgentNotifications.isAcceptableUnifiedPushAlert(
      mapOf(
        "t3_kind" to "agent_activity",
        "device_id" to identity.deviceId,
        "environment_id" to identity.environmentId,
        "alert_id" to alertId,
        "alert_title" to "Done",
        "alert_body" to "Project · Thread",
        "alert_path" to "/threads/env-test-1/thread-1",
        "updated_at" to System.currentTimeMillis().toString(),
      ) + (group?.let { mapOf("alert_group" to it) } ?: emptyMap()),
      identity,
    )
    assertTrue(acceptable("a".repeat(128), "g".repeat(128)))
    for (alertId in listOf("", "a".repeat(129), "line\nbreak", "tab\tid", "del\u007fid")) {
      assertFalse(alertId, acceptable(alertId))
    }
    assertFalse(acceptable("alert", "group\nbreak"))
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class UnifiedPushNotificationsTest : AgentNotificationsFixture() {
  private lateinit var connector: FakeUnifiedPushConnector
  private val endpoint = PushEndpoint("https://ntfy.example.test/t3-device", null, false)

  @Before
  fun setUpUnifiedPush() {
    connector = FakeUnifiedPushConnector()
    T3UnifiedPush.connector = connector
    unifiedPushPrefs().edit().clear().commit()
  }

  @After
  fun tearDownUnifiedPush() {
    T3UnifiedPush.connector = SdkUnifiedPushConnector
  }

  private fun unifiedPushPrefs() =
    context.getSharedPreferences("t3-unified-push", Context.MODE_PRIVATE)

  private fun state() = JSONObject(T3UnifiedPush.snapshot(context))

  private fun firstReg(): JSONObject = state().getJSONArray("registrations").getJSONObject(0)

  private fun alerts() = manager.activeNotifications.filter {
    it.tag.startsWith("t3-agent-alert") || it.tag.startsWith("t3-up-agent-alert")
  }

  private fun enable(environmentId: String = "environment", distributor: String = "") {
    T3UnifiedPush.configure(
      context,
      "t3code-dev",
      true,
      distributor,
      org.json.JSONArray(listOf(environmentId)).toString(),
    )
  }

  private fun disable() {
    T3UnifiedPush.configure(context, "t3code-dev", false, "", "[]")
  }

  private fun register(): T3UnifiedPush.Identity {
    enable("environment", "")
    val instanceId = firstReg().getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, endpoint, instanceId)
    return T3UnifiedPush.identity(context, instanceId)!!
  }

  private fun hexBytes(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  private fun signedRaw(identity: T3UnifiedPush.Identity, inner: String, signature: String? = null, up: String = "1"): ByteArray {
    val payload = Base64.encodeToString(
      inner.toByteArray(Charsets.UTF_8),
      Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
    )
    val mac = Mac.getInstance("HmacSHA256").apply {
      init(SecretKeySpec(hexBytes(identity.secret), "HmacSHA256"))
    }
    val computed = mac.doFinal("t3-up-v1.$payload".toByteArray(Charsets.US_ASCII))
      .joinToString("") { "%02x".format(it) }
    return JSONObject().put("up", up).put("payload", payload).put("signature", signature ?: computed)
      .toString().toByteArray(Charsets.UTF_8)
  }

  private fun alert(
    identity: T3UnifiedPush.Identity,
    alertId: String,
    updatedAt: Long = System.currentTimeMillis(),
    changes: Map<String, String> = emptyMap()
  ): Map<String, String> = (mapOf(
    "t3_kind" to "agent_activity",
    "device_id" to identity.deviceId,
    "environment_id" to identity.environmentId,
    "alert_id" to alertId,
    "alert_group" to "${identity.environmentId}/thread",
    "alert_title" to "Test thread",
    "alert_body" to "Done: Test project",
    "alert_path" to "/threads/${identity.environmentId}/thread",
    "updated_at" to updatedAt.toString(),
  ) + changes)

  private fun signed(
    identity: T3UnifiedPush.Identity,
    alertId: String,
    updatedAt: Long = System.currentTimeMillis(),
    changes: Map<String, String> = emptyMap()
  ) = signedRaw(identity, JSONObject(alert(identity, alertId, updatedAt, changes)).toString())

  @Test
  fun receivesSignedUnifiedPushWithoutClerk() {
    val identity = register()
    val delivered = signed(identity, "signed-alert")

    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)

    val notification = alerts().single().notification
    assertEquals("Test thread", notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals("Done: Test project", notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    val receivedAt = firstReg().getLong("lastReceivedAt")
    assertTrue(abs(receivedAt - System.currentTimeMillis()) < 60_000)
    assertEquals(2L, firstReg().getLong("revision"))
  }

  @Test
  fun rejectsUnifiedPushWhenDisabled() {
    val identity = register()
    val delivered = signed(identity, "late-alert")
    disable()

    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)

    assertTrue(manager.activeNotifications.isEmpty())
    assertNull(T3UnifiedPush.identity(context, identity.instanceId))
    assertEquals(
      listOf("save:io.heckel.ntfy", "register:${identity.instanceId}", "unregister:${identity.instanceId}"),
      connector.calls,
    )
  }

  @Test
  fun rejectsMissingOrIncorrectSignature() {
    val identity = register()

    AgentNotifications.receiveUnifiedPush(
      context,
      signedRaw(identity, JSONObject(alert(identity, "wrong")).toString(), signature = "0".repeat(64)),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      JSONObject().put("up", "1").put("payload", JSONObject(alert(identity, "absent")).toString())
        .toString().toByteArray(Charsets.UTF_8),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      signedRaw(identity, JSONObject(alert(identity, "not-up")).toString(), up = "0"),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(context, signedRaw(identity, ""), identity.instanceId)

    assertTrue(manager.activeNotifications.isEmpty())
    assertTrue(firstReg().isNull("lastReceivedAt"))
  }

  @Test
  fun rejectsWrongDeviceAndEnvironment() {
    val identity = register()
    for (changes in listOf(
      mapOf("device_id" to "0".repeat(32)),
      mapOf("environment_id" to "other-environment"),
      mapOf("t3_kind" to "other"),
    )) {
      AgentNotifications.receiveUnifiedPush(
        context,
        signed(identity, "misaddressed", changes = changes),
        identity.instanceId,
      )
    }

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun rejectsStaleAndFutureMessages() {
    val identity = register()
    val now = System.currentTimeMillis()
    for (updatedAt in listOf(now - 3_600_000L, now + 3_600_000L)) {
      AgentNotifications.receiveUnifiedPush(context, signed(identity, "out-of-window", updatedAt), identity.instanceId)
    }
    AgentNotifications.receiveUnifiedPush(
      context,
      signedRaw(identity, JSONObject(alert(identity, "not-a-number")).put("updated_at", "soon").toString()),
      identity.instanceId,
    )

    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receiveUnifiedPush(context, signed(identity, "in-window", now - 300_000L), identity.instanceId)
    assertEquals(1, alerts().size)
  }

  @Test
  fun rejectsMalformedJsonAndOversizedMessages() {
    val identity = register()
    val numericTimestamp = JSONObject(alert(identity, "numeric")).put("updated_at", 123).toString()
    val deliveries = listOf(
      signedRaw(identity, numericTimestamp),
      signedRaw(identity, JSONObject(alert(identity, "line\nbreak")).toString()),
      signedRaw(identity, JSONObject(alert(identity, "x".repeat(129))).toString()),
      signedRaw(identity, JSONObject(alert(identity, "other-thread", changes = mapOf("alert_path" to "/threads/other-env/thread-1"))).toString()),
      signedRaw(identity, JSONObject(alert(identity, "evil", changes = mapOf("alert_path" to "https://evil"))).toString()),
      signedRaw(identity, JSONObject(alert(identity, "blank-title", changes = mapOf("alert_title" to ""))).toString()),
      signedRaw(identity, JSONObject(alert(identity, "blank-body", changes = mapOf("alert_body" to ""))).toString()),
      signedRaw(identity, JSONObject(alert(identity, "long-title", changes = mapOf("alert_title" to "t".repeat(121)))).toString()),
      signedRaw(identity, "{not json"),
      "not json".toByteArray(),
      ByteArray(0),
      ByteArray(4097) { 'x'.code.toByte() },
    )

    for (delivery in deliveries) AgentNotifications.receiveUnifiedPush(context, delivery, identity.instanceId)

    assertTrue(manager.activeNotifications.isEmpty())
    assertTrue(firstReg().isNull("lastReceivedAt"))
  }

  @Test
  fun suppressesDuplicateAlertIds() {
    val identity = register()
    val delivered = signed(identity, "once")

    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)
    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)
    AgentNotifications.receiveUnifiedPush(
      context,
      signed(identity, "next", changes = mapOf("alert_body" to "Failed")),
      identity.instanceId,
    )

    assertEquals(1, alerts().size)
    assertEquals("Failed", alerts().single().notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
  }

  @Test
  fun suppressesForegroundThreadAndConsumesTheId() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val identity = register()
    val delivered = signed(identity, "foreground")

    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)
    assertTrue(manager.activeNotifications.isEmpty())

    lifecycle.currentState = Lifecycle.State.CREATED
    AgentNotifications.receiveUnifiedPush(context, delivered, identity.instanceId)
    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receiveUnifiedPush(context, signed(identity, "background"), identity.instanceId)
    assertEquals(1, alerts().size)
  }

  @Test
  fun opensThreadDeepLinkWithConfiguredScheme() {
    val identity = register()

    AgentNotifications.receiveUnifiedPush(context, signed(identity, "open-me"), identity.instanceId)

    assertEquals(
      "t3code-dev://threads/environment/thread",
      shadowOf(alerts().single().notification.contentIntent).savedIntent.dataString
    )
  }

  @Test
  fun doesNotCancelExistingOngoingActivity() {
    AgentNotifications.receive(context, update("work", true))
    val card = manager.activeNotifications.single { it.tag == "t3-agent-activity" }
    val identity = register()

    AgentNotifications.receiveUnifiedPush(context, signed(identity, "beside-card"), identity.instanceId)

    assertEquals(card.tag, manager.activeNotifications.single { it.tag == "t3-agent-activity" }.tag)
    assertEquals(1, alerts().count { it.tag.startsWith("t3-agent-alert") })
    assertEquals(1, alerts().count { it.tag.startsWith("t3-up-agent-alert") })
  }

  @Test
  fun doesNotAdvanceExistingActivityTimestamp() {
    val startedAt = System.currentTimeMillis() - 5_000
    AgentNotifications.receive(context, update("work", true) + ("updated_at" to startedAt.toString()))
    val store = context.getSharedPreferences("t3-agent-notifications", Context.MODE_PRIVATE)
    assertEquals(startedAt, store.getLong("lastUpdate", 0))
    val identity = register()

    AgentNotifications.receiveUnifiedPush(context, signed(identity, "later-alert"), identity.instanceId)

    assertEquals(startedAt, store.getLong("lastUpdate", 0))
    assertTrue(manager.activeNotifications.any { it.tag == "t3-agent-activity" })
  }

  @Test
  fun survivesClerkNotificationClear() {
    val identity = register()

    AgentNotifications.clear(context)
    AgentNotifications.receiveUnifiedPush(context, signed(identity, "after-sign-out"), identity.instanceId)

    assertEquals(1, alerts().size)
    assertEquals(identity, T3UnifiedPush.identity(context, identity.instanceId))
  }

  @Test
  fun ignoresLateEndpointAfterDisable() {
    val identity = register()
    disable()

    T3UnifiedPush.onNewEndpoint(
      context,
      PushEndpoint("https://ntfy.example.test/late", null, false),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(context, signed(identity, "after-disable"), identity.instanceId)

    val state = state()
    assertFalse(state.getBoolean("enabled"))
    assertEquals(0, state.getJSONArray("registrations").length())
    assertNull(T3UnifiedPush.identity(context, identity.instanceId))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun doesNotAcceptUnifiedPushFieldsThroughFcmEntryPoint() {
    val identity = register()
    val forged = alert(identity, "fcm-forged") + ("up" to "1")

    AgentNotifications.receive(context, forged)

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun enableRecordsTheRegistrationBeforeTheEndpointArrives() {
    shadowOf(manager).setNotificationsEnabled(false)
    enable("environment", "")
    assertEquals(T3UnifiedPush.ERROR_PERMISSION_DENIED, state().getString("error"))
    assertFalse(state().getBoolean("enabled"))
    assertTrue(connector.calls.isEmpty())

    shadowOf(manager).setNotificationsEnabled(true)
    enable("environment", "")
    val instanceId = firstReg().getString("instanceId")
    assertEquals(T3UnifiedPush.PHASE_REGISTERING, firstReg().getString("phase"))
    assertTrue(firstReg().isNull("endpoint"))
    assertEquals(listOf("save:io.heckel.ntfy", "register:$instanceId"), connector.calls)

    T3UnifiedPush.onNewEndpoint(context, endpoint, instanceId)
    assertEquals(T3UnifiedPush.PHASE_READY, firstReg().getString("phase"))
    assertEquals(endpoint.url, firstReg().getString("endpoint"))
    assertEquals(2L, firstReg().getLong("revision"))
  }

  @Test
  fun choosesNtfyThenTheOnlyDistributorAndNeverSwapsANamedOne() {
    connector.installed = listOf("com.other.push", "io.heckel.ntfy")
    enable("environment", "")
    assertEquals("io.heckel.ntfy", state().getString("distributor"))

    disable()
    connector.installed = listOf("com.only.push")
    enable("environment", "")
    assertEquals("com.only.push", state().getString("distributor"))

    disable()
    connector.installed = listOf("com.a.push", "com.b.push")
    enable("environment", "com.b.push")
    assertEquals("com.b.push", state().getString("distributor"))

    disable()
    connector.calls.clear()
    enable("environment", "com.gone.push")
    assertEquals(T3UnifiedPush.ERROR_NO_DISTRIBUTOR, state().getString("error"))
    assertFalse(state().getBoolean("enabled"))
    assertTrue(connector.calls.isEmpty())

    connector.installed = listOf()
    enable("environment", "")
    assertEquals(T3UnifiedPush.ERROR_NO_DISTRIBUTOR, state().getString("error"))
  }

  @Test
  fun temporaryEndpointKeepsTheChosenOne() {
    val identity = register()
    T3UnifiedPush.onNewEndpoint(
      context,
      PushEndpoint("https://fallback.example.test/t3-device", null, true),
      identity.instanceId,
    )

    assertEquals(T3UnifiedPush.PHASE_TEMPORARILY_UNAVAILABLE, firstReg().getString("phase"))
    assertEquals(endpoint.url, firstReg().getString("endpoint"))
    assertEquals(2L, firstReg().getLong("revision"))
    assertTrue(firstReg().isNull("error"))

    T3UnifiedPush.onTempUnavailable(context, identity.instanceId)
    assertEquals(T3UnifiedPush.PHASE_TEMPORARILY_UNAVAILABLE, firstReg().getString("phase"))

    T3UnifiedPush.onNewEndpoint(context, endpoint, identity.instanceId)
    assertEquals(T3UnifiedPush.PHASE_READY, firstReg().getString("phase"))
    assertEquals(2L, firstReg().getLong("revision"))
  }

  @Test
  fun failuresAndUnregistrationRecordTheirPhases() {
    val identity = register()
    T3UnifiedPush.onRegistrationFailed(context, identity.instanceId)
    assertEquals(T3UnifiedPush.PHASE_ERROR, firstReg().getString("phase"))
    assertEquals(T3UnifiedPush.ERROR_REGISTRATION_FAILED, firstReg().getString("error"))
    assertTrue(state().getBoolean("enabled"))
    assertEquals(2L, firstReg().getLong("revision"))

    T3UnifiedPush.onUnregistered(context, identity.instanceId)
    assertTrue(state().getBoolean("enabled"))
    assertEquals(T3UnifiedPush.PHASE_UNREGISTERED, firstReg().getString("phase"))
    assertTrue(firstReg().isNull("secret"))
    assertEquals(3L, firstReg().getLong("revision"))
  }

  @Test
  fun refreshAsksAgainAndKeepsAnOffRegistrationOff() {
    val before = register()
    connector.calls.clear()

    T3UnifiedPush.refresh(context, "environment")

    assertEquals(T3UnifiedPush.PHASE_REGISTERING, firstReg().getString("phase"))
    assertEquals(before.secret, T3UnifiedPush.identity(context, before.instanceId)?.secret)
    assertEquals(listOf("register:${before.instanceId}"), connector.calls)

    disable()
    connector.calls.clear()
    T3UnifiedPush.refresh(context, "environment")

    assertFalse(state().getBoolean("enabled"))
    assertTrue(connector.calls.isEmpty())
  }

  @Test
  fun reEnablingRotatesTheInstanceAndSecretAndResetsTheEndpoint() {
    val first = register()
    disable()

    enable("environment", "")

    val second = firstReg()
    assertTrue(first.instanceId != second.getString("instanceId"))
    assertTrue(first.secret != second.getString("secret"))
    assertTrue(second.isNull("endpoint"))
    assertEquals(T3UnifiedPush.PHASE_REGISTERING, second.getString("phase"))
    assertNull(T3UnifiedPush.identity(context, second.getString("instanceId")))
  }

  @Test
  fun stateJsonCarriesTheV2SharedContract() {
    register()
    val state = state()
    assertEquals(
      setOf(
        "version",
        "enabled",
        "liveUpdates",
        "distributor",
        "scheme",
        "revision",
        "error",
        "registrations",
      ),
      state.keys().asSequence().toSet(),
    )
    assertEquals(2, state.getInt("version"))
    assertFalse(state.getBoolean("liveUpdates"))
    val reg = firstReg()
    assertEquals("environment", reg.getString("environmentId"))
    assertEquals(2L, reg.getLong("revision"))
    assertTrue(reg.isNull("error"))
    assertTrue(reg.isNull("lastReceivedAt"))

    disable()

    assertEquals(0, state().getJSONArray("registrations").length())
  }

  @Test
  @Config(sdk = [26, 33, 36])
  fun aMutedAlertChannelIsReportedWhileTheRegistrationStaysReady() {
    val identity = register()
    manager.createNotificationChannel(
      NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_NONE)
    )

    val muted = firstReg()
    assertEquals(T3UnifiedPush.PHASE_READY, muted.getString("phase"))
    assertEquals(T3UnifiedPush.ERROR_CHANNEL_BLOCKED, muted.getString("error"))
    assertEquals(identity, T3UnifiedPush.identity(context, identity.instanceId))

    T3UnifiedPush.onRegistrationFailed(context, identity.instanceId)
    assertEquals(T3UnifiedPush.ERROR_REGISTRATION_FAILED, firstReg().getString("error"))

    disable()
    assertTrue(state().isNull("error"))
  }

  @Test
  fun aFailingRegistrationRequestReportsTheError() {
    connector.failRegistration = true

    enable("environment", "")

    assertEquals(T3UnifiedPush.PHASE_ERROR, firstReg().getString("phase"))
    assertEquals(T3UnifiedPush.ERROR_REGISTRATION_FAILED, firstReg().getString("error"))
  }

  @Test
  fun listenersHearStateChangesButNotDeliveries() {
    val changes = mutableListOf<Int>()
    val listener = { changes += state().getJSONArray("registrations").optJSONObject(0)?.optLong("revision")?.toInt() ?: 0 }
    T3UnifiedPush.addListener(listener)

    val identity = register()
    T3UnifiedPush.markReceived(context, identity.instanceId, 123L)
    assertEquals(123L, firstReg().getLong("lastReceivedAt"))
    T3UnifiedPush.removeListener(listener)
    disable()

    assertEquals(listOf(1, 2), changes)
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 33, 36], manifest = Config.NONE)
class UnifiedPushLiveUpdatesTest : AgentNotificationsFixture() {
  private lateinit var connector: FakeUnifiedPushConnector
  private val upTag = "t3-up-agent-activity"
  private val fcmTag = "t3-agent-activity"

  @Before
  fun setUpCards() {
    connector = FakeUnifiedPushConnector()
    T3UnifiedPush.connector = connector
  }

  @After
  fun tearDownCards() {
    T3UnifiedPush.connector = SdkUnifiedPushConnector
  }

  private fun firstReg() =
    JSONObject(T3UnifiedPush.snapshot(context)).getJSONArray("registrations").getJSONObject(0)

  private fun registerUp(liveUpdates: Boolean = false): T3UnifiedPush.Identity {
    T3UnifiedPush.configure(
      context,
      "t3code-dev",
      true,
      "",
      org.json.JSONArray(listOf("environment")).toString(),
    )
    val instanceId = firstReg().getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/up", null, false), instanceId)
    if (liveUpdates) T3UnifiedPush.setLiveUpdates(context, true)
    return T3UnifiedPush.identity(context, instanceId)!!
  }

  private fun hexBytes(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  private fun signedFields(
    identity: T3UnifiedPush.Identity,
    fields: Map<String, String>,
    secretHex: String = identity.secret,
    updatedAt: Long = System.currentTimeMillis()
  ): ByteArray {
    val json = JSONObject()
    for ((key, value) in fields) json.put(key, value)
    json.put("t3_kind", "agent_activity")
      .put("device_id", identity.deviceId)
      .put("environment_id", identity.environmentId)
      .put("updated_at", updatedAt.toString())
    identity.activitySubscriptionId?.let { json.put("activity_subscription_id", it) }
    val inner = json.toString()
    val payload = Base64.encodeToString(
      inner.toByteArray(Charsets.UTF_8),
      Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
    )
    val mac = Mac.getInstance("HmacSHA256").apply {
      init(SecretKeySpec(hexBytes(secretHex), "HmacSHA256"))
    }
    val signature = mac.doFinal("t3-up-v1.$payload".toByteArray(Charsets.US_ASCII))
      .joinToString("") { "%02x".format(it) }
    return JSONObject().put("up", "1").put("payload", payload).put("signature", signature)
      .toString().toByteArray(Charsets.UTF_8)
  }

  private fun cardFields(active: Boolean = true, phase: String = "running") = mapOf(
    "active" to active.toString(),
    "activity_chip" to if (active) "Active" else "",
    "activity_title" to if (active) "1 active agent" else "Agent work completed",
    "activity_phase" to phase,
    "activity_active_count" to if (active) "1" else "0",
    "activity_attention_count" to if (phase == "waiting_for_approval") "1" else "0",
    "activity_body" to if (active) "Working: Card thread · Project" else "",
    "activity_line_0" to "${if (phase == "waiting_for_approval") "Approval" else if (phase == "completed") "Done" else "Working"}\tCard thread\tProject",
    "activity_path" to "/threads/environment/card-thread",
    "activity_expires_at" to (System.currentTimeMillis() + 2 * 60 * 60 * 1000L).toString()
  )

  private fun upCard() = manager.activeNotifications.firstOrNull { it.tag == upTag }

  @Test
  fun defaultsToAlertsOnlyAndDoesNotDrawUnaskedCards() {
    val identity = registerUp(liveUpdates = false)
    assertFalse(JSONObject(T3UnifiedPush.snapshot(context)).getBoolean("liveUpdates"))

    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, cardFields(true)), identity.instanceId)
    assertNull(upCard())

    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        mapOf(
          "alert_id" to "alert-only",
          "alert_title" to "Need you",
          "alert_body" to "Project · Thread",
          "alert_path" to "/threads/environment/card-thread"
        )
      ),
      identity.instanceId,
    )
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-up-agent-alert") })
    assertNull(upCard())
  }

  @Test
  fun rendersStartingApprovalCompletionAndClearWithTheFcmRenderer() {
    val identity = registerUp(liveUpdates = true)
    val now = System.currentTimeMillis()

    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, cardFields(true, "running"), updatedAt = now), identity.instanceId)
    val runningCard = upCard()!!
    assertTrue(runningCard.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTrue(NotificationCompat.isRequestPromotedOngoing(runningCard.notification))
    assertEquals(
      "Working",
      runningCard.notification.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertEquals("Card thread", runningCard.notification.extras.getString(Notification.EXTRA_TITLE))

    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        cardFields(true, "waiting_for_approval") + mapOf(
          "activity_chip" to "Review",
          "activity_title" to "1 active agent · 1 needs attention",
          "activity_body" to "Approval: Card thread · Project"
        ),
        updatedAt = now + 1000
      ),
      identity.instanceId,
    )
    assertEquals(
      "Approve",
      upCard()!!.notification.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )

    val expiry = (now + 15 * 60 * 1000L).toString()
    val completionAlert = mapOf(
      "alert_id" to "done-1",
      "alert_title" to "任务已完成",
      "alert_body" to "Project · Card thread",
      "alert_path" to "/threads/environment/card-thread"
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        cardFields(false, "completed") + mapOf(
          "activity_line_0" to "Done\tCard thread\tProject",
          "activity_expires_at" to expiry
        ) + completionAlert,
        updatedAt = now + 2000
      ),
      identity.instanceId,
    )
    assertNull(upCard())
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-up-agent-alert") })

    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        cardFields(true, "running") + mapOf(
          "activity_title" to "2 active agents",
          "activity_line_1" to "Done\tOther thread\tProject",
          "activity_expires_at" to expiry
        ),
        updatedAt = now + 2500
      ),
      identity.instanceId,
    )
    assertNotNull(upCard())

    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        mapOf(
          "active" to "false",
          "activity_chip" to "",
          "activity_title" to "Agent work completed",
          "activity_phase" to "",
          "activity_active_count" to "0",
          "activity_attention_count" to "0",
          "activity_body" to "",
          "activity_path" to "/",
          "activity_expires_at" to "0"
        ),
        updatedAt = now + 3000
      ),
      identity.instanceId,
    )
    assertNull(upCard())
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-up-agent-alert") })
  }

  @Test
  fun toggleOffCancelsTheCardImmediatelyAndDisablingStopsEverything() {
    val identity = registerUp(liveUpdates = true)
    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, cardFields(true)), identity.instanceId)
    assertNotNull(upCard())

    T3UnifiedPush.setLiveUpdates(context, false)
    assertNull(upCard())
    assertFalse(JSONObject(T3UnifiedPush.snapshot(context)).getBoolean("liveUpdates"))

    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, cardFields(true), updatedAt = System.currentTimeMillis() + 5000),
      identity.instanceId,
    )
    assertNull(upCard())

    T3UnifiedPush.setLiveUpdates(context, true)
    val reenabled = T3UnifiedPush.identity(context, identity.instanceId)!!
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(reenabled, cardFields(true), updatedAt = System.currentTimeMillis() + 6000),
      reenabled.instanceId,
    )
    assertNotNull(upCard())

    T3UnifiedPush.configure(context, "t3code-dev", false, "", "[]")
    assertNull(upCard())
    assertTrue(manager.activeNotifications.none { it.tag.startsWith("t3-up-agent-alert") })
  }

  @Test
  fun optOutClearSetsWatermarkAndLatePreviousSubscriptionsNeverRepaint() {
    val original = registerUp(liveUpdates = true)
    val now = System.currentTimeMillis()
    val clear = (cardFields(false, "") - "activity_line_0") + mapOf(
      "activity_path" to "/",
      "activity_expires_at" to "0"
    )
    AgentNotifications.receiveUnifiedPush(context, signedFields(original, cardFields(), updatedAt = now), original.instanceId)
    assertNotNull(upCard())

    T3UnifiedPush.setLiveUpdates(context, false)
    val disabled = T3UnifiedPush.identity(context, original.instanceId)!!
    assertNull(upCard())
    AgentNotifications.receiveUnifiedPush(context, signedFields(disabled, clear, updatedAt = now + 20), disabled.instanceId)
    val store = context.getSharedPreferences("t3-unified-push-activity", Context.MODE_PRIVATE)
    assertEquals(now + 20, store.getLong("inst:${disabled.instanceId}:lastUpdate", 0))

    T3UnifiedPush.setLiveUpdates(context, true)
    val reenabled = T3UnifiedPush.identity(context, original.instanceId)!!
    assertEquals(original.secret, reenabled.secret)
    AgentNotifications.receiveUnifiedPush(context, signedFields(original, cardFields(), updatedAt = now + 30), original.instanceId)
    assertNull(upCard())

    AgentNotifications.receiveUnifiedPush(context, signedFields(reenabled, clear, updatedAt = now + 40), reenabled.instanceId)
    AgentNotifications.receiveUnifiedPush(context, signedFields(original, cardFields(), updatedAt = now + 50), original.instanceId)
    AgentNotifications.receiveUnifiedPush(context, signedFields(reenabled, cardFields(), updatedAt = now + 39), reenabled.instanceId)
    assertNull(upCard())

    AgentNotifications.receiveUnifiedPush(context, signedFields(reenabled, cardFields(), updatedAt = now + 60), reenabled.instanceId)
    AgentNotifications.receiveUnifiedPush(context, signedFields(disabled, clear, updatedAt = now + 70), disabled.instanceId)
    assertNotNull(upCard())
  }

  @Test
  fun ignoresReorderedCardsWithoutBlockingNewerOnes() {
    val identity = registerUp(liveUpdates = true)
    val now = System.currentTimeMillis()
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, cardFields(true, "waiting_for_approval") + mapOf("activity_line_0" to "Approval\tNewer\tProject"), updatedAt = now),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, cardFields(true, "running") + mapOf("activity_line_0" to "Working\tOlder\tProject"), updatedAt = now - 60000),
      identity.instanceId,
    )
    assertEquals("Newer", upCard()!!.notification.extras.getString(Notification.EXTRA_TITLE))

    val clear = (cardFields(false, "") - "activity_line_0") + mapOf(
      "activity_path" to "/",
      "activity_expires_at" to "0"
    )
    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, clear, updatedAt = now - 1000), identity.instanceId)
    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, clear, updatedAt = now), identity.instanceId)
    assertNotNull(upCard())

    val expired = cardFields(false, "completed") + ("activity_expires_at" to (now - 1).toString())
    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, expired, updatedAt = now + 1000), identity.instanceId)
    assertNull(upCard())
  }

  @Test
  fun environmentSwitchCancelsOldCardsAndRejectsOldEnvironmentMessages() {
    val identity = registerUp(liveUpdates = true)
    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, cardFields(true)), identity.instanceId)
    assertNotNull(upCard())

    T3UnifiedPush.configure(
      context,
      "t3code-dev",
      true,
      "",
      org.json.JSONArray(listOf("environment-two")).toString(),
    )
    val secondId = firstReg().getString("instanceId")
    T3UnifiedPush.onNewEndpoint(context, PushEndpoint("https://ntfy.example.test/up2", null, false), secondId)
    assertNull(upCard())

    AgentNotifications.receiveUnifiedPush(context, signedFields(identity, cardFields(true)), identity.instanceId)
    assertNull(upCard())
  }

  @Test
  fun fcmAndUnifiedPushCardsDismissAndClearIndependently() {
    val identity = registerUp(liveUpdates = true)
    AgentNotifications.receive(context, update("fcm-alert", true))
    val now = System.currentTimeMillis()
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        cardFields(true) + mapOf("activity_line_0" to "Working\tUP thread\tProject"),
        updatedAt = now
      ),
      identity.instanceId,
    )
    assertNotNull(manager.activeNotifications.firstOrNull { it.tag == fcmTag })
    assertNotNull(upCard())

    AgentNotifications.clear(context)
    assertNull(manager.activeNotifications.firstOrNull { it.tag == fcmTag })
    assertNotNull(upCard())

    val receiver = UnifiedPushActivityDismissReceiver()
    receiver.onReceive(context, android.content.Intent())
    assertNull(upCard())
    // A newer sequence after dismiss reappears cleanly under snapshot-bound dismissal.
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(
        identity,
        cardFields(true) + mapOf("activity_line_0" to "Working\tUP thread\tProject"),
        updatedAt = now + 500
      ),
      identity.instanceId,
    )
    assertNotNull(upCard())
    val staleDismiss = android.content.Intent().putExtra(
      AgentNotifications.EXTRA_DISMISSED_SNAPSHOTS,
      """[{"instanceId":"${identity.instanceId}","receivedSeq":1}]""",
    )
    receiver.onReceive(context, staleDismiss)
    assertNotNull(upCard())
  }

  @Test
  fun rejectsForgedCardsAndBadActivityShapes() {
    val identity = registerUp(liveUpdates = true)
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, cardFields(true), secretHex = "0".repeat(64)),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, mapOf("active" to "maybe", "activity_expires_at" to "0")),
      identity.instanceId,
    )
    AgentNotifications.receiveUnifiedPush(
      context,
      signedFields(identity, mapOf("active" to "true")),
      identity.instanceId,
    )
    assertNull(upCard())
  }
}
