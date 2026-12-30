package com.margelo.nitro.app.t3uikit

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Choreographer
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.fragment.app.FragmentActivity
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.FloatingChrome
import java.lang.ref.WeakReference
import java.lang.reflect.Field
import java.util.Locale
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sqrt
import org.json.JSONObject

/**
 * Replaces Android's compact bottom tab bar and square compose FAB visually with a floating
 * translucent pill dock and detached circular compose orb without patching nitro-ui-navigation.
 */
internal object AndroidGlassDock {
  data class GlassPalette(
    val dark: Boolean,
    val barTop: Int,
    val barMid: Int,
    val barBottom: Int,
    val barBorder: Int,
    val barRing: Int,
    val lensTop: Int,
    val lensBottom: Int,
    val lensBorder: Int,
    val orbTop: Int,
    val orbBottom: Int,
    val orbIcon: Int,
    val selected: Int,
    val unselected: Int,
    val selectedIcon: Int = selected,
    val unselectedIcon: Int = unselected,
    val pageBg: Int = if (dark) 0xFF0E0F12.toInt() else 0xFFFFFFFF.toInt(),
  )

  private const val FAB_HIDING = "hiding"
  private const val DEFAULT_DOCK_HEIGHT_DP = 60f
  private const val MIN_DOCK_HEIGHT_DP = 48f
  private const val NARROW_WIDTH_DP = 360f
  private const val SIDE_MARGIN_DP = 14f
  private const val BOTTOM_GAP_DP = 6f
  private const val ORB_GAP_DP = 10f
  private const val CAPSULE_PAD_DP = 5f
  private const val FLOATING_CLEARANCE_DP = 10f
  private const val NATIVE_FAB_CLEARANCE_DP = 16f
  private const val DEFAULT_NATIVE_BAR_HEIGHT_DP = 64f
  private val EMPTY_CLIP_RECT = Rect(0, 0, 0, 0)
  private const val BADGE_COLOR = 0xFFE5484D.toInt()
  private const val ORB_SHOW_MS = 220L
  private const val ORB_HIDE_MS = 150L
  private const val HOLD_SLIDE_DELAY_MS = 90L
  private const val LENS_BLEED_X_DP = 44f
  private const val LENS_BLEED_Y_DP = 36f
  private const val LENS_BULGE_PAD_X_DP = 4f
  private const val LENS_BULGE_PAD_Y_DP = 4.5f
  private const val LENS_HOLD_SCALE_X = 1.18f
  private const val LENS_HOLD_SCALE_Y = 1.28f
  private const val LENS_MIN_STRETCH = -0.24f
  private const val LENS_MAX_STRETCH = 0.36f
  private const val LENS_MAX_SKEW = 0.11f
  private const val LENS_SKEW_TARGET_MAX = 0.10f
  private const val STATIONARY_STRETCH_DELAY_SEC = 0.04f
  private const val STATIONARY_DECAY_RATE = 14f
  private const val CAPSULE_HOLD_SCALE = 1.018f
  private const val CAPSULE_MAX_SHIFT_DP = 10f
  private const val CAPSULE_MAX_STRETCH = 0.055f
  private const val ITEM_HIGHLIGHT_SCALE = 1.08f
  private const val ORB_HOLD_SCALE = 1.14f
  private const val RUBBER_BAND_CONSTANT = 0.55f
  private val STANDARD_INTERPOLATOR = PathInterpolator(0.2f, 0f, 0f, 1f)
  private val EXIT_INTERPOLATOR = PathInterpolator(0.3f, 0f, 0.8f, 0.15f)

  private val mainHandler = Handler(Looper.getMainLooper())
  private val chromeListener: () -> Unit = { sync() }
  private var listenersInstalled = false

  @Volatile private var explicitPalette: GlassPalette? = null
  private var activityRef: WeakReference<FragmentActivity>? = null
  private var barRef: WeakReference<View>? = null
  private var fabRef: WeakReference<View>? = null
  private var containerRef: WeakReference<FrameLayout>? = null
  private var dockRowRef: WeakReference<DockRow>? = null

  private var barSuppressed = false
  private var origBarTopMargin = 0
  private var origBarAlpha = 1f
  private var origBarA11y = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
  private var origBarClipBounds: Rect? = null

  private var fabSuppressed = false
  private var origFabAlpha = 1f
  private var origFabA11y = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
  private var origFabClipBounds: Rect? = null
  private var origFabElevation = 0f
  private var origFabClickable = true
  private var origFabFocusable = true

  private var active = false
  private var syncPosted = false
  private var barListenersBound = false
  private var containerListenersBound = false
  private var preDrawListener: ViewTreeObserver.OnPreDrawListener? = null
  private var preDrawBarRef: WeakReference<View>? = null
  private var barLayoutListener: View.OnLayoutChangeListener? = null
  private var fabLayoutListener: View.OnLayoutChangeListener? = null
  private var containerLayoutListener: View.OnLayoutChangeListener? = null

  private var cachedSlotClass: Class<*>? = null
  private var cachedOutlineField: Field? = null
  private var cachedFilledField: Field? = null

  private val FALLBACK_ICONS =
    arrayOf(
      "ic_pierre_comment",
      "ic_pierre_pull_request",
      "ic_pierre_bar_chart",
      "ic_pierre_gear",
    )

  private val EXACT_CHAT_LABELS =
    setOf("chat", "chats", "thread", "threads", "聊天", "会话", "discussion", "discussions")
  private val EXACT_PR_LABELS =
    setOf("pr", "prs", "pull request", "pull requests", "合并请求")
  private val EXACT_ISSUE_LABELS =
    setOf("issue", "issues", "议题", "问题", "ticket", "tickets")
  private val EXACT_USAGE_LABELS =
    setOf("usage", "limit", "limits", "用量", "额度", "utilisation")
  private val EXACT_SETTINGS_LABELS =
    setOf(
      "setting",
      "settings",
      "设置",
      "paramètres",
      "parametres",
      "einstellungen",
      "ajustes",
      "設定",
      "설정",
      "ustawienia",
      "configurações",
      "настройки",
      "inställningar",
    )
  private val WORD_CHAT_REGEX = Regex("\\b(chats?|threads?)\\b")
  private val WORD_PR_REGEX = Regex("\\b(prs?|pull\\s+requests?)\\b")
  private val WORD_ISSUE_REGEX = Regex("\\bissues?\\b")
  private val WORD_USAGE_REGEX = Regex("\\b(usage|limits?)\\b")
  private val WORD_SETTINGS_REGEX = Regex("\\bsettings?\\b")

  private fun fallbackIconName(title: String, index: Int): String? {
    val normalized = title.trim().lowercase(Locale.ROOT).replace(Regex("\\s+"), " ")
    return when {
      normalized in EXACT_CHAT_LABELS || WORD_CHAT_REGEX.containsMatchIn(normalized) ->
        "ic_pierre_comment"
      normalized in EXACT_PR_LABELS || WORD_PR_REGEX.containsMatchIn(normalized) ->
        "ic_pierre_pull_request"
      normalized in EXACT_ISSUE_LABELS || WORD_ISSUE_REGEX.containsMatchIn(normalized) ->
        "ic_pierre_issue"
      normalized in EXACT_USAGE_LABELS || WORD_USAGE_REGEX.containsMatchIn(normalized) ->
        "ic_pierre_bar_chart"
      normalized in EXACT_SETTINGS_LABELS || WORD_SETTINGS_REGEX.containsMatchIn(normalized) ->
        "ic_pierre_gear"
      else -> FALLBACK_ICONS.getOrNull(index)
    }
  }

  fun attach(activity: FragmentActivity) {
    activityRef = WeakReference(activity)
    if (!listenersInstalled) {
      listenersInstalled = true
      AndroidNavigationChrome.addListener(chromeListener)
      AndroidNavigationChrome.addSplitListener(chromeListener)
    }
    scheduleSync()
  }

  fun detach() {
    mainHandler.removeCallbacks(syncRunnable)
    syncPosted = false
    if (listenersInstalled) {
      listenersInstalled = false
      AndroidNavigationChrome.removeListener(chromeListener)
      AndroidNavigationChrome.removeSplitListener(chromeListener)
    }
    restoreAndRemoveOverlay()
    clearViewListeners()
    activityRef = null
    barRef = null
    fabRef = null
    containerRef = null
  }

  fun updateConfig(json: JSONObject) {
    val dark = json.optBoolean("dark", false)
    val fallback = defaultPalette(dark)
    val primary = parseColor(json.optString("actionBg")) ?: if (dark) 0xFF3898FF.toInt() else 0xFF007AFF.toInt()
    val derivedSelected = parseColor(json.optString("searchCursor")) ?: primary
    val derivedUnselected = parseColor(json.optString("dockedUnselected")) ?: fallback.unselected
    val selected = parseColor(json.optString("glassSelected")) ?: derivedSelected
    val unselected = parseColor(json.optString("glassUnselected")) ?: derivedUnselected
    explicitPalette =
      GlassPalette(
        dark = dark,
        barTop = parseColor(json.optString("glassBarTop")) ?: fallback.barTop,
        barMid = parseColor(json.optString("glassBarMid")) ?: fallback.barMid,
        barBottom = parseColor(json.optString("glassBarBottom")) ?: fallback.barBottom,
        barBorder = parseColor(json.optString("glassBarBorder")) ?: fallback.barBorder,
        barRing = parseColor(json.optString("glassBarRing")) ?: fallback.barRing,
        lensTop = parseColor(json.optString("glassLensTop")) ?: fallback.lensTop,
        lensBottom = parseColor(json.optString("glassLensBottom")) ?: fallback.lensBottom,
        lensBorder = parseColor(json.optString("glassLensBorder")) ?: fallback.lensBorder,
        orbTop = parseColor(json.optString("glassOrbTop")) ?: fallback.orbTop,
        orbBottom = parseColor(json.optString("glassOrbBottom")) ?: fallback.orbBottom,
        orbIcon = parseColor(json.optString("glassOrbIcon")) ?: derivedSelected,
        selected = selected,
        unselected = unselected,
        selectedIcon = parseColor(json.optString("glassSelectedIcon")) ?: selected,
        unselectedIcon = parseColor(json.optString("glassUnselectedIcon")) ?: unselected,
        pageBg = parseColor(json.optString("screenBg")) ?: fallback.pageBg,
      )
    dockRowRef?.get()?.applyPalette(paletteFor(dockRowRef?.get()?.context))
    scheduleSync()
  }

  fun activeDockView(): View? {
    if (!active) return null
    val dock = dockRowRef?.get() ?: return null
    return dock.takeIf { it.isAttachedToWindow && it.visibility == View.VISIBLE }
  }

  private val syncRunnable = Runnable {
    syncPosted = false
    sync()
  }

  private fun scheduleSync() {
    if (syncPosted) return
    syncPosted = true
    mainHandler.post(syncRunnable)
  }

  private fun paletteFor(context: Context?): GlassPalette {
    val explicit = explicitPalette
    if (explicit != null) return explicit
    val dark =
      context != null &&
        (context.resources.configuration.uiMode and
          android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
        android.content.res.Configuration.UI_MODE_NIGHT_YES
    return defaultPalette(dark)
  }

  private fun defaultPalette(dark: Boolean): GlassPalette =
    if (dark) {
      GlassPalette(
        dark = true,
        barTop = 0x70272A31.toInt(),
        barMid = 0x61181A20.toInt(),
        barBottom = 0x701E2128.toInt(),
        barBorder = 0x3DFFFFFF.toInt(),
        barRing = 0x73000000.toInt(),
        lensTop = 0x1BFFFFFF.toInt(),
        lensBottom = 0x1BFFFFFF.toInt(),
        lensBorder = 0x33FFFFFF.toInt(),
        orbTop = 0x70272A31.toInt(),
        orbBottom = 0x701E2128.toInt(),
        orbIcon = 0xFF7CC0FF.toInt(),
        selected = 0xFF7CC0FF.toInt(),
        unselected = 0xFFFFFFFF.toInt(),
        selectedIcon = 0xFF7CC0FF.toInt(),
        unselectedIcon = 0xFFFFFFFF.toInt(),
        pageBg = 0xFF0E0F12.toInt(),
      )
    } else {
      GlassPalette(
        dark = false,
        barTop = 0x66FFFFFF.toInt(),
        barMid = 0x4DFFFFFF.toInt(),
        barBottom = 0x5CFFFFFF.toInt(),
        barBorder = 0xD9FFFFFF.toInt(),
        barRing = 0x140F172A.toInt(),
        lensTop = 0x130F172A.toInt(),
        lensBottom = 0x130F172A.toInt(),
        lensBorder = 0x73FFFFFF.toInt(),
        orbTop = 0x66FFFFFF.toInt(),
        orbBottom = 0x57FFFFFF.toInt(),
        orbIcon = 0xFF007AFF.toInt(),
        selected = 0xFF0062CE.toInt(),
        unselected = 0xFF111111.toInt(),
        selectedIcon = 0xFF007AFF.toInt(),
        unselectedIcon = 0xFF111111.toInt(),
        pageBg = 0xFFFFFFFF.toInt(),
      )
    }

  private fun adjustAlphaForApi(color: Int): Int {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return color
    val alpha = Color.alpha(color)
    if (alpha >= 246 || alpha == 0) return color
    val boosted = (alpha + (255 - alpha) * 0.42f).roundToInt().coerceIn(alpha, 246)
    return Color.argb(boosted, Color.red(color), Color.green(color), Color.blue(color))
  }

  private fun isReduceMotionEnabled(context: Context): Boolean =
    runCatching {
      Settings.Global.getFloat(
        context.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
      ) == 0f
    }.getOrDefault(false)

  private data class CompactHost(
    val contentColumn: LinearLayout,
    val mainRow: LinearLayout,
    val container: FrameLayout,
  )

  // HybridNavigationTabs wraps bar as: bar -> contentColumn (VERTICAL) -> mainRow (HORIZONTAL) -> root (FrameLayout).
  private fun resolveCompactHost(bar: View): CompactHost? {
    val contentColumn = bar.parent as? LinearLayout ?: return null
    if (contentColumn.orientation != LinearLayout.VERTICAL) return null
    val mainRow = contentColumn.parent as? LinearLayout ?: return null
    if (mainRow.orientation != LinearLayout.HORIZONTAL) return null
    val container = mainRow.parent as? FrameLayout ?: return null
    return CompactHost(contentColumn, mainRow, container)
  }

  private fun isFabShown(fab: View?): Boolean =
    fab != null &&
      fab.isAttachedToWindow &&
      fab.visibility == View.VISIBLE &&
      fab.tag != FAB_HIDING

  private fun sync() {
    val bar = AndroidNavigationChrome.bottomBar?.get()
    val fab = AndroidNavigationChrome.composeFab?.get()
    if (bar == null || !bar.isAttachedToWindow) {
      restoreAndRemoveOverlay()
      clearViewListeners()
      return
    }
    val host = resolveCompactHost(bar)
    if (host == null) {
      // Bar moved into a split sidebar FrameLayout or an unexpected host hierarchy.
      restoreAndRemoveOverlay()
      rebindListeners(bar, fab, null)
      return
    }
    val container = host.container

    rebindListeners(bar, fab, container)

    // View.GONE is owned by HybridNavigationTabs (IME, active search, tabBarHidden, or split).
    if (bar.visibility == View.GONE) {
      active = false
      restoreBarMarginOnly(bar)
      if (fab != null && fab.isAttachedToWindow) suppressFab(fab)
      dockRowRef?.get()?.let { dock ->
        if (dock.visibility != View.GONE) {
          dock.hideOrbImmediate()
          dock.visibility = View.GONE
          FloatingChrome.changed()
        }
      }
      return
    }

    val dock = ensureDockRow(container, bar.context)
    val density = bar.resources.displayMetrics.density
    val insets = readInsets(container)
    val widthPx = container.width.takeIf { it > 0 } ?: bar.resources.displayMetrics.widthPixels
    val widthDp = widthPx / density
    val dockHeightDp =
      if (widthDp in 1f..(NARROW_WIDTH_DP - 1f)) {
        (DEFAULT_DOCK_HEIGHT_DP * (widthDp / NARROW_WIDTH_DP)).coerceIn(
          MIN_DOCK_HEIGHT_DP,
          DEFAULT_DOCK_HEIGHT_DP,
        )
      } else {
        DEFAULT_DOCK_HEIGHT_DP
      }
    val dockHeightPx = (dockHeightDp * density).roundToInt()
    val sideMarginPx = (SIDE_MARGIN_DP * density).roundToInt()
    val bottomMarginPx = insets.bottom + (BOTTOM_GAP_DP * density).roundToInt()
    val leftMarginPx = insets.left + sideMarginPx
    val rightMarginPx = insets.right + sideMarginPx

    val dockLp = dock.layoutParams as FrameLayout.LayoutParams
    var dockLayoutChanged = false
    if (
      dockLp.height != dockHeightPx ||
        dockLp.leftMargin != leftMarginPx ||
        dockLp.rightMargin != rightMarginPx ||
        dockLp.bottomMargin != bottomMarginPx ||
        dockLp.gravity != (Gravity.BOTTOM or Gravity.FILL_HORIZONTAL)
    ) {
      dockLp.height = dockHeightPx
      dockLp.leftMargin = leftMarginPx
      dockLp.rightMargin = rightMarginPx
      dockLp.bottomMargin = bottomMarginPx
      dockLp.gravity = Gravity.BOTTOM or Gravity.FILL_HORIZONTAL
      dock.layoutParams = dockLp
      dockLayoutChanged = true
    }

    suppressBar(bar, insets.bottom, density)
    val showOrb = isFabShown(fab)
    if (fab != null && fab.isAttachedToWindow) {
      suppressFab(fab)
    }

    dock.applyPalette(paletteFor(dock.context))
    dock.attachBackdropSource(host.mainRow)
    dock.syncFromNativeBar(bar, dockHeightPx)
    dock.syncOrb(fab, showOrb, dockHeightPx, AndroidNavigationChrome.hasConnections)

    val wasActive = active
    active = true
    if (dock.visibility != View.VISIBLE) {
      dock.visibility = View.VISIBLE
      dockLayoutChanged = true
    }
    if (!wasActive || dockLayoutChanged) {
      FloatingChrome.changed()
    }
  }

  private fun readInsets(view: View): Insets {
    val compat = ViewCompat.getRootWindowInsets(view)
    if (compat != null) {
      return compat.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
    }
    return Insets.NONE
  }

  private fun suppressBar(bar: View, insetBottom: Int, density: Float) {
    if (!barSuppressed) {
      barSuppressed = true
      origBarTopMargin = (bar.layoutParams as? LinearLayout.LayoutParams)?.topMargin ?: 0
      origBarAlpha = bar.alpha
      origBarA11y = bar.importantForAccessibility
      origBarClipBounds = bar.clipBounds?.let(::Rect)
    }
    bar.animate().cancel()
    if (bar.clipBounds != EMPTY_CLIP_RECT) bar.clipBounds = EMPTY_CLIP_RECT
    if (bar.alpha != 0f) bar.alpha = 0f
    if (bar.visibility == View.VISIBLE) bar.visibility = View.INVISIBLE
    if (bar.importantForAccessibility != View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS) {
      bar.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }
    val barHeight =
      bar.height.takeIf { it > 0 }
        ?: (insetBottom + (DEFAULT_NATIVE_BAR_HEIGHT_DP * density).roundToInt())
    val lp = bar.layoutParams as? LinearLayout.LayoutParams ?: return
    val targetTopMargin = -barHeight
    if (lp.topMargin != targetTopMargin) {
      lp.topMargin = targetTopMargin
      bar.layoutParams = lp
    }
  }

  private fun restoreBarMarginOnly(bar: View) {
    val lp = bar.layoutParams as? LinearLayout.LayoutParams ?: return
    if (lp.topMargin != 0) {
      lp.topMargin = 0
      bar.layoutParams = lp
    }
  }

  // Keep native composeFab visibility, tag, bottomMargin, and ViewPropertyAnimator intact so
  // HybridNavigationTabs.showComposeFab keeps working; exclude it from FloatingChrome so tab
  // switches never bounce the bottom safe area between dockRow and the hidden native FAB.
  private fun suppressFab(fab: View) {
    if (!fabSuppressed) {
      fabSuppressed = true
      origFabAlpha = fab.alpha
      origFabA11y = fab.importantForAccessibility
      origFabClipBounds = fab.clipBounds?.let(::Rect)
      origFabElevation = fab.elevation
      origFabClickable = fab.isClickable
      origFabFocusable = fab.isFocusable
      FloatingChrome.register(fab, 0) { false }
    }
    if (fab.clipBounds != EMPTY_CLIP_RECT) fab.clipBounds = EMPTY_CLIP_RECT
    if (fab.alpha != 0f) fab.alpha = 0f
    if (fab.elevation != 0f) fab.elevation = 0f
    if (fab.isClickable) fab.isClickable = false
    if (fab.isFocusable) fab.isFocusable = false
    if (fab.importantForAccessibility != View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS) {
      fab.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }
  }

  private fun restoreFab(fab: View) {
    if (!fabSuppressed) return
    val clearancePx = (NATIVE_FAB_CLEARANCE_DP * fab.resources.displayMetrics.density).roundToInt()
    fab.clipBounds = origFabClipBounds
    fab.alpha = origFabAlpha
    fab.elevation = origFabElevation
    fab.isClickable = origFabClickable
    fab.isFocusable = origFabFocusable
    fab.importantForAccessibility = origFabA11y
    fabSuppressed = false
    origFabClipBounds = null
    FloatingChrome.register(fab, clearancePx) { it.tag != FAB_HIDING }
  }

  private fun restoreAndRemoveOverlay() {
    active = false
    barRef?.get()?.let { bar ->
      if (barSuppressed) {
        bar.clipBounds = origBarClipBounds
        bar.alpha = origBarAlpha
        bar.importantForAccessibility = origBarA11y
        if (bar.visibility == View.INVISIBLE) bar.visibility = View.VISIBLE
        val lp = bar.layoutParams as? LinearLayout.LayoutParams
        if (lp != null && lp.topMargin != origBarTopMargin) {
          lp.topMargin = origBarTopMargin
          bar.layoutParams = lp
        }
      }
    }
    barSuppressed = false
    origBarClipBounds = null
    fabRef?.get()?.let(::restoreFab)
    val dock = dockRowRef?.get()
    if (dock != null) {
      dock.cancelAnimations()
      dock.detachBackdropSource()
      dock.visibility = View.GONE
      (dock.parent as? ViewGroup)?.removeView(dock)
      FloatingChrome.changed()
    }
    dockRowRef = null
  }

  private fun ensureDockRow(container: FrameLayout, context: Context): DockRow {
    val existing = dockRowRef?.get()
    if (existing != null && existing.parent === container) return existing
    existing?.let {
      it.cancelAnimations()
      (it.parent as? ViewGroup)?.removeView(it)
    }
    val density = context.resources.displayMetrics.density
    val dock = DockRow(context)
    val lp =
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        (DEFAULT_DOCK_HEIGHT_DP * density).roundToInt(),
        Gravity.BOTTOM or Gravity.FILL_HORIZONTAL,
      )
    container.addView(dock, lp)
    dock.addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
      if (top != oldTop || bottom != oldBottom) FloatingChrome.changed()
    }
    FloatingChrome.register(dock, (FLOATING_CLEARANCE_DP * density).roundToInt()) {
      it.visibility == View.VISIBLE
    }
    dockRowRef = WeakReference(dock)
    return dock
  }

  private fun rebindListeners(bar: View, fab: View?, container: FrameLayout?) {
    val prevBar = barRef?.get()
    val prevFab = fabRef?.get()
    val prevContainer = containerRef?.get()
    val preDrawAlive = preDrawListener != null && preDrawBarRef?.get()?.viewTreeObserver?.isAlive == true
    if (prevBar !== bar || !barListenersBound || !preDrawAlive) {
      clearBarListeners(prevBar)
      if (prevBar !== bar) {
        barSuppressed = false
        origBarClipBounds = null
      }
      barRef = WeakReference(bar)
      val layoutListener =
        View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
          if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) {
            scheduleSync()
          }
        }
      barLayoutListener = layoutListener
      bar.addOnLayoutChangeListener(layoutListener)
      val preDraw =
        ViewTreeObserver.OnPreDrawListener {
          if (bar.isAttachedToWindow && resolveCompactHost(bar) != null) {
            val nativeVisible = bar.visibility == View.VISIBLE
            val nativeGone = bar.visibility == View.GONE
            val currentFab = fabRef?.get()
            val fabDrift =
              currentFab != null &&
                currentFab.isAttachedToWindow &&
                (currentFab.clipBounds != EMPTY_CLIP_RECT ||
                  (currentFab.tag != FAB_HIDING && currentFab.alpha != 0f) ||
                  currentFab.elevation != 0f ||
                  currentFab.isClickable)
            val selectedChanged = dockRowRef?.get()?.hasSelectionMismatch(bar) == true
            val orbChanged = dockRowRef?.get()?.hasOrbMismatch(currentFab) == true
            val dockShown = dockRowRef?.get()?.visibility == View.VISIBLE
            val barAlphaDrift =
              active && !nativeGone && (bar.alpha != 0f || bar.clipBounds != EMPTY_CLIP_RECT)
            if (
              nativeVisible ||
                fabDrift ||
                barAlphaDrift ||
                selectedChanged ||
                orbChanged ||
                (nativeGone && dockShown) ||
                (!nativeGone && !dockShown)
            ) {
              sync()
            }
          }
          true
        }
      preDrawListener = preDraw
      preDrawBarRef = WeakReference(bar)
      bar.viewTreeObserver.addOnPreDrawListener(preDraw)
      barListenersBound = true
    }
    if (prevFab !== fab) {
      prevFab?.let { old ->
        fabLayoutListener?.let(old::removeOnLayoutChangeListener)
        restoreFab(old)
      }
      fabLayoutListener = null
      fabRef = fab?.let(::WeakReference)
      if (fab != null) {
        val listener =
          View.OnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
            if (top != oldTop || bottom != oldBottom) scheduleSync()
          }
        fabLayoutListener = listener
        fab.addOnLayoutChangeListener(listener)
      }
    }
    if (prevContainer !== container || (container != null && !containerListenersBound)) {
      prevContainer?.let { old -> containerLayoutListener?.let(old::removeOnLayoutChangeListener) }
      containerLayoutListener = null
      containerListenersBound = false
      containerRef = container?.let(::WeakReference)
      if (container != null) {
        val listener =
          View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) {
              scheduleSync()
            }
          }
        containerLayoutListener = listener
        container.addOnLayoutChangeListener(listener)
        containerListenersBound = true
      }
    }
  }

  private fun clearBarListeners(bar: View?) {
    if (bar != null) {
      barLayoutListener?.let(bar::removeOnLayoutChangeListener)
    }
    barLayoutListener = null
    val preDrawHost = preDrawBarRef?.get()
    val listener = preDrawListener
    if (preDrawHost != null && listener != null && preDrawHost.viewTreeObserver.isAlive) {
      preDrawHost.viewTreeObserver.removeOnPreDrawListener(listener)
    }
    preDrawListener = null
    preDrawBarRef = null
    barListenersBound = false
  }

  private fun clearViewListeners() {
    clearBarListeners(barRef?.get())
    fabRef?.get()?.let { old -> fabLayoutListener?.let(old::removeOnLayoutChangeListener) }
    fabLayoutListener = null
    containerRef?.get()?.let { old -> containerLayoutListener?.let(old::removeOnLayoutChangeListener) }
    containerLayoutListener = null
    containerListenersBound = false
    barRef = null
    fabRef = null
    containerRef = null
  }

  private fun readSlotDrawable(slot: View, fieldName: String): Drawable? =
    runCatching {
      val cls = slot.javaClass
      if (cachedSlotClass !== cls) {
        cachedSlotClass = cls
        cachedOutlineField = runCatching { cls.getDeclaredField("outline").apply { isAccessible = true } }.getOrNull()
        cachedFilledField = runCatching { cls.getDeclaredField("filled").apply { isAccessible = true } }.getOrNull()
      }
      val field = if (fieldName == "outline") cachedOutlineField else cachedFilledField
      field?.get(slot) as? Drawable
    }.getOrNull()

  private fun copyDrawable(context: Context, drawable: Drawable?): Drawable? =
    drawable?.constantState?.newDrawable(context.resources)?.mutate() ?: drawable?.mutate()

  internal fun parseColor(raw: String?): Int? {
    if (raw.isNullOrBlank()) return null
    val text = raw.trim()
    if (text.startsWith("#")) {
      return runCatching {
        if (text.length == 9) {
          Color.parseColor("#" + text.substring(7) + text.substring(1, 7))
        } else {
          Color.parseColor(text)
        }
      }.getOrNull()
    }
    if (text.startsWith("rgb", ignoreCase = true)) {
      val inner = text.substringAfter('(').substringBefore(')')
      val parts = inner.split(',', '/').map { it.trim() }.filter { it.isNotEmpty() }
      if (parts.size >= 3) {
        val r = parts[0].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255) ?: return null
        val g = parts[1].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255) ?: return null
        val b = parts[2].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255) ?: return null
        val a =
          if (parts.size >= 4) {
            ((parts[3].toFloatOrNull() ?: 1f) * 255f).roundToInt().coerceIn(0, 255)
          } else {
            255
          }
        return Color.argb(a, r, g, b)
      }
    }
    return null
  }

  private fun dp(context: Context, value: Float): Float =
    value * context.resources.displayMetrics.density

  private fun dpInt(context: Context, value: Float): Int = dp(context, value).roundToInt()

  private fun blendColor(from: Int, to: Int, fraction: Float): Int {
    val t = fraction.coerceIn(0f, 1f)
    val a = (Color.alpha(from) + (Color.alpha(to) - Color.alpha(from)) * t).roundToInt()
    val r = (Color.red(from) + (Color.red(to) - Color.red(from)) * t).roundToInt()
    val g = (Color.green(from) + (Color.green(to) - Color.green(from)) * t).roundToInt()
    val b = (Color.blue(from) + (Color.blue(to) - Color.blue(from)) * t).roundToInt()
    return Color.argb(a, r, g, b)
  }

  private fun withAlpha(color: Int, alpha: Int): Int =
    Color.argb(alpha.coerceIn(0, 255), Color.red(color), Color.green(color), Color.blue(color))

  private fun rubberBand(overshoot: Float, dimension: Float): Float {
    if (overshoot == 0f || dimension <= 0f) return 0f
    val absO = abs(overshoot)
    return sign(overshoot) * (absO * dimension * RUBBER_BAND_CONSTANT) /
      (dimension + RUBBER_BAND_CONSTANT * absO)
  }

  private class Spring1D(initial: Float = 0f) {
    var value: Float = initial
    var target: Float = initial
    var velocity: Float = 0f

    fun snapTo(next: Float) {
      value = next
      target = next
      velocity = 0f
    }

    fun step(
      dtSec: Float,
      stiffness: Float,
      dampingRatio: Float,
      epsilon: Float = 0.001f,
    ): Boolean {
      val dt = dtSec.coerceIn(0f, 0.032f)
      val disp = value - target
      if (abs(disp) <= epsilon && abs(velocity) <= epsilon * 10f) {
        value = target
        velocity = 0f
        return false
      }
      val c = dampingRatio * 2f * sqrt(stiffness)
      val subDt = dt / 2f
      repeat(2) {
        val accel = -stiffness * (value - target) - c * velocity
        velocity += accel * subDt
        value += velocity * subDt
      }
      return if (abs(value - target) <= epsilon && abs(velocity) <= epsilon * 10f) {
        value = target
        velocity = 0f
        false
      } else {
        true
      }
    }
  }

  private class DockRow(context: Context) : LinearLayout(context) {
    private val backdropCapture = GlassBackdropCapture()
    private val optics: GlassOpticsApi33? =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) GlassOpticsApi33() else null
    private val capsule = GlassTabCapsuleView(context, backdropCapture, optics)
    private val orb = ComposeOrbView(context, backdropCapture, optics)
    private var orbShown: Boolean? = null
    private var orbAnim: ValueAnimator? = null
    private var lastOrbHeight = -1

    init {
      orientation = HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      clipChildren = false
      clipToPadding = false
      clipToOutline = false
      visibility = View.GONE
      addView(capsule, LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
      val orbLp =
        LayoutParams(
          dpInt(context, DEFAULT_DOCK_HEIGHT_DP),
          ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { leftMargin = dpInt(context, ORB_GAP_DP) }
      addView(orb, orbLp)
    }

    fun attachBackdropSource(mainRow: LinearLayout) {
      backdropCapture.attach(mainRow, this) {
        capsule.invalidateForBackdrop()
        orb.invalidate()
      }
    }

    fun detachBackdropSource() {
      backdropCapture.detach()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        optics?.release()
      }
    }

    fun applyPalette(palette: GlassPalette) {
      backdropCapture.setFallbackBgColor(palette.pageBg)
      capsule.applyPalette(palette)
      orb.applyPalette(palette)
    }

    fun syncFromNativeBar(bar: View, dockHeightPx: Int) {
      capsule.syncFromNativeBar(bar, dockHeightPx)
    }

    fun hasSelectionMismatch(bar: View): Boolean = capsule.hasSelectionMismatch(bar)

    fun hasOrbMismatch(fab: View?): Boolean = orbShown != isFabShown(fab)

    fun syncOrb(fab: View?, show: Boolean, dockHeightPx: Int, hasConnections: Boolean) {
      if (lastOrbHeight != dockHeightPx) {
        lastOrbHeight = dockHeightPx
        val lp = orb.layoutParams as LayoutParams
        lp.width = dockHeightPx
        lp.height = dockHeightPx
        lp.leftMargin = dpInt(context, ORB_GAP_DP)
        orb.layoutParams = lp
      }
      orb.isEnabled = show && hasConnections && (fab == null || fab.isEnabled)
      orb.contentDescription = fab?.contentDescription ?: AndroidNavigationChrome.composeTitle
      orb.setOnClickListener {
        if (!show || !AndroidNavigationChrome.hasConnections) return@setOnClickListener
        if (fab != null && fab.isAttachedToWindow) {
          fab.callOnClick()
        } else {
          AndroidNavigationChrome.composeCallback?.invoke()
        }
      }
      val targetAlpha = if (hasConnections) 1f else 0.4f
      if (orbShown == show) {
        if (show && orbAnim?.isRunning != true && orb.alpha != targetAlpha) {
          orb.alpha = targetAlpha
        }
        return
      }
      val initial = orbShown == null
      orbShown = show
      orbAnim?.cancel()
      orbAnim = null
      if (initial || isReduceMotionEnabled(context)) {
        orb.alpha = if (show) targetAlpha else 0f
        orb.scaleX = 1f
        orb.scaleY = 1f
        orb.visibility = if (show) View.VISIBLE else View.GONE
        return
      }
      if (show) {
        if (orb.visibility != View.VISIBLE) {
          orb.alpha = 0f
          orb.scaleX = 0.4f
          orb.scaleY = 0.4f
          orb.visibility = View.VISIBLE
        }
        val startAlpha = orb.alpha
        val startScale = orb.scaleX
        orbAnim =
          ValueAnimator.ofFloat(0f, 1f).apply {
            duration = ORB_SHOW_MS
            interpolator = STANDARD_INTERPOLATOR
            addUpdateListener { anim ->
              backdropCapture.markDockOnlyFrame()
              val f = anim.animatedValue as Float
              orb.alpha = startAlpha + (targetAlpha - startAlpha) * f
              val s = startScale + (1f - startScale) * f
              orb.scaleX = s
              orb.scaleY = s
            }
            start()
          }
      } else {
        val startAlpha = orb.alpha
        val startScale = orb.scaleX
        orbAnim =
          ValueAnimator.ofFloat(0f, 1f).apply {
            duration = ORB_HIDE_MS
            interpolator = EXIT_INTERPOLATOR
            addUpdateListener { anim ->
              backdropCapture.markDockOnlyFrame()
              val f = anim.animatedValue as Float
              orb.alpha = startAlpha * (1f - f)
              val s = startScale + (0.4f - startScale) * f
              orb.scaleX = s
              orb.scaleY = s
            }
            addListener(
              object : AnimatorListenerAdapter() {
                private var cancelled = false

                override fun onAnimationCancel(animation: Animator) {
                  cancelled = true
                }

                override fun onAnimationEnd(animation: Animator) {
                  if (!cancelled && orbShown == false) {
                    orb.visibility = View.GONE
                  }
                }
              },
            )
            start()
          }
      }
    }

    fun hideOrbImmediate() {
      orbAnim?.cancel()
      orbAnim = null
      orbShown = false
      orb.visibility = View.GONE
      orb.alpha = 0f
      orb.scaleX = 1f
      orb.scaleY = 1f
      backdropCapture.discard()
    }

    fun cancelAnimations() {
      orbAnim?.cancel()
      orbAnim = null
      orb.cancelAnimations()
      capsule.cancelAnimations()
    }

    override fun onDetachedFromWindow() {
      super.onDetachedFromWindow()
      detachBackdropSource()
    }
  }

  private class TabItemView(context: Context) : LinearLayout(context) {
    val iconWrap = FrameLayout(context)
    val icon =
      ImageView(context).apply {
        scaleType = ImageView.ScaleType.FIT_CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
    val badge =
      TextView(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 9f)
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        setTextColor(Color.WHITE)
        gravity = Gravity.CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        visibility = View.GONE
      }
    val label =
      TextView(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        gravity = Gravity.CENTER
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
        includeFontPadding = false
      }
    var iconsInitialized = false
    var fallbackTitle: String? = null
    var outlineDrawable: Drawable? = null
    var filledDrawable: Drawable? = null
    var rawOutlineRef: Drawable? = null
    var rawFilledRef: Drawable? = null
    private var enlargedState = false

    init {
      orientation = VERTICAL
      gravity = Gravity.CENTER
      isClickable = true
      isFocusable = true
      clipChildren = false
      clipToPadding = false
      val iconSize = dpInt(context, 20f)
      iconWrap.addView(icon, FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER))
      iconWrap.addView(
        badge,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.TOP or Gravity.END,
        ),
      )
      addView(iconWrap, LayoutParams(dpInt(context, 32f), dpInt(context, 22f)))
      addView(
        label,
        LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
          .apply {
            topMargin = dpInt(context, 2f)
            leftMargin = dpInt(context, 2f)
            rightMargin = dpInt(context, 2f)
          },
      )
    }

    fun applyState(selected: Boolean, palette: GlassPalette, enlarged: Boolean = false) {
      val iconColor = if (selected) palette.selectedIcon else palette.unselectedIcon
      val labelColor = if (selected) palette.selected else palette.unselected
      val target = (if (selected) filledDrawable ?: outlineDrawable else outlineDrawable ?: filledDrawable)
      icon.setImageDrawable(target)
      icon.setColorFilter(iconColor)
      label.setTextColor(labelColor)
      isSelected = selected
      val shouldEnlarge = enlarged && !isReduceMotionEnabled(context)
      if (enlargedState != shouldEnlarge) {
        enlargedState = shouldEnlarge
        val s = if (shouldEnlarge) ITEM_HIGHLIGHT_SCALE else 1f
        animate().cancel()
        if (isReduceMotionEnabled(context)) {
          scaleX = 1f
          scaleY = 1f
        } else {
          animate().scaleX(s).scaleY(s).setDuration(if (shouldEnlarge) 140L else 180L).start()
        }
      }
    }

    fun applyBadge(visible: Boolean, text: String?) {
      if (!visible || text == null) {
        badge.visibility = View.GONE
        return
      }
      badge.visibility = View.VISIBLE
      badge.text = text
      val dot = text.isEmpty()
      val min = dpInt(context, if (dot) 6f else 14f)
      badge.minWidth = min
      badge.minHeight = min
      val pad = if (dot) 0 else dpInt(context, 3f)
      badge.setPadding(pad, 0, pad, 0)
      badge.background =
        GradientDrawable().apply {
          cornerRadius = dp(context, 7f)
          setColor(BADGE_COLOR)
        }
    }
  }

  /**
   * Independent rounded glass capsule base backed by AGSL refraction on API 33+ hardware canvases
   * and a clean translucent gradient fallback on older APIs or software rendering.
   */
  private class CapsuleBackdropView(
    context: Context,
    private val capture: GlassBackdropCapture,
    private val optics: GlassOpticsApi33?,
  ) : View(context) {
    private val rect = RectF()
    private val borderRect = RectF()
    private val winLoc = IntArray(2)
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val topArcPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bottomArcPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private var palette: GlassPalette = defaultPalette(false)
    private var cachedWidth = -1
    private var cachedHeight = -1
    private var cachedPalette: GlassPalette? = null

    init {
      elevation = dp(context, 10f)
      outlineProvider =
        object : ViewOutlineProvider() {
          override fun getOutline(view: View, outline: Outline) {
            outline.setRoundRect(0, 0, view.width, view.height, view.height / 2f)
          }
        }
      clipToOutline = false
    }

    fun applyPalette(next: GlassPalette) {
      if (next == cachedPalette && cachedWidth == width && cachedHeight == height) return
      palette = next
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        outlineAmbientShadowColor = if (next.dark) 0x4A000000.toInt() else 0x0B0F172A.toInt()
        outlineSpotShadowColor = if (next.dark) 0x8A000000.toInt() else 0x160F172A.toInt()
      }
      cachedPalette = null
      invalidate()
    }

    private fun ensureShaders(w: Float, h: Float) {
      val wi = w.roundToInt()
      val hi = h.roundToInt()
      if (cachedWidth == wi && cachedHeight == hi && cachedPalette == palette) return
      cachedWidth = wi
      cachedHeight = hi
      cachedPalette = palette
      val topColor = adjustAlphaForApi(palette.barTop)
      val midColor = adjustAlphaForApi(palette.barMid)
      val bottomColor = adjustAlphaForApi(palette.barBottom)
      fillPaint.shader =
        LinearGradient(
          0f,
          0f,
          0f,
          h,
          intArrayOf(topColor, midColor, bottomColor),
          floatArrayOf(0f, 0.48f, 1f),
          Shader.TileMode.CLAMP,
        )
      val inset = dp(context, 12f).coerceAtMost(w * 0.2f)
      val topAlpha = if (palette.dark) 92 else 205
      val botAlpha = if (palette.dark) 42 else 135
      topArcPaint.shader =
        LinearGradient(
          inset,
          0f,
          w - inset,
          0f,
          intArrayOf(
            Color.argb(0, 255, 255, 255),
            Color.argb(topAlpha, 255, 255, 255),
            Color.argb(topAlpha, 255, 255, 255),
            Color.argb(0, 255, 255, 255),
          ),
          floatArrayOf(0f, 0.22f, 0.78f, 1f),
          Shader.TileMode.CLAMP,
        )
      bottomArcPaint.shader =
        LinearGradient(
          inset,
          0f,
          w - inset,
          0f,
          intArrayOf(
            Color.argb(0, 255, 255, 255),
            Color.argb(botAlpha, 255, 255, 255),
            Color.argb(botAlpha, 255, 255, 255),
            Color.argb(0, 255, 255, 255),
          ),
          floatArrayOf(0f, 0.26f, 0.74f, 1f),
          Shader.TileMode.CLAMP,
        )
      rimPaint.strokeWidth = dp(context, 1f).coerceAtLeast(1f)
      rimPaint.color = palette.barBorder
      ringPaint.strokeWidth = dp(context, 0.75f).coerceAtLeast(1f)
      ringPaint.color = palette.barRing
    }

    override fun onDraw(canvas: Canvas) {
      val w = width.toFloat()
      val h = height.toFloat()
      if (w <= 0f || h <= 0f) return
      ensureShaders(w, h)
      val r = h / 2f
      val fallbackRingStroke = dp(context, 0.75f).coerceAtLeast(1f)
      val ringHalf = fallbackRingStroke / 2f
      rect.set(ringHalf, ringHalf, w - ringHalf, h - ringHalf)
      val drewOptics =
        if (
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            optics != null &&
            optics.isAvailable &&
            canvas.isHardwareAccelerated &&
            capture.hasValidCapture
        ) {
          getLocationInWindow(winLoc)
          val parentView = parent as? View
          optics.drawCapsule(
            canvas = canvas,
            width = width,
            height = height,
            density = resources.displayMetrics.density,
            dark = palette.dark,
            capture = capture,
            viewWindowX = winLoc[0],
            viewWindowY = winLoc[1],
            scaleX = (parentView?.scaleX ?: 1f) * scaleX,
            scaleY = (parentView?.scaleY ?: 1f) * scaleY,
          )
        } else {
          false
        }
      if (!drewOptics) {
        canvas.drawRoundRect(rect, r - ringHalf, r - ringHalf, fillPaint)
      }
      val rimInset = dp(context, 1f)
      borderRect.set(rimInset, rimInset, w - rimInset, h - rimInset)
      if (!drewOptics) {
        canvas.drawRoundRect(borderRect, r - rimInset, r - rimInset, rimPaint)
      }
      val ringStroke =
        if (drewOptics) dp(context, 0.5f).coerceAtLeast(1f)
        else fallbackRingStroke
      val ringAlpha =
        if (drewOptics && palette.dark) Color.alpha(palette.barRing).coerceAtMost(0x38)
        else Color.alpha(palette.barRing)
      val activeRingHalf = ringStroke / 2f
      ringPaint.strokeWidth = ringStroke
      ringPaint.alpha = ringAlpha
      rect.set(activeRingHalf, activeRingHalf, w - activeRingHalf, h - activeRingHalf)
      canvas.drawRoundRect(rect, r - activeRingHalf, r - activeRingHalf, ringPaint)
      if (!drewOptics) {
        val arcInset = dp(context, 12f).coerceAtMost(w * 0.2f)
        if (w > arcInset * 2f) {
          canvas.drawRect(arcInset, dp(context, 0.9f), w - arcInset, dp(context, 2.2f), topArcPaint)
          canvas.drawRect(
            arcInset,
            h - dp(context, 1.9f),
            w - arcInset,
            h - dp(context, 0.9f),
            bottomArcPaint,
          )
        }
      }
    }
  }

  /**
   * Unclipped liquid glass droplet that smoothly morphs between a calm frosted pill (morph = 0)
   * and an inflated, crystal-clear refractive droplet overflowing the capsule borders (morph = 1).
   */
  private class LiquidLensView(context: Context) : View(context) {
    private val bodyRect = RectF()
    private val bodyPath = Path()
    private val shadowRect = RectF()
    private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val dispersionPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val topArcPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private val bottomArcPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private var palette: GlassPalette = defaultPalette(false)
    private var cachedBodyH = -1f
    private var cachedMorph = -1f
    private var cachedPalette: GlassPalette? = null

    var morphProgress: Float = 0f
      set(value) {
        val clamped = value.coerceIn(0f, 1.25f)
        if (field == clamped) return
        field = clamped
        invalidate()
      }

    var opticsOverlayActive: Boolean = false
      set(value) {
        if (field == value) return
        field = value
        invalidate()
      }

    var skewX: Float = 0f
      set(value) {
        val clamped = value.coerceIn(-LENS_MAX_SKEW, LENS_MAX_SKEW)
        if (field == clamped) return
        field = clamped
        invalidate()
      }

    init {
      elevation = 0f
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun applyPalette(next: GlassPalette) {
      if (palette == next) return
      palette = next
      cachedPalette = null
      invalidate()
    }

    private fun ensureShaders(rect: RectF, m: Float) {
      val t = m.coerceIn(0f, 1f)
      if (cachedBodyH == rect.height() && abs(cachedMorph - m) < 0.002f && cachedPalette == palette) {
        return
      }
      cachedBodyH = rect.height()
      cachedMorph = m
      cachedPalette = palette
      val restTop = adjustAlphaForApi(palette.lensTop)
      val restBot = adjustAlphaForApi(palette.lensBottom)
      if (t <= 0.01f) {
        bodyPaint.shader =
          LinearGradient(
            rect.left,
            rect.top,
            rect.left,
            rect.bottom,
            intArrayOf(restTop, restBot),
            null,
            Shader.TileMode.CLAMP,
          )
        return
      }
      val clearTop =
        if (palette.dark) Color.argb(92, 226, 240, 255) else Color.argb(214, 255, 255, 255)
      val clearMid =
        if (palette.dark) Color.argb(26, 125, 211, 252) else Color.argb(96, 252, 254, 255)
      val clearBot =
        if (palette.dark) Color.argb(80, 147, 197, 253) else Color.argb(196, 238, 248, 255)
      val restMid = blendColor(restTop, restBot, 0.5f)
      bodyPaint.shader =
        LinearGradient(
          rect.left,
          rect.top,
          rect.left,
          rect.bottom,
          intArrayOf(
            blendColor(restTop, clearTop, t),
            blendColor(restMid, clearMid, t),
            blendColor(restBot, clearBot, t),
          ),
          floatArrayOf(0f, 0.5f, 1f),
          Shader.TileMode.CLAMP,
        )
      // Subtle cyan-blue / warm-white optical dispersion rim fading in as the droplet inflates.
      val dispLeft =
        if (palette.dark) Color.argb((74 * t).roundToInt(), 125, 211, 252)
        else Color.argb((72 * t).roundToInt(), 56, 189, 248)
      val dispRight =
        if (palette.dark) Color.argb((66 * t).roundToInt(), 224, 242, 254)
        else Color.argb((66 * t).roundToInt(), 147, 197, 253)
      dispersionPaint.strokeWidth = dp(context, 1.35f + 0.9f * t)
      dispersionPaint.shader =
        LinearGradient(
          rect.left,
          rect.top,
          rect.right,
          rect.bottom,
          intArrayOf(dispLeft, Color.argb(0, 255, 255, 255), dispRight),
          floatArrayOf(0f, 0.5f, 1f),
          Shader.TileMode.CLAMP,
        )
      val specularRim =
        if (palette.dark) Color.argb(145, 255, 255, 255) else Color.argb(252, 255, 255, 255)
      rimPaint.strokeWidth = dp(context, 0.75f + 0.45f * t).coerceAtLeast(1f)
      rimPaint.color = blendColor(palette.lensBorder, specularRim, t * 0.85f)

      val topArcAlpha =
        if (palette.dark) (40 + 150 * t).roundToInt() else (110 + 145 * t).roundToInt()
      topArcPaint.strokeWidth = dp(context, 1.1f + 0.85f * t)
      topArcPaint.shader =
        LinearGradient(
          rect.left + rect.height() * 0.28f,
          rect.top,
          rect.right - rect.height() * 0.28f,
          rect.top,
          intArrayOf(
            Color.argb(0, 255, 255, 255),
            Color.argb(topArcAlpha, 255, 255, 255),
            Color.argb(topArcAlpha, 255, 255, 255),
            Color.argb(0, 255, 255, 255),
          ),
          floatArrayOf(0f, 0.25f, 0.75f, 1f),
          Shader.TileMode.CLAMP,
        )

      val botArcAlpha =
        if (palette.dark) (22 + 100 * t).roundToInt() else (60 + 125 * t).roundToInt()
      bottomArcPaint.strokeWidth = dp(context, 0.9f + 0.6f * t)
      bottomArcPaint.shader =
        LinearGradient(
          rect.left + rect.height() * 0.3f,
          rect.bottom,
          rect.right - rect.height() * 0.3f,
          rect.bottom,
          intArrayOf(
            Color.argb(0, 255, 255, 255),
            Color.argb(botArcAlpha, 255, 255, 255),
            Color.argb(botArcAlpha, 255, 255, 255),
            Color.argb(0, 255, 255, 255),
          ),
          floatArrayOf(0f, 0.28f, 0.72f, 1f),
          Shader.TileMode.CLAMP,
        )
    }

    override fun onDraw(canvas: Canvas) {
      val w = width.toFloat()
      val h = height.toFloat()
      val bleedX = dp(context, LENS_BLEED_X_DP)
      val bleedY = dp(context, LENS_BLEED_Y_DP)
      if (w <= bleedX * 2f || h <= bleedY * 2f) return
      val t = morphProgress.coerceIn(0f, 1.25f)
      val bulgeX = dp(context, LENS_BULGE_PAD_X_DP) * t
      val bulgeY = dp(context, LENS_BULGE_PAD_Y_DP) * t
      bodyRect.set(
        bleedX - bulgeX,
        bleedY - bulgeY,
        w - bleedX + bulgeX,
        h - bleedY + bulgeY,
      )
      val r = bodyRect.height() / 2f
      ensureShaders(bodyRect, t)

      val skewSave =
        if (abs(skewX) > 0.0005f) {
          val s = canvas.save()
          canvas.translate(w / 2f, h / 2f)
          canvas.skew(skewX, 0f)
          canvas.translate(-w / 2f, -h / 2f)
          s
        } else {
          -1
        }
      try {
        if (t <= 0.01f) {
          bodyPaint.alpha = 255
          canvas.drawRoundRect(bodyRect, r, r, bodyPaint)
          return
        }

        // Clip out the droplet body in light mode so shadows only frame the perimeter and never gray out the glass center.
        val shadowBoost = t.coerceIn(0f, 1f)
        val baseShadowAlpha = if (palette.dark) 36 else 4
        val liftShadowAlpha = if (palette.dark) 48 else 8
        val shadowRgb = if (palette.dark) Color.rgb(15, 23, 42) else Color.rgb(30, 58, 110)
        val shadowSave =
          if (!palette.dark) {
            bodyPath.rewind()
            bodyPath.addRoundRect(bodyRect, r, r, Path.Direction.CW)
            val save = canvas.save()
            canvas.clipOutPath(bodyPath)
            save
          } else {
            -1
          }
        for (layer in 0..2) {
          val spread = dp(context, (1.5f + layer * 2.2f) * (0.45f + 0.75f * shadowBoost))
          val dy = dp(context, (1f + layer * 1.4f) * (0.5f + 0.7f * shadowBoost))
          shadowRect.set(
            bodyRect.left - spread * 0.55f,
            bodyRect.top + dy - spread * 0.2f,
            bodyRect.right + spread * 0.55f,
            bodyRect.bottom + dy + spread * 0.65f,
          )
          val alpha = ((baseShadowAlpha + liftShadowAlpha * shadowBoost) * (1f - layer * 0.28f)).roundToInt()
          shadowPaint.color = withAlpha(shadowRgb, alpha.coerceIn(0, 120))
          canvas.drawRoundRect(shadowRect, r + spread * 0.5f, r + spread * 0.5f, shadowPaint)
        }
        if (shadowSave >= 0) {
          canvas.restoreToCount(shadowSave)
        }

        if (opticsOverlayActive) {
          val restFade = (1f - shadowBoost * 3.5f).coerceIn(0f, 1f)
          if (restFade > 0.01f) {
            bodyPaint.alpha = (255f * restFade).roundToInt()
            canvas.drawRoundRect(bodyRect, r, r, bodyPaint)
            bodyPaint.alpha = 255
          }
          return
        }

        bodyPaint.alpha = 255
        canvas.drawRoundRect(bodyRect, r, r, bodyPaint)
        if (shadowBoost > 0.02f) {
          canvas.drawRoundRect(bodyRect, r, r, dispersionPaint)
        }
        canvas.drawRoundRect(bodyRect, r, r, rimPaint)

        val arcInset = bodyRect.height() * 0.30f
        if (bodyRect.width() > arcInset * 2f) {
          canvas.drawLine(
            bodyRect.left + arcInset,
            bodyRect.top + dp(context, 1.3f),
            bodyRect.right - arcInset,
            bodyRect.top + dp(context, 1.3f),
            topArcPaint,
          )
          canvas.drawLine(
            bodyRect.left + arcInset,
            bodyRect.bottom - dp(context, 1.2f),
            bodyRect.right - arcInset,
            bodyRect.bottom - dp(context, 1.2f),
            bottomArcPaint,
          )
        }
      } finally {
        if (skewSave >= 0) {
          canvas.restoreToCount(skewSave)
        }
      }
    }
  }

  private class TabItemsRow(
    context: Context,
    private val optics: GlassOpticsApi33?,
  ) : LinearLayout(context) {
    init {
      orientation = HORIZONTAL
    }

    override fun dispatchDraw(canvas: Canvas) {
      if (
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          optics != null &&
          optics.isAvailable &&
          canvas.isHardwareAccelerated &&
          isHardwareAccelerated
      ) {
        optics.recordAndDrawItems(canvas, width, height) { rc -> super.dispatchDraw(rc) }
      } else {
        super.dispatchDraw(canvas)
      }
    }
  }

  private class GlassTabCapsuleView(
    context: Context,
    private val capture: GlassBackdropCapture,
    private val optics: GlassOpticsApi33?,
  ) : FrameLayout(context) {
    private val backdrop = CapsuleBackdropView(context, capture, optics)
    private val lens = LiquidLensView(context)
    private val itemsRow = TabItemsRow(context, optics)
    private val lensOverlay =
      object : View(context) {
        override fun onDraw(canvas: Canvas) {
          drawLensOverlay(canvas, -left.toFloat(), -top.toFloat())
        }
      }.apply {
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        isClickable = false
        isFocusable = false
      }
    private val updateLensGeometryRunnable = Runnable {
      if (isAttachedToWindow) updateLensGeometry()
    }
    private val capsuleLoc = IntArray(2)
    private val itemViews = mutableListOf<TabItemView>()
    private var nativeRowRef: WeakReference<LinearLayout>? = null
    private var palette: GlassPalette = defaultPalette(false)
    private var lastHeightPx = -1
    private var selectedIndex = -1
    private var activeHighlightIndex = -1
    private var lensLaidOutWidth = -1
    private var overlayHadContent = false

    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private var velocityTracker: VelocityTracker? = null
    private var activePointerId = MotionEvent.INVALID_POINTER_ID
    private var gestureActive = false
    private var dragging = false
    private var holding = false
    private var downX = 0f
    private var downSlot = -1
    private var grabOffset = 0f
    private var lastMoveX = 0f
    private var lastMoveTimeMs = 0L
    private var idleSinceMoveSec = 0f
    private var smoothedVx = 0f
    private var prevSmoothedVx = 0f
    private var pendingHoldSlide = false
    private val holdSlideRunnable = Runnable {
      pendingHoldSlide = false
      if (gestureActive && !dragging && downSlot in itemViews.indices) {
        val targetCenter = slotCenterInCapsule(downSlot)
        lensXSpring.target = targetCenter
        grabOffset = downX - targetCenter
        updateActiveHighlight(downSlot, haptic = downSlot != activeHighlightIndex)
        ensurePhysicsRunning()
      }
    }

    private val lensXSpring = Spring1D(0f)
    private val morphSpring = Spring1D(0f)
    private val stretchSpring = Spring1D(0f)
    private val skewSpring = Spring1D(0f)
    private val capsuleScaleSpring = Spring1D(1f)
    private val capsuleOffsetXSpring = Spring1D(0f)
    private val capsuleStretchXSpring = Spring1D(0f)
    private var physicsRunning = false
    private var lastFrameNanos = 0L
    private val frameCallback =
      object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
          if (!physicsRunning) return
          val dtSec =
            if (lastFrameNanos == 0L) 1f / 60f
            else ((frameTimeNanos - lastFrameNanos) / 1_000_000_000f).coerceIn(0.001f, 0.032f)
          lastFrameNanos = frameTimeNanos
          val moving = stepPhysics(dtSec)
          if (moving) {
            Choreographer.getInstance().postFrameCallback(this)
          } else {
            physicsRunning = false
            lastFrameNanos = 0L
          }
        }
      }

    init {
      clipChildren = false
      clipToPadding = false
      clipToOutline = false
      val pad = dpInt(context, CAPSULE_PAD_DP)
      backdrop.translationZ = 0f
      addView(
        backdrop,
        LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
      )
      val bleedX = dpInt(context, LENS_BLEED_X_DP)
      val bleedY = dpInt(context, LENS_BLEED_Y_DP)
      // backdrop carries 10dp elevation shadow, so lens and itemsRow must sit strictly above 10dp Z.
      lens.translationZ = dp(context, 11f)
      addView(
        lens,
        LayoutParams(
          bleedX * 2,
          bleedY * 2,
          Gravity.START or Gravity.CENTER_VERTICAL,
        ).apply {
          leftMargin = pad - bleedX
        },
      )
      // Keep tab icons and labels strictly above the translucent overflowing droplet.
      itemsRow.translationZ = dp(context, 14f)
      itemsRow.clipChildren = false
      itemsRow.clipToPadding = false
      addView(
        itemsRow,
        LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
          .apply {
            leftMargin = pad
            rightMargin = pad
            topMargin = pad
            bottomMargin = pad
          },
      )
      itemsRow.bringToFront()
      // Overlay sits strictly above itemsRow (14dp) so HWUI composites the refracted droplet on top without ghosting.
      lensOverlay.translationZ = dp(context, 16f)
      addView(
        lensOverlay,
        LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
          .apply {
            leftMargin = -bleedX
            rightMargin = -bleedX
            topMargin = -bleedY
            bottomMargin = -bleedY
          },
      )
      lensOverlay.bringToFront()
    }

    fun invalidateForBackdrop() {
      backdrop.invalidate()
      if (
        morphSpring.value > 0.01f ||
          abs(stretchSpring.value) > 0.008f ||
          abs(skewSpring.value) > 0.003f ||
          overlayHadContent
      ) {
        lensOverlay.invalidate()
      }
    }

    private fun drawLensOverlay(canvas: Canvas, offsetX: Float, offsetY: Float) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
      val opt = optics ?: return
      if (!opt.isAvailable || !canvas.isHardwareAccelerated || !capture.hasValidCapture) return
      if (isReduceMotionEnabled(context) || lens.visibility != View.VISIBLE) return
      val m = morphSpring.value.coerceIn(0f, 1.25f)
      val stretch = stretchSpring.value.coerceIn(LENS_MIN_STRETCH, LENS_MAX_STRETCH)
      val skew = skewSpring.value.coerceIn(-LENS_MAX_SKEW, LENS_MAX_SKEW)
      val dropletActive = m > 0.01f || abs(stretch) > 0.008f || abs(skew) > 0.003f
      if (!dropletActive || lens.width <= 0 || lens.height <= 0) return

      val bleedX = dp(context, LENS_BLEED_X_DP)
      val bleedY = dp(context, LENS_BLEED_Y_DP)
      val bulgeX = dp(context, LENS_BULGE_PAD_X_DP) * m
      val bulgeY = dp(context, LENS_BULGE_PAD_Y_DP) * m
      val localL = bleedX - bulgeX
      val localT = bleedY - bulgeY
      val localR = lens.width - bleedX + bulgeX
      val localB = lens.height - bleedY + bulgeY
      val px = lens.pivotX
      val py = lens.pivotY
      val sx = lens.scaleX
      val sy = lens.scaleY
      val dropLeft = lens.left + lens.translationX + px + (localL - px) * sx
      val dropTop = lens.top + lens.translationY + py + (localT - py) * sy
      val dropRight = lens.left + lens.translationX + px + (localR - px) * sx
      val dropBottom = lens.top + lens.translationY + py + (localB - py) * sy
      val dropWidth = (dropRight - dropLeft).roundToInt()
      val dropHeight = (dropBottom - dropTop).roundToInt()
      if (dropWidth < 2 || dropHeight < 2) return

      val slotW = slotWidthPx()
      val innerH = (height - 2 * dpInt(context, CAPSULE_PAD_DP)).toFloat()
      val baseWidth = (slotW + dp(context, LENS_BULGE_PAD_X_DP) * 2f).roundToInt().coerceAtLeast(2)
      val baseHeight = (innerH + dp(context, LENS_BULGE_PAD_Y_DP) * 2f).roundToInt().coerceAtLeast(2)

      getLocationInWindow(capsuleLoc)
      val save = canvas.save()
      canvas.translate(offsetX, offsetY)
      opt.drawDynamicDroplet(
        canvas = canvas,
        dropLeft = dropLeft,
        dropTop = dropTop,
        dropWidth = dropWidth,
        dropHeight = dropHeight,
        baseWidth = baseWidth,
        baseHeight = baseHeight,
        morphProgress = m,
        stretch = stretch,
        skewX = skew,
        density = resources.displayMetrics.density,
        dark = palette.dark,
        capture = capture,
        capsuleWindowX = capsuleLoc[0],
        capsuleWindowY = capsuleLoc[1],
        capsuleWidth = width,
        capsuleHeight = height,
        capsuleScaleX = scaleX,
        capsuleScaleY = scaleY,
        itemsLeft = itemsRow.left.toFloat(),
        itemsTop = itemsRow.top.toFloat(),
        drawCapsuleBackdrop = { rc -> opt.drawRecordedCapsuleInto(rc) },
      )
      canvas.restoreToCount(save)
    }

    fun applyPalette(next: GlassPalette) {
      palette = next
      backdrop.applyPalette(next)
      lens.applyPalette(next)
      val highlight = if (activeHighlightIndex in itemViews.indices) activeHighlightIndex else selectedIndex
      for (i in itemViews.indices) {
        itemViews[i].applyState(
          selected = i == highlight,
          palette = next,
          enlarged = (holding || dragging) && i == highlight,
        )
      }
    }

    fun hasSelectionMismatch(bar: View): Boolean {
      if (gestureActive) return false
      val row = (bar as? ViewGroup)?.getChildAt(0) as? LinearLayout ?: return false
      var nativeSelected = -1
      for (i in 0 until row.childCount) {
        if (row.getChildAt(i).isSelected) {
          nativeSelected = i
          break
        }
      }
      return nativeSelected != selectedIndex || row.childCount != itemViews.size
    }

    fun syncFromNativeBar(bar: View, dockHeightPx: Int) {
      if (lastHeightPx != dockHeightPx) {
        lastHeightPx = dockHeightPx
        lensLaidOutWidth = -1
      }
      val row = (bar as? ViewGroup)?.getChildAt(0) as? LinearLayout ?: return
      nativeRowRef = WeakReference(row)
      val count = row.childCount
      if (count != itemViews.size) {
        itemsRow.removeAllViews()
        itemViews.clear()
        selectedIndex = -1
        activeHighlightIndex = -1
        for (i in 0 until count) {
          val itemView = TabItemView(context)
          val slotIndex = i
          itemView.setOnClickListener {
            commitSlot(slotIndex, animate = true)
          }
          itemsRow.addView(
            itemView,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f),
          )
          itemViews.add(itemView)
        }
        lensLaidOutWidth = -1
      }

      var nativeSelected = -1
      for (i in 0 until count) {
        val slot = row.getChildAt(i)
        val itemView = itemViews[i]
        val title = slot.contentDescription?.toString().orEmpty()
        if (itemView.label.text.toString() != title) {
          itemView.label.text = title
          itemView.contentDescription = title
        }
        val rawOutline = readSlotDrawable(slot, "outline")
        val rawFilled = readSlotDrawable(slot, "filled")
        val usesFallback = rawOutline == null && rawFilled == null
        if (
          !itemView.iconsInitialized ||
            itemView.rawOutlineRef !== rawOutline ||
            itemView.rawFilledRef !== rawFilled ||
            (usesFallback && itemView.fallbackTitle != title)
        ) {
          itemView.iconsInitialized = true
          itemView.rawOutlineRef = rawOutline
          itemView.rawFilledRef = rawFilled
          itemView.fallbackTitle = if (usesFallback) title else null
          val fallback = fallbackIcon(title, i)
          itemView.outlineDrawable = copyDrawable(context, rawOutline ?: fallback)
          itemView.filledDrawable = copyDrawable(context, rawFilled ?: rawOutline ?: fallback)
        }
        val badgeView = (slot as? ViewGroup)?.getChildAt(0) as? TextView
        itemView.applyBadge(
          badgeView?.visibility == View.VISIBLE,
          badgeView?.text?.toString(),
        )
        if (slot.isSelected) nativeSelected = i
      }

      if (isInLayout) {
        removeCallbacks(updateLensGeometryRunnable)
        post(updateLensGeometryRunnable)
      } else {
        updateLensGeometry()
      }
      if (!gestureActive) {
        if (nativeSelected != selectedIndex) {
          moveLensTo(nativeSelected, animate = isLaidOut && selectedIndex >= 0)
        } else {
          val highlight =
            if (activeHighlightIndex in itemViews.indices) activeHighlightIndex else selectedIndex
          for (i in itemViews.indices) {
            itemViews[i].applyState(
              selected = i == highlight,
              palette = palette,
              enlarged = false,
            )
          }
        }
      }
    }

    private fun fallbackIcon(title: String, index: Int): Drawable? {
      val name = fallbackIconName(title, index) ?: return null
      val id = context.resources.getIdentifier(name, "drawable", context.packageName)
      if (id == 0) return null
      return context.resources.getDrawable(id, context.theme)?.mutate()
    }

    private fun slotWidthPx(): Float {
      if (itemViews.isEmpty()) return 0f
      val inner = width - 2 * dpInt(context, CAPSULE_PAD_DP)
      return if (inner > 0) inner / itemViews.size.toFloat() else 0f
    }

    private fun slotCenterInCapsule(index: Int): Float {
      val slotW = slotWidthPx()
      if (slotW <= 0f) return 0f
      return dpInt(context, CAPSULE_PAD_DP) + (index + 0.5f) * slotW
    }

    private fun indexAtX(x: Float): Int {
      if (itemViews.isEmpty()) return -1
      val slotW = slotWidthPx()
      if (slotW <= 0f) return 0
      val pad = dpInt(context, CAPSULE_PAD_DP).toFloat()
      return ((x - pad) / slotW).toInt().coerceIn(0, itemViews.size - 1)
    }

    private fun minLensCenterX(): Float = slotCenterInCapsule(0)

    private fun maxLensCenterX(): Float = slotCenterInCapsule(itemViews.lastIndex)

    private fun applyLensVisuals() {
      capture.markDockOnlyFrame()
      val slotW = slotWidthPx()
      val pad = dpInt(context, CAPSULE_PAD_DP)
      if (slotW > 0f) {
        val baseCenter = pad + slotW / 2f
        lens.translationX = lensXSpring.value - baseCenter
      }
      val m = morphSpring.value.coerceIn(0f, 1.25f)
      val reduceMotion = isReduceMotionEnabled(context)
      val stretch = if (reduceMotion) 0f else stretchSpring.value.coerceIn(LENS_MIN_STRETCH, LENS_MAX_STRETCH)
      val skew = if (reduceMotion) 0f else skewSpring.value.coerceIn(-LENS_MAX_SKEW, LENS_MAX_SKEW)
      val dropletActive = m > 0.01f || abs(stretch) > 0.008f || abs(skew) > 0.003f
      val overlayActive =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          optics != null &&
          optics.isAvailable &&
          isHardwareAccelerated &&
          capture.hasValidCapture &&
          !reduceMotion
      lens.opticsOverlayActive = overlayActive
      lens.morphProgress = if (reduceMotion) 0f else m
      lens.skewX = skew
      val prevScaleX = scaleX
      val prevScaleY = scaleY
      val prevTranslationX = translationX
      if (reduceMotion) {
        lens.scaleX = 1f
        lens.scaleY = 1f
        scaleX = 1f
        scaleY = 1f
        translationX = 0f
      } else {
        val baseSx = 1f + (LENS_HOLD_SCALE_X - 1f) * m
        val baseSy = 1f + (LENS_HOLD_SCALE_Y - 1f) * m
        val baseArea = baseSx * baseSy
        // Area-preserving squash & stretch: pulling wide flattens, wall compression / brake narrows and pops tall.
        val minSxForArea = maxOf(0.86f, baseArea / 1.66f)
        val maxSxForArea = minOf(1.64f, baseArea / 0.92f)
        val nextSx = (baseSx + stretch).coerceIn(minSxForArea, maxOf(minSxForArea, maxSxForArea))
        val nextSy = baseArea / nextSx
        lens.scaleX = nextSx
        lens.scaleY = nextSy
        val capStretch = capsuleStretchXSpring.value
        scaleX = capsuleScaleSpring.value + capStretch
        scaleY = capsuleScaleSpring.value
        translationX = capsuleOffsetXSpring.value
      }
      val transformChanged =
        abs(scaleX - prevScaleX) > 0.0005f ||
          abs(scaleY - prevScaleY) > 0.0005f ||
          abs(translationX - prevTranslationX) > 0.0005f ||
          (prevScaleX != 1f && scaleX == 1f) ||
          (prevScaleY != 1f && scaleY == 1f)
      if (transformChanged) {
        backdrop.invalidate()
      }
      val shouldShowOverlay = overlayActive && dropletActive
      if (shouldShowOverlay || overlayHadContent) {
        overlayHadContent = shouldShowOverlay
        lensOverlay.invalidate()
      }
    }

    private fun stepPhysics(dtSec: Float): Boolean {
      var moving = false
      if (!dragging) {
        val xStiffness = if (holding) 460f else 380f
        val xDamping = if (holding) 0.58f else 0.50f
        if (lensXSpring.step(dtSec, xStiffness, xDamping, epsilon = 0.25f)) moving = true
        stretchSpring.target = 0f
        skewSpring.target = 0f
      } else {
        idleSinceMoveSec += dtSec
        if (idleSinceMoveSec > STATIONARY_STRETCH_DELAY_SEC) {
          val decay = exp(-dtSec * STATIONARY_DECAY_RATE)
          smoothedVx *= decay
          stretchSpring.target *= decay
          skewSpring.target *= decay
          if (abs(stretchSpring.target) < 0.001f) stretchSpring.target = 0f
          if (abs(skewSpring.target) < 0.001f) skewSpring.target = 0f
          if (stretchSpring.target == 0f && skewSpring.target == 0f) {
            smoothedVx = 0f
          }
        }
      }
      val morphStiff = 340f
      val morphDamp = if (morphSpring.target > morphSpring.value) 0.46f else 0.56f
      if (morphSpring.step(dtSec, morphStiff, morphDamp, epsilon = 0.004f)) moving = true
      if (stretchSpring.step(dtSec, 260f, 0.40f, epsilon = 0.001f)) moving = true
      if (skewSpring.step(dtSec, 220f, 0.36f, epsilon = 0.001f)) moving = true
      if (
        dragging &&
          (abs(smoothedVx) > 0.5f ||
            abs(stretchSpring.target) > 0.0005f ||
            abs(stretchSpring.value) > 0.001f ||
            abs(stretchSpring.velocity) > 0.01f ||
            abs(skewSpring.target) > 0.0005f ||
            abs(skewSpring.value) > 0.001f ||
            abs(skewSpring.velocity) > 0.005f)
      ) {
        moving = true
      }
      if (capsuleScaleSpring.step(dtSec, 340f, 0.72f, epsilon = 0.001f)) moving = true
      if (capsuleOffsetXSpring.step(dtSec, 380f, 0.74f, epsilon = 0.15f)) moving = true
      if (capsuleStretchXSpring.step(dtSec, 380f, 0.74f, epsilon = 0.001f)) moving = true
      applyLensVisuals()
      return moving
    }

    private fun ensurePhysicsRunning() {
      if (physicsRunning) return
      physicsRunning = true
      lastFrameNanos = 0L
      Choreographer.getInstance().postFrameCallback(frameCallback)
    }

    private fun updateActiveHighlight(index: Int, haptic: Boolean) {
      if (index !in itemViews.indices) return
      if (activeHighlightIndex != index && haptic) {
        performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
        if (!isReduceMotionEnabled(context)) {
          stretchSpring.velocity -= 1.8f
          // Top lags forward slightly when the bottom briefly catches on a tab boundary.
          skewSpring.velocity += if (smoothedVx >= 0f) -0.7f else 0.7f
        }
      }
      activeHighlightIndex = index
      val enlarge = holding || dragging
      for (i in itemViews.indices) {
        itemViews[i].applyState(
          selected = i == activeHighlightIndex,
          palette = palette,
          enlarged = enlarge && i == activeHighlightIndex,
        )
      }
    }

    private fun commitSlot(index: Int, animate: Boolean, transferVx: Float = 0f) {
      if (index !in itemViews.indices) return
      val nativeSlot = nativeRowRef?.get()?.getChildAt(index)
      if (index != selectedIndex) {
        nativeSlot?.performClick()
      }
      moveLensTo(index, animate = animate, transferVx = transferVx)
    }

    private fun moveLensTo(index: Int, animate: Boolean, transferVx: Float = 0f) {
      if (index !in itemViews.indices) {
        selectedIndex = -1
        activeHighlightIndex = -1
        lens.visibility = View.INVISIBLE
        return
      }
      val previousIndex = selectedIndex
      selectedIndex = index
      activeHighlightIndex = index
      lens.visibility = View.VISIBLE
      for (i in itemViews.indices) {
        itemViews[i].applyState(selected = i == selectedIndex, palette = palette, enlarged = false)
      }
      val targetX = slotCenterInCapsule(index)
      if (targetX <= 0f) return
      if (!animate || isReduceMotionEnabled(context)) {
        lensXSpring.snapTo(targetX)
        morphSpring.snapTo(0f)
        stretchSpring.snapTo(0f)
        skewSpring.snapTo(0f)
        capsuleScaleSpring.snapTo(1f)
        capsuleOffsetXSpring.snapTo(0f)
        capsuleStretchXSpring.snapTo(0f)
        applyLensVisuals()
        return
      }
      lensXSpring.target = targetX
      if (transferVx != 0f) {
        val maxTransfer = dp(context, 1200f)
        lensXSpring.velocity = transferVx.coerceIn(-maxTransfer, maxTransfer)
        stretchSpring.velocity -= (1.5f + abs(transferVx) / dp(context, 700f)).coerceAtMost(3.6f)
        // Bottom stops on release so the top whips forward along the travel direction (negative skew for right drag).
        skewSpring.velocity -= (transferVx / dp(context, 1500f)).coerceIn(-1.4f, 1.4f)
      } else if (previousIndex != index && previousIndex >= 0) {
        // Brief liquid stretch and inertia tilt pulse on quick tap transitions.
        val dist = abs(targetX - lensXSpring.value)
        val pulse = (dist / dp(context, 220f)).coerceIn(0.04f, 0.14f)
        stretchSpring.value = maxOf(stretchSpring.value, pulse)
        skewSpring.velocity += if (targetX >= lensXSpring.value) 0.8f else -0.8f
      }
      morphSpring.target = 0f
      stretchSpring.target = 0f
      skewSpring.target = 0f
      capsuleScaleSpring.target = 1f
      capsuleOffsetXSpring.target = 0f
      capsuleStretchXSpring.target = 0f
      ensurePhysicsRunning()
    }

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = itemViews.isNotEmpty()

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      if (itemViews.isEmpty()) return false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          removeCallbacks(holdSlideRunnable)
          velocityTracker?.recycle()
          velocityTracker = VelocityTracker.obtain().also { it.addMovement(event) }
          activePointerId = event.getPointerId(0)
          val pointerX = event.getX(0)
          gestureActive = true
          dragging = false
          holding = true
          downX = pointerX
          lastMoveX = pointerX
          lastMoveTimeMs = event.eventTime
          idleSinceMoveSec = 0f
          smoothedVx = 0f
          prevSmoothedVx = 0f
          downSlot = indexAtX(pointerX)
          val currentCenter =
            if (lensXSpring.value > 0f) lensXSpring.value else slotCenterInCapsule(selectedIndex.coerceAtLeast(0))
          lensXSpring.value = currentCenter
          val slotW = slotWidthPx().coerceAtLeast(1f)
          // Preserve grab offset when touching on the current droplet; otherwise gently slide toward finger on hold.
          val onCurrentLens = abs(pointerX - currentCenter) <= slotW * 0.6f
          grabOffset = if (onCurrentLens) pointerX - currentCenter else 0f
          if (!onCurrentLens && downSlot in itemViews.indices) {
            pendingHoldSlide = true
            postDelayed(holdSlideRunnable, HOLD_SLIDE_DELAY_MS)
          } else {
            pendingHoldSlide = false
            updateActiveHighlight(activeHighlightIndex.coerceAtLeast(selectedIndex), haptic = false)
          }
          if (!isReduceMotionEnabled(context)) {
            morphSpring.target = 1f
            stretchSpring.velocity -= 2.0f
            capsuleScaleSpring.target = CAPSULE_HOLD_SCALE
            ensurePhysicsRunning()
          }
          parent?.requestDisallowInterceptTouchEvent(true)
          return true
        }
        MotionEvent.ACTION_POINTER_DOWN -> {
          // Keep tracking the original active pointer; ignore secondary fingers.
          if (gestureActive && activePointerId != MotionEvent.INVALID_POINTER_ID) {
            velocityTracker?.addMovement(event)
            return true
          }
          return false
        }
        MotionEvent.ACTION_MOVE -> {
          if (!gestureActive || activePointerId == MotionEvent.INVALID_POINTER_ID) return false
          val pointerIndex = event.findPointerIndex(activePointerId)
          if (pointerIndex < 0) return true
          val pointerX = event.getX(pointerIndex)
          velocityTracker?.addMovement(event)
          val dx = pointerX - downX
          if (!dragging && abs(dx) > touchSlop) {
            dragging = true
            removeCallbacks(holdSlideRunnable)
            if (pendingHoldSlide) {
              pendingHoldSlide = false
              val currentCenter = lensXSpring.value
              // Blend grab offset smoothly when initiating drag off a non-selected tab.
              grabOffset = (downX - currentCenter).coerceIn(-slotWidthPx() * 0.25f, slotWidthPx() * 0.25f)
            }
          }
          if (dragging) {
            val dtMs = (event.eventTime - lastMoveTimeMs).coerceAtLeast(1L)
            val instVx = (pointerX - lastMoveX) / (dtMs / 1000f)
            if (abs(pointerX - lastMoveX) > 0.01f) {
              idleSinceMoveSec = 0f
            }
            val prevVx = prevSmoothedVx
            smoothedVx = smoothedVx * 0.45f + instVx * 0.55f
            prevSmoothedVx = smoothedVx
            lastMoveX = pointerX
            lastMoveTimeMs = event.eventTime

            val rawCenter = pointerX - grabOffset
            val minX = minLensCenterX()
            val maxX = maxLensCenterX()
            val clampedCenter = rawCenter.coerceIn(minX, maxX)
            val overshoot =
              when {
                rawCenter < minX -> rawCenter - minX
                rawCenter > maxX -> rawCenter - maxX
                else -> 0f
              }
            val rbDim = dp(context, 42f)
            val displayCenter =
              if (overshoot != 0f && !isReduceMotionEnabled(context)) {
                clampedCenter + rubberBand(overshoot, rbDim)
              } else {
                clampedCenter
              }
            lensXSpring.snapTo(displayCenter)
            if (!isReduceMotionEnabled(context)) {
              if (overshoot != 0f) {
                // Wall compression: pushing past the first/last tab squeezes narrow/tall and leans into the wall.
                val edgeCompression = (abs(overshoot) / dp(context, 56f)).coerceIn(0f, 1f)
                stretchSpring.target = -0.22f * edgeCompression
                val wallSign = if (overshoot > 0f) 1f else -1f
                skewSpring.target =
                  (-wallSign * 0.06f * edgeCompression).coerceIn(-LENS_SKEW_TARGET_MAX, LENS_SKEW_TARGET_MAX)
              } else {
                // Android Canvas.skew(sx, 0) applies x' = x + sx*(y-cy), so positive sx lags the top left when dragging right.
                stretchSpring.target =
                  (abs(smoothedVx) / dp(context, 1550f)).coerceIn(0f, LENS_MAX_STRETCH)
                skewSpring.target =
                  (smoothedVx / dp(context, 2800f)).coerceIn(-LENS_SKEW_TARGET_MAX, LENS_SKEW_TARGET_MAX)
              }
              val reversal = prevVx * smoothedVx < 0f && abs(smoothedVx - prevVx) > dp(context, 180f)
              val hardBrake = abs(smoothedVx) < abs(prevVx) * 0.55f && abs(prevVx - smoothedVx) > dp(context, 220f)
              if (reversal) {
                stretchSpring.velocity -= 2.2f
              } else if (hardBrake) {
                stretchSpring.velocity -= 1.2f
              }
              val maxShift = dp(context, CAPSULE_MAX_SHIFT_DP)
              capsuleOffsetXSpring.target =
                rubberBand(overshoot, dp(context, 24f)).coerceIn(-maxShift, maxShift)
              capsuleStretchXSpring.target =
                (abs(overshoot) / dp(context, 120f)).coerceIn(0f, CAPSULE_MAX_STRETCH)
            }
            val hovered = indexAtX(clampedCenter)
            updateActiveHighlight(hovered, haptic = true)
            applyLensVisuals()
            ensurePhysicsRunning()
          }
          return true
        }
        MotionEvent.ACTION_POINTER_UP -> {
          if (!gestureActive || activePointerId == MotionEvent.INVALID_POINTER_ID) return false
          val upIndex = event.actionIndex
          if (event.getPointerId(upIndex) != activePointerId) {
            return true
          }
          // End the gesture when the active pointer lifts so resting fingers never take over.
          commitActiveGesture(event, activePointerId)
          return true
        }
        MotionEvent.ACTION_UP -> {
          if (!gestureActive || activePointerId == MotionEvent.INVALID_POINTER_ID) return false
          commitActiveGesture(event, activePointerId)
          return true
        }
        MotionEvent.ACTION_CANCEL -> {
          if (!gestureActive) return false
          finishCancelledGesture()
          return true
        }
      }
      return super.onTouchEvent(event)
    }

    private fun commitActiveGesture(event: MotionEvent, pointerId: Int) {
      removeCallbacks(holdSlideRunnable)
      velocityTracker?.addMovement(event)
      velocityTracker?.computeCurrentVelocity(1000)
      val vx = velocityTracker?.getXVelocity(pointerId) ?: smoothedVx
      velocityTracker?.recycle()
      velocityTracker = null

      val wasDragging = dragging
      val wasPendingHold = pendingHoldSlide
      activePointerId = MotionEvent.INVALID_POINTER_ID
      gestureActive = false
      dragging = false
      holding = false
      pendingHoldSlide = false
      idleSinceMoveSec = 0f

      val targetIndex =
        if (wasDragging) {
          val stillMoving = event.eventTime - lastMoveTimeMs <= 45L
          val flickThreshold = dp(context, 280f)
          val momentumShift =
            if (stillMoving && abs(vx) >= flickThreshold) {
              val maxShift = slotWidthPx() * 0.65f
              (vx * 0.065f).coerceIn(-maxShift, maxShift)
            } else {
              0f
            }
          val projected = (lensXSpring.value + momentumShift).coerceIn(minLensCenterX(), maxLensCenterX())
          indexAtX(projected)
        } else if (wasPendingHold || downSlot in itemViews.indices) {
          downSlot
        } else {
          selectedIndex
        }
      val previousIndex = selectedIndex
      commitSlot(targetIndex, animate = true, transferVx = if (wasDragging) vx else 0f)
      if (targetIndex == previousIndex && !wasDragging) performClick()
    }

    override fun performClick(): Boolean = super.performClick()

    private fun finishCancelledGesture() {
      removeCallbacks(holdSlideRunnable)
      velocityTracker?.recycle()
      velocityTracker = null
      activePointerId = MotionEvent.INVALID_POINTER_ID
      gestureActive = false
      dragging = false
      holding = false
      pendingHoldSlide = false
      idleSinceMoveSec = 0f
      activeHighlightIndex = selectedIndex
      if (selectedIndex in itemViews.indices) {
        moveLensTo(selectedIndex, animate = true)
      }
    }

    private fun updateLensGeometry() {
      val count = itemViews.size
      if (count == 0 || width <= 0 || height <= 0) return
      val pad = dpInt(context, CAPSULE_PAD_DP)
      val inner = width - 2 * pad
      val innerH = height - 2 * pad
      if (inner <= 0 || innerH <= 0) return
      val bleedX = dpInt(context, LENS_BLEED_X_DP)
      val bleedY = dpInt(context, LENS_BLEED_Y_DP)
      val slotW = (inner / count.toFloat()).roundToInt()
      val lp = lens.layoutParams as LayoutParams
      val targetW = slotW + bleedX * 2
      val targetH = innerH + bleedY * 2
      if (lp.width != targetW || lp.height != targetH || lp.leftMargin != pad - bleedX) {
        lp.width = targetW
        lp.height = targetH
        lp.leftMargin = pad - bleedX
        lens.layoutParams = lp
      }
      lens.pivotX = targetW / 2f
      lens.pivotY = targetH / 2f
      if (lensLaidOutWidth != inner) {
        lensLaidOutWidth = inner
        if (selectedIndex in itemViews.indices) {
          lensXSpring.snapTo(slotCenterInCapsule(selectedIndex))
          morphSpring.snapTo(0f)
          stretchSpring.snapTo(0f)
          skewSpring.snapTo(0f)
          prevSmoothedVx = 0f
          capsuleScaleSpring.snapTo(1f)
          capsuleOffsetXSpring.snapTo(0f)
          capsuleStretchXSpring.snapTo(0f)
          lens.visibility = View.VISIBLE
          applyLensVisuals()
        }
      }
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
      super.onLayout(changed, left, top, right, bottom)
      if (changed || lensLaidOutWidth != width - 2 * dpInt(context, CAPSULE_PAD_DP)) {
        removeCallbacks(updateLensGeometryRunnable)
        post(updateLensGeometryRunnable)
      }
    }

    override fun onDetachedFromWindow() {
      super.onDetachedFromWindow()
      removeCallbacks(updateLensGeometryRunnable)
      cancelAnimations()
    }

    fun cancelAnimations() {
      removeCallbacks(holdSlideRunnable)
      velocityTracker?.recycle()
      velocityTracker = null
      activePointerId = MotionEvent.INVALID_POINTER_ID
      gestureActive = false
      dragging = false
      holding = false
      pendingHoldSlide = false
      idleSinceMoveSec = 0f
      prevSmoothedVx = 0f
      if (physicsRunning) {
        Choreographer.getInstance().removeFrameCallback(frameCallback)
        physicsRunning = false
        lastFrameNanos = 0L
      }
    }
  }

  private class ComposeOrbView(
    context: Context,
    private val capture: GlassBackdropCapture,
    private val optics: GlassOpticsApi33?,
  ) : FrameLayout(context) {
    private val icon =
      ImageView(context).apply {
        scaleType = ImageView.ScaleType.FIT_CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
    private val winLoc = IntArray(2)
    private val orbRect = RectF()
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val sheenPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val haloPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private var sheenWidth = -1
    private var sheenHeight = -1
    private var sheenDark: Boolean? = null
    private var fillHeight = -1
    private var fillPalette: GlassPalette? = null
    private var iconLoaded = false
    private var lastPaletteKey: Any? = null
    private var palette: GlassPalette = defaultPalette(false)

    private val scaleSpring = Spring1D(1f)
    private val pressMorphSpring = Spring1D(0f)
    private var physicsRunning = false
    private var lastFrameNanos = 0L
    private val frameCallback =
      object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
          if (!physicsRunning) return
          capture.markDockOnlyFrame()
          val dtSec =
            if (lastFrameNanos == 0L) 1f / 60f
            else ((frameTimeNanos - lastFrameNanos) / 1_000_000_000f).coerceIn(0.001f, 0.032f)
          lastFrameNanos = frameTimeNanos
          val m1 = scaleSpring.step(dtSec, 380f, 0.62f, epsilon = 0.001f)
          val m2 = pressMorphSpring.step(dtSec, 340f, 0.68f, epsilon = 0.005f)
          scaleX = scaleSpring.value
          scaleY = scaleSpring.value
          invalidate()
          if (m1 || m2) {
            Choreographer.getInstance().postFrameCallback(this)
          } else {
            physicsRunning = false
            lastFrameNanos = 0L
          }
        }
      }

    init {
      setWillNotDraw(false)
      isClickable = true
      isFocusable = true
      clipChildren = false
      clipToPadding = false
      elevation = dp(context, 10f)
      outlineProvider =
        object : ViewOutlineProvider() {
          override fun getOutline(view: View, outline: Outline) {
            outline.setOval(0, 0, view.width, view.height)
          }
        }
      clipToOutline = false
      val size = dpInt(context, 22f)
      addView(icon, LayoutParams(size, size, Gravity.CENTER))
    }

    fun applyPalette(next: GlassPalette) {
      val key = next
      if (key == lastPaletteKey) return
      palette = next
      lastPaletteKey = key
      fillPalette = null
      val mask = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.WHITE) }
      val rippleColor = (next.orbIcon and 0x00FFFFFF) or 0x2B000000
      background = RippleDrawable(ColorStateList.valueOf(rippleColor), null, mask)
      if (!iconLoaded) {
        iconLoaded = true
        val resId = context.resources.getIdentifier("ic_t3_compose", "drawable", context.packageName)
        if (resId != 0) icon.setImageResource(resId)
      }
      icon.setColorFilter(next.orbIcon)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        outlineAmbientShadowColor = if (next.dark) 0x4A000000.toInt() else 0x0C0F172A.toInt()
        outlineSpotShadowColor = if (next.dark) 0x8A000000.toInt() else 0x180F172A.toInt()
      }
      invalidate()
    }

    private fun ensurePhysicsRunning() {
      if (physicsRunning) return
      physicsRunning = true
      lastFrameNanos = 0L
      Choreographer.getInstance().postFrameCallback(frameCallback)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      if (!isReduceMotionEnabled(context)) {
        when (event.actionMasked) {
          MotionEvent.ACTION_DOWN -> {
            if (isEnabled) {
              performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
              scaleSpring.target = ORB_HOLD_SCALE
              pressMorphSpring.target = 1f
              ensurePhysicsRunning()
            }
          }
          MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
            scaleSpring.target = 1f
            pressMorphSpring.target = 0f
            ensurePhysicsRunning()
          }
        }
      }
      return super.onTouchEvent(event)
    }

    override fun dispatchDraw(canvas: Canvas) {
      val w = width
      val h = height
      if (w > 0 && h > 0) {
        val drewOptics =
          if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
              optics != null &&
              optics.isAvailable &&
              canvas.isHardwareAccelerated &&
              capture.hasValidCapture
          ) {
            getLocationInWindow(winLoc)
            val parentView = parent as? View
            optics.drawOrb(
              canvas = canvas,
              width = w,
              height = h,
              density = resources.displayMetrics.density,
              dark = palette.dark,
              capture = capture,
              viewWindowX = winLoc[0],
              viewWindowY = winLoc[1],
              scaleX = (parentView?.scaleX ?: 1f) * scaleX,
              scaleY = (parentView?.scaleY ?: 1f) * scaleY,
            )
          } else {
            false
          }
        if (fillHeight != h || fillPalette != palette) {
          fillHeight = h
          fillPalette = palette
          fillPaint.shader =
            LinearGradient(
              0f,
              0f,
              w.toFloat(),
              h.toFloat(),
              adjustAlphaForApi(palette.orbTop),
              adjustAlphaForApi(palette.orbBottom),
              Shader.TileMode.CLAMP,
            )
          rimPaint.strokeWidth = dp(context, 1f).coerceAtLeast(1f)
          rimPaint.color = palette.barBorder
          ringPaint.strokeWidth = dp(context, 0.75f).coerceAtLeast(1f)
          ringPaint.color = palette.barRing
        }
        val fallbackRingStroke = dp(context, 0.75f).coerceAtLeast(1f)
        val ringHalf = fallbackRingStroke / 2f
        orbRect.set(ringHalf, ringHalf, w - ringHalf, h - ringHalf)
        if (!drewOptics) {
          canvas.drawOval(orbRect, fillPaint)
          val rimInset = dp(context, 1f)
          orbRect.set(rimInset, rimInset, w - rimInset, h - rimInset)
          canvas.drawOval(orbRect, rimPaint)
          orbRect.set(ringHalf, ringHalf, w - ringHalf, h - ringHalf)
        }
        val ringStroke =
          if (drewOptics) dp(context, 0.5f).coerceAtLeast(1f)
          else fallbackRingStroke
        val ringAlpha =
          if (drewOptics && palette.dark) Color.alpha(palette.barRing).coerceAtMost(0x38)
          else Color.alpha(palette.barRing)
        val activeRingHalf = ringStroke / 2f
        ringPaint.strokeWidth = ringStroke
        ringPaint.alpha = ringAlpha
        orbRect.set(activeRingHalf, activeRingHalf, w - activeRingHalf, h - activeRingHalf)
        canvas.drawOval(orbRect, ringPaint)

        val boost = pressMorphSpring.value.coerceIn(0f, 1f)
        if (sheenWidth != w || sheenHeight != h || sheenDark != palette.dark) {
          sheenWidth = w
          sheenHeight = h
          sheenDark = palette.dark
          val alpha = if (palette.dark) 48 else 128
          sheenPaint.shader =
            LinearGradient(
              0f,
              dp(context, 2f),
              0f,
              h * 0.42f,
              Color.argb(alpha, 255, 255, 255),
              Color.argb(0, 255, 255, 255),
              Shader.TileMode.CLAMP,
            )
        }
        if (!drewOptics || boost > 0.02f) {
          sheenPaint.alpha =
            (255 * if (drewOptics) 0.55f * boost else 0.85f + 0.15f * boost).roundToInt().coerceIn(0, 255)
          canvas.drawOval(
            dp(context, 8f),
            dp(context, 2f),
            w - dp(context, 8f),
            h * (0.34f + 0.08f * boost),
            sheenPaint,
          )
        }
        if (boost > 0.02f) {
          haloPaint.strokeWidth = dp(context, 1.4f + 0.8f * boost)
          haloPaint.color =
            Color.argb(
              ((if (palette.dark) 120 else 185) * boost).roundToInt(),
              255,
              255,
              255,
            )
          val inset = haloPaint.strokeWidth / 2f
          canvas.drawOval(inset, inset, w - inset, h - inset, haloPaint)
        }
      }
      super.dispatchDraw(canvas)
    }

    override fun onDetachedFromWindow() {
      super.onDetachedFromWindow()
      cancelAnimations()
    }

    fun cancelAnimations() {
      if (physicsRunning) {
        Choreographer.getInstance().removeFrameCallback(frameCallback)
        physicsRunning = false
        lastFrameNanos = 0L
      }
      scaleSpring.snapTo(1f)
      pressMorphSpring.snapTo(0f)
      scaleX = 1f
      scaleY = 1f
    }
  }
}
