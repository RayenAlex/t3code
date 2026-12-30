package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Path as AndroidPath
import android.graphics.RectF
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scrim
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Canvas as ComposeCanvas
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.lerp as lerpColor
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sqrt
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3WorkspaceNavigationModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3WorkspaceNavigation")
    View(T3WorkspaceNavigationView::class) {
      Prop("tabs") { view: T3WorkspaceNavigationView, value: List<String> -> view.tabs = value }
      Prop("tabTitles") { view: T3WorkspaceNavigationView, value: Map<String, String> ->
        view.tabTitles = value
      }
      Prop("expandedTabTitles") { view: T3WorkspaceNavigationView, value: Map<String, String> ->
        view.expandedTabTitles = value
      }
      Prop("newThreadTitle") { view: T3WorkspaceNavigationView, value: String ->
        view.newThreadTitle = value
      }
      Prop("selectedTab") { view: T3WorkspaceNavigationView, value: String ->
        view.selectedTab = value
      }
      Prop("floating") { view: T3WorkspaceNavigationView, value: Boolean ->
        view.floating = value
        view.clipToPadding = !value
        view.clipChildren = !value
      }
      Prop("rail") { view: T3WorkspaceNavigationView, value: Boolean -> view.rail = value }
      Prop("dark") { view: T3WorkspaceNavigationView, value: Boolean -> view.dark = value }
      Prop("textScale") { view: T3WorkspaceNavigationView, value: Float -> view.textScale = value }
      Prop("newEnabled") { view: T3WorkspaceNavigationView, value: Boolean ->
        view.newEnabled = value
      }
      Prop("safeAreaTop") { view: T3WorkspaceNavigationView, value: Float ->
        view.safeAreaTop = value
      }
      Prop("safeAreaBottom") { view: T3WorkspaceNavigationView, value: Float ->
        view.safeAreaBottom = value
      }
      Prop("headerHeight") { view: T3WorkspaceNavigationView, value: Float ->
        view.headerHeight = value
      }
      Prop("containerColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.containerColor = value
      }
      Prop("selectedColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.selectedColor = value
      }
      Prop("selectedIconColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.selectedIconColor = value
      }
      Prop("indicatorColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.indicatorColor = value
      }
      Prop("unselectedColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.unselectedColor = value
      }
      Prop("unselectedIconColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.unselectedIconColor = value
      }
      Prop("actionColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.actionColor = value
      }
      Prop("actionContentColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.actionContentColor = value
      }
      Prop("glassSurfaceTop") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassSurfaceTop = value
      }
      Prop("glassSurfaceMiddle") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassSurfaceMiddle = value
      }
      Prop("glassSurfaceBottom") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassSurfaceBottom = value
      }
      Prop("glassHighlightColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassHighlightColor = value
      }
      Prop("glassBorderColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassBorderColor = value
      }
      Prop("glassLensTop") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassLensTop = value
      }
      Prop("glassLensBottom") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassLensBottom = value
      }
      Prop("glassLensBorderColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.glassLensBorderColor = value
      }
      Prop("glassScopeId") { view: T3WorkspaceNavigationView, value: String? ->
        view.glassScopeId = value ?: ""
      }
      Events("onTabSelected", "onNewThread", "onOverlayChange")
    }
    View(T3GlassSourceView::class) {
      Name("GlassSource")
      GroupView<T3GlassSourceView> {}
      Prop("scopeId") { view: T3GlassSourceView, value: String? ->
        view.scopeId = value ?: ""
      }
      Prop("active") { view: T3GlassSourceView, value: Boolean ->
        view.active = value
      }
    }
    View(T3GlassOrbView::class) {
      Name("GlassOrb")
      Prop("scopeId") { view: T3GlassOrbView, value: String? ->
        view.scopeId = value ?: ""
      }
      Prop("dark") { view: T3GlassOrbView, value: Boolean ->
        view.dark = value
      }
      Prop("barTop") { view: T3GlassOrbView, value: Int ->
        view.barTop = value
      }
      Prop("barMid") { view: T3GlassOrbView, value: Int ->
        view.barMid = value
      }
      Prop("barBottom") { view: T3GlassOrbView, value: Int ->
        view.barBottom = value
      }
      Prop("borderColor") { view: T3GlassOrbView, value: Int ->
        view.borderColor = value
      }
      Prop("ringColor") { view: T3GlassOrbView, value: Int ->
        view.ringColor = value
      }
    }
  }
}

/** One Material3 selection surface moves from below the list to its leading edge. */
class T3WorkspaceNavigationView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext), GlassBackdropConsumer {
  // Compose must remeasure native children when Yoga resizes the folded window.
  override val shouldUseAndroidLayout = true

  private val onTabSelected by EventDispatcher()
  private val onNewThread by EventDispatcher()
  private val onOverlayChange by EventDispatcher()
  private var registeredToken: IBinder? = null
  private var registeredScopeId: String = ""
  private val backdropTick = mutableIntStateOf(0)
  private val capsuleCache: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      GlassOpticsApi33.createCapsuleCache()
    } else {
      null
    }
  private val lensCache: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      GlassOpticsApi33.createLensCache()
    } else {
      null
    }
  var tabs by mutableStateOf(listOf("threads", "pullRequests", "issues", "usage", "settings"))
  var tabTitles by mutableStateOf(emptyMap<String, String>())
  var expandedTabTitles by mutableStateOf(emptyMap<String, String>())
  var newThreadTitle by mutableStateOf("New thread")
  var selectedTab by mutableStateOf("threads")
  var rail by mutableStateOf(false)
  var floating by mutableStateOf(false)
  var dark by mutableStateOf(false)
  var textScale by mutableStateOf(1f)
  var newEnabled by mutableStateOf(false)
  var safeAreaTop by mutableStateOf(0f)
  var safeAreaBottom by mutableStateOf(0f)
  var headerHeight by mutableStateOf(56f)
  var containerColor by mutableStateOf(0)
  var selectedColor by mutableStateOf(0)
  var selectedIconColor by mutableStateOf(0)
  var indicatorColor by mutableStateOf(0)
  var unselectedColor by mutableStateOf(0)
  var unselectedIconColor by mutableStateOf(0)
  var actionColor by mutableStateOf(0)
  var actionContentColor by mutableStateOf(0)
  var glassSurfaceTop by mutableStateOf(0)
  var glassSurfaceMiddle by mutableStateOf(0)
  var glassSurfaceBottom by mutableStateOf(0)
  var glassHighlightColor by mutableStateOf(0)
  var glassBorderColor by mutableStateOf(0)
  var glassLensTop by mutableStateOf(0)
  var glassLensBottom by mutableStateOf(0)
  var glassLensBorderColor by mutableStateOf(0)
  var glassScopeId by mutableStateOf("")

  override fun onGlassBackdropInvalidated() {
    if (floating && !rail && glassScopeId.isNotEmpty()) {
      backdropTick.intValue += 1
    }
  }

  private fun syncGlassConsumerRegistration() {
    val activeScope = if (isAttachedToWindow && floating && !rail) glassScopeId else ""
    val token = if (activeScope.isNotEmpty()) windowToken else null
    if (token === registeredToken && activeScope == registeredScopeId) return
    val oldToken = registeredToken
    val oldScope = registeredScopeId
    registeredToken = null
    registeredScopeId = ""
    if (oldToken != null && oldScope.isNotEmpty()) {
      GlassScopeRegistry.unregisterConsumer(oldToken, oldScope, this)
    }
    if (token != null && activeScope.isNotEmpty()) {
      registeredToken = token
      registeredScopeId = activeScope
      GlassScopeRegistry.registerConsumer(token, activeScope, this)
    }
  }

  private fun discardOpticsCaches() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      (capsuleCache as? GlassOpticsApi33.SurfaceEffectCache)?.discard()
      (lensCache as? GlassOpticsApi33.LensEffectCache)?.discard()
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Fabric measures the replacement bar before attaching it on a fold.
    // Compose needs an attached window to obtain its lifecycle recomposer.
    if (!isAttachedToWindow) {
      setMeasuredDimension(
        MeasureSpec.getSize(widthMeasureSpec),
        MeasureSpec.getSize(heightMeasureSpec)
      )
      return
    }
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (isAttachedToWindow) super.onLayout(changed, left, top, right, bottom)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    syncGlassConsumerRegistration()
    requestLayout()
  }

  override fun onDetachedFromWindow() {
    val oldToken = registeredToken
    val oldScope = registeredScopeId
    registeredToken = null
    registeredScopeId = ""
    if (oldToken != null && oldScope.isNotEmpty()) {
      GlassScopeRegistry.unregisterConsumer(oldToken, oldScope, this)
    }
    discardOpticsCaches()
    super.onDetachedFromWindow()
  }

  init {
    addView(
      ComposeView(context).apply {
        clipChildren = false
        clipToPadding = false
        setViewCompositionStrategy(
          ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool
        )
        setContent {
          MaterialTheme(colorScheme = if (dark) darkColorScheme() else lightColorScheme()) {
            if (rail) {
              rail()
            } else if (floating) {
              floatingTabs()
            } else {
              NavigationBar(
                modifier = Modifier.fillMaxSize(),
                containerColor = Color(containerColor),
                tonalElevation = androidx.compose.ui.unit.Dp(0f),
                windowInsets = WindowInsets(0),
              ) {
                tabs.forEach { tab ->
                  NavigationBarItem(
                    selected = selectedTab == tab,
                    onClick = { onTabSelected(mapOf("tab" to tab)) },
                    icon = { Icon(tabIconPainter(tab), contentDescription = null) },
                    label = {
                      Text(
                        tabTitle(tab),
                        autoSize = TextAutoSize.StepBased(
                          minFontSize = 9.sp,
                          maxFontSize = (12 * textScale).sp,
                        ),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                      )
                    },
                    colors = NavigationBarItemDefaults.colors(
                      selectedIconColor = Color(selectedColor),
                      selectedTextColor = Color(selectedColor),
                      indicatorColor = Color(indicatorColor),
                      unselectedIconColor = Color(unselectedColor),
                      unselectedTextColor = Color(unselectedColor),
                    ),
                  )
                }
              }
            }
          }
        }
      },
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    )
  }

  @Composable
  private fun floatingTabs() {
    val context = LocalContext.current
    val density = LocalDensity.current
    val layoutDirection = LocalLayoutDirection.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val hostView = this
    val activeScopeId = glassScopeId
    DisposableEffect(activeScopeId, floating, rail) {
      syncGlassConsumerRegistration()
      onDispose {
        if (!floating || rail) {
          syncGlassConsumerRegistration()
        }
      }
    }
    val reduceMotion = remember(context) {
      try {
        Settings.Global.getFloat(
          context.contentResolver,
          Settings.Global.ANIMATOR_DURATION_SCALE,
          1f,
        ) == 0f
      } catch (_: Throwable) {
        false
      }
    }
    val fallbackContainer = Color(containerColor)
    val fallbackIndicator = Color(indicatorColor)
    val surfaceTop = if (glassSurfaceTop != 0) Color(glassSurfaceTop) else fallbackContainer
    val surfaceMiddle =
      if (glassSurfaceMiddle != 0) Color(glassSurfaceMiddle) else fallbackContainer
    val surfaceBottom =
      if (glassSurfaceBottom != 0) Color(glassSurfaceBottom) else fallbackContainer
    val highlightColor =
      if (glassHighlightColor != 0) Color(glassHighlightColor)
      else Color.White.copy(alpha = if (dark) 0.28f else 0.85f)
    val borderColor =
      if (glassBorderColor != 0) Color(glassBorderColor)
      else if (dark) Color.White.copy(alpha = 0.16f) else Color(0xFF0F172A).copy(alpha = 0.08f)
    val lensTop = if (glassLensTop != 0) Color(glassLensTop) else fallbackIndicator
    val lensBottom = if (glassLensBottom != 0) Color(glassLensBottom) else fallbackIndicator
    val lensBorder =
      if (glassLensBorderColor != 0) Color(glassLensBorderColor)
      else fallbackIndicator.copy(alpha = 0.35f)
    val effectiveSelectedIconColor =
      if (selectedIconColor != 0) selectedIconColor else selectedColor
    val effectiveUnselectedIconColor =
      if (unselectedIconColor != 0) unselectedIconColor else unselectedColor
    val selectedIndex = tabs.indexOf(selectedTab).coerceAtLeast(0)
    val currentTabs by rememberUpdatedState(tabs)
    val currentSelectedTab by rememberUpdatedState(selectedTab)
    val currentReduceMotion by rememberUpdatedState(reduceMotion)
    val lensIndex = remember { Animatable(selectedIndex.toFloat()) }
    val pressProgress = remember { Animatable(0f) }
    val stretchSpring = remember { JellySpring1D(0f) }
    val skewSpring = remember { JellySpring1D(0f) }
    val jellyStretch = remember { mutableFloatStateOf(0f) }
    val jellySkew = remember { mutableFloatStateOf(0f) }
    val jellyState = remember {
      object {
        var physicsJob: Job? = null
        var idleSinceMoveSec = 0f
        var draggingNow = false
        var smoothedVelocity = 0f
      }
    }
    val edgeOverscroll = remember { Animatable(0f) }

    fun stopAndResetJelly() {
      jellyState.physicsJob?.cancel()
      jellyState.physicsJob = null
      jellyState.idleSinceMoveSec = 0f
      jellyState.draggingNow = false
      jellyState.smoothedVelocity = 0f
      stretchSpring.reset()
      skewSpring.reset()
      jellyStretch.floatValue = 0f
      jellySkew.floatValue = 0f
    }

    fun ensureJellyPhysics() {
      if (currentReduceMotion || jellyState.physicsJob?.isActive == true) return
      jellyState.physicsJob = scope.launch {
        var lastNanos = 0L
        while (true) {
          val now = withFrameNanos { it }
          val dtSec =
            if (lastNanos == 0L) 0.016f
            else ((now - lastNanos) / 1e9f).coerceIn(0.001f, 0.032f)
          lastNanos = now
          if (jellyState.draggingNow) {
            jellyState.idleSinceMoveSec += dtSec
            if (jellyState.idleSinceMoveSec > 0.04f && abs(edgeOverscroll.value) <= 0.005f) {
              val decay = exp(-dtSec * 11f)
              jellyState.smoothedVelocity *= decay
              stretchSpring.target *= decay
              skewSpring.target *= decay
            }
          }
          val stretchMoving = stretchSpring.step(dtSec, 260f, 0.40f, 0.001f)
          val skewMoving = skewSpring.step(dtSec, 220f, 0.36f, 0.001f)
          jellyStretch.floatValue = stretchSpring.value
          jellySkew.floatValue = skewSpring.value
          val awaitingStationaryDecay =
            jellyState.draggingNow &&
              abs(edgeOverscroll.value) <= 0.005f &&
              (abs(jellyState.smoothedVelocity) > 0.005f ||
                abs(stretchSpring.target) > 0.001f ||
                abs(skewSpring.target) > 0.001f)
          if (!stretchMoving && !skewMoving && !awaitingStationaryDecay) {
            stretchSpring.value = stretchSpring.target
            skewSpring.value = skewSpring.target
            jellyStretch.floatValue = stretchSpring.value
            jellySkew.floatValue = skewSpring.value
            break
          }
        }
        jellyState.physicsJob = null
      }
    }

    DisposableEffect(Unit) {
      onDispose {
        stopAndResetJelly()
      }
    }
    LaunchedEffect(reduceMotion) {
      if (reduceMotion) {
        stopAndResetJelly()
      }
    }
    var isGestureActive by remember { mutableStateOf(false) }
    var hoverIndex by remember { mutableStateOf<Int?>(null) }
    // Holds (fromTab, targetTab) only until JS reports any tab other than fromTab.
    var pendingSelection by remember { mutableStateOf<Pair<String, String>?>(null) }
    // Unscaled origin inside padding(shadowInset), avoiding double-subtracting shadow/inner padding.
    val pillOriginInWindow = remember { floatArrayOf(0f, 0f) }
    val capsulePaint = remember { Paint(Paint.ANTI_ALIAS_FLAG) }
    val capsuleRect = remember { RectF() }
    val lensClipPath = remember { AndroidPath() }
    val lensDrawScope = remember { CanvasDrawScope() }
    val tabRowLayer = rememberGraphicsLayer()

    LaunchedEffect(selectedTab, tabs, isGestureActive, reduceMotion) {
      if (isGestureActive) return@LaunchedEffect
      val target = tabs.indexOf(selectedTab).coerceAtLeast(0).toFloat()
      val pending = pendingSelection
      if (pending != null) {
        if (selectedTab == pending.first && pending.second in tabs) {
          return@LaunchedEffect
        }
        pendingSelection = null
        if (selectedTab == pending.second && pending.second in tabs) {
          return@LaunchedEffect
        }
      }
      if (reduceMotion) {
        lensIndex.snapTo(target)
      } else {
        lensIndex.animateTo(
          targetValue = target,
          animationSpec = spring(
            dampingRatio = 0.68f,
            stiffness = 380f,
          ),
        )
      }
    }

    val innerPadding = 5.dp
    val shadowInset = 8.dp
    val innerPaddingPx = with(density) { innerPadding.toPx() }
    val p = if (reduceMotion) 0f else pressProgress.value.coerceIn(0f, 1.25f)
    val overscroll = if (reduceMotion) 0f else edgeOverscroll.value
    val stretch = if (reduceMotion) 0f else jellyStretch.floatValue.coerceIn(-0.24f, 0.36f)
    val skew = if (reduceMotion) 0f else jellySkew.floatValue.coerceIn(-0.11f, 0.11f)
    val opticalMorph = if (reduceMotion) 0f else (p + abs(stretch) * 0.55f + abs(skew) * 1.4f).coerceIn(0f, 1f)
    val pillScaleX = 1f + 0.022f * p + abs(overscroll) * 0.08f
    val pillScaleY = 1f + 0.022f * p - abs(overscroll) * 0.04f
    val pillShiftPx = with(density) { (overscroll * 14f).dp.toPx() }
    val lensPosition = lensIndex.value
    val pillBrush = Brush.verticalGradient(listOf(surfaceTop, surfaceMiddle, surfaceBottom))
    val highlightBrush = Brush.horizontalGradient(
      listOf(Color.Transparent, highlightColor, highlightColor, Color.Transparent),
    )

    val pressedLensTop = lerpColor(
      lensTop,
      if (dark) Color(0xFF93C5FD).copy(alpha = 0.24f) else Color.White.copy(alpha = 0.84f),
      p.coerceIn(0f, 1f),
    )
    val pressedLensCenter = lerpColor(
      lerpColor(lensTop, lensBottom, 0.5f),
      if (dark) Color(0xFF38BDF8).copy(alpha = 0.14f) else Color(0xFFFCFEFF).copy(alpha = 0.38f),
      p.coerceIn(0f, 1f),
    )
    val pressedLensBottom = lerpColor(
      lensBottom,
      if (dark) Color(0xFF60A5FA).copy(alpha = 0.22f) else Color(0xFFEEF8FF).copy(alpha = 0.76f),
      p.coerceIn(0f, 1f),
    )
    val lensBrush = Brush.verticalGradient(listOf(pressedLensTop, pressedLensCenter, pressedLensBottom))
    val restLensBrush = Brush.verticalGradient(listOf(lensTop, lensBottom))
    val dispersionAlpha = (0.58f * p).coerceIn(0f, 0.68f)
    val lensEdgeBrush = Brush.horizontalGradient(
      listOf(
        lerpColor(lensBorder, Color(if (dark) 0xFF38BDF8 else 0xFF22D3EE).copy(alpha = dispersionAlpha.coerceAtLeast(0.01f)), p.coerceIn(0f, 1f)),
        lerpColor(lensBorder, Color.White.copy(alpha = if (dark) 0.46f else 0.94f), p.coerceIn(0f, 1f)),
        lerpColor(lensBorder, Color.White.copy(alpha = if (dark) 0.42f else 0.90f), p.coerceIn(0f, 1f)),
        lerpColor(lensBorder, Color(if (dark) 0xFF818CF8 else 0xFF3B82F6).copy(alpha = dispersionAlpha.coerceAtLeast(0.01f)), p.coerceIn(0f, 1f)),
      ),
    )
    val specularColor = Color.White.copy(
      alpha = ((if (dark) 0.18f else 0.55f) + (if (dark) 0.42f else 0.42f) * p).coerceIn(0f, 0.98f),
    )
    val lensTopArcBrush = Brush.horizontalGradient(
      listOf(Color.Transparent, specularColor, specularColor, Color.Transparent),
    )
    val lensBottomArcBrush = Brush.horizontalGradient(
      listOf(
        Color.Transparent,
        Color.White.copy(alpha = (specularColor.alpha * 0.68f).coerceIn(0f, 0.78f)),
        Color.Transparent,
      ),
    )
    val capsuleRefractionTint = (if (dark) Color(0xFF181A20) else Color.White)
      .copy(alpha = if (dark) 0.28f else 0.14f)
      .toArgb()
    val lensOpaqueBaseColor = if (dark) Color(0xFF0E1014).toArgb() else Color(0xFFFCFCFC).toArgb()
    val opticsApiSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
    val agslActive = opticsApiSupported && activeScopeId.isNotEmpty() && GlassOpticsApi33.isAvailable()

    Box(
      modifier = Modifier
        .fillMaxSize()
        .padding(shadowInset)
        .onGloballyPositioned { coords ->
          val pos = coords.positionInWindow()
          pillOriginInWindow[0] = pos.x
          pillOriginInWindow[1] = pos.y
        }
        .graphicsLayer { clip = false },
    ) {
      // Background capsule shell stays separate so the pressed lens can spill outside CircleShape.
      Box(
        modifier = Modifier
          .fillMaxSize()
          .graphicsLayer {
            clip = false
            translationX = pillShiftPx
            scaleX = pillScaleX
            scaleY = pillScaleY
          }
          .shadow(
            elevation = (if (dark) 12f + 4f * p else 8f + 2f * p).dp,
            shape = CircleShape,
            clip = false,
            ambientColor = if (dark) {
              Color.Black.copy(alpha = 0.6f)
            } else {
              Color(0xFF0F172A).copy(alpha = 0.07f)
            },
            spotColor = if (dark) {
              Color.Black.copy(alpha = 0.65f)
            } else {
              Color(0xFF0F172A).copy(alpha = 0.11f)
            },
          )
          .drawBehind {
            // Read strictly in draw phase so backdrop updates redraw without recomposing.
            backdropTick.intValue
            val drawn = if (opticsApiSupported && activeScopeId.isNotEmpty()) {
              var ok = false
              drawIntoCanvas { composeCanvas ->
                val nativeCanvas = composeCanvas.nativeCanvas
                if (nativeCanvas.isHardwareAccelerated) {
                  val source = GlassScopeRegistry.resolveSource(hostView, activeScopeId)
                  val cache = capsuleCache as? GlassOpticsApi33.SurfaceEffectCache
                  if (source != null && cache != null && GlassOpticsApi33.isAvailable()) {
                    val w = size.width.roundToInt()
                    val h = size.height.roundToInt()
                    if (cache.prepare(w, h, dark, density.density)) {
                      val srcOrigin = source.windowOrigin()
                      val offsetX = pillOriginInWindow[0] + pillShiftPx - srcOrigin[0].toFloat()
                      val offsetY = pillOriginInWindow[1] - srcOrigin[1].toFloat()
                      cache.recordAndDraw(nativeCanvas, w, h) { rec ->
                        val scaleSave =
                          if (abs(pillScaleX - 1f) > 0.001f || abs(pillScaleY - 1f) > 0.001f) {
                            rec.save().also {
                              rec.scale(
                                1f / pillScaleX,
                                1f / pillScaleY,
                                size.width * 0.5f,
                                size.height * 0.5f,
                              )
                            }
                          } else {
                            -1
                          }
                        ok = source.drawBackdropInto(rec, offsetX, offsetY)
                        if (scaleSave != -1) {
                          rec.restoreToCount(scaleSave)
                        }
                      }
                    }
                  }
                }
              }
              ok
            } else {
              false
            }
            if (!drawn) {
              drawRoundRect(
                brush = pillBrush,
                cornerRadius = CornerRadius(size.height / 2f, size.height / 2f),
              )
            }
          }
          .clip(CircleShape)
          .border(1.dp, borderColor, CircleShape),
      ) {
        if (!agslActive) {
          Box(
            modifier = Modifier
              .align(Alignment.TopCenter)
              .fillMaxWidth()
              .padding(horizontal = 18.dp)
              .height(1.5.dp)
              .alpha(if (dark) 0.45f else 0.8f)
              .background(highlightBrush),
          )
        }
      }

      BoxWithConstraints(
        modifier = Modifier
          .fillMaxSize()
          .padding(innerPadding)
          .graphicsLayer { clip = false }
          .pointerInput(Unit) {
            val touchSlop = viewConfiguration.touchSlop

            awaitEachGesture {
              val down = awaitFirstDown(requireUnconsumed = false)
              val downCount = currentTabs.size.coerceAtLeast(1)
              val downSlotWidthPx = size.width.toFloat().coerceAtLeast(1f) / downCount
              val downSlot = (down.position.x / downSlotWidthPx).toInt().coerceIn(0, downCount - 1)
              val lensCenterX = (lensIndex.value + 0.5f) * downSlotWidthPx
              val grabOffset =
                if (abs(down.position.x - lensCenterX) <= downSlotWidthPx * 0.72f) {
                  down.position.x - lensCenterX
                } else {
                  0f
                }

              var lensJob: Job? = null
              var pressJob: Job? = null
              var snapJob: Job? = null
              var dragStarted = false
              var lastHover = downSlot
              var lastX = down.position.x
              var lastUptimeMs = down.uptimeMillis
              var committed = false

              isGestureActive = true
              hoverIndex = downSlot
              pendingSelection = null
              jellyState.draggingNow = false
              jellyState.smoothedVelocity = 0f
              jellyState.idleSinceMoveSec = 0f

              if (!currentReduceMotion) {
                pressJob = scope.launch {
                  pressProgress.animateTo(
                    1f,
                    spring(dampingRatio = 0.46f, stiffness = 340f),
                  )
                }
                stretchSpring.velocity -= 2.0f
                ensureJellyPhysics()
              }
              if (downSlot != lensIndex.value.roundToInt()) {
                lensJob = scope.launch {
                  if (currentReduceMotion) {
                    lensIndex.snapTo(downSlot.toFloat())
                  } else {
                    lensIndex.animateTo(
                      downSlot.toFloat(),
                      spring(dampingRatio = 0.74f, stiffness = 480f),
                    )
                  }
                }
              }

              try {
                while (true) {
                  val event = awaitPointerEvent()
                  val change = event.changes.firstOrNull { it.id == down.id } ?: break
                  if (!change.pressed) {
                    committed = !change.isConsumed
                    break
                  }
                  if (change.isConsumed) {
                    break
                  }
                  val totalDx = change.position.x - down.position.x
                  if (!dragStarted && abs(totalDx) > touchSlop * 0.35f) {
                    dragStarted = true
                    jellyState.draggingNow = true
                    lensJob?.cancel()
                    snapJob?.cancel()
                  }
                  if (dragStarted) {
                    change.consume()
                    val count = currentTabs.size.coerceAtLeast(1)
                    val slotWidthPx = size.width.toFloat().coerceAtLeast(1f) / count
                    val maxSlot = (count - 1).toFloat()
                    val rawCenterSlot = ((change.position.x - grabOffset) / slotWidthPx) - 0.5f
                    val over = when {
                      rawCenterSlot < 0f -> rawCenterSlot
                      rawCenterSlot > maxSlot -> rawCenterSlot - maxSlot
                      else -> 0f
                    }
                    val rubberOver = rubberBand(over, 0.38f)
                    val clampedSlot = rawCenterSlot.coerceIn(0f, maxSlot) + rubberOver
                    val dt = (change.uptimeMillis - lastUptimeMs).coerceAtLeast(1L)
                    val rawVelocity = ((change.position.x - lastX) / slotWidthPx) / (dt / 16f)
                    lastX = change.position.x
                    lastUptimeMs = change.uptimeMillis

                    val prevVelocity = jellyState.smoothedVelocity
                    val smoothedVelocity =
                      (prevVelocity * 0.55f + rawVelocity * 0.45f).coerceIn(-1.5f, 1.5f)
                    val reversed = rawVelocity * prevVelocity < -0.05f
                    jellyState.smoothedVelocity = smoothedVelocity
                    jellyState.idleSinceMoveSec = 0f

                    snapJob?.cancel()
                    snapJob = scope.launch {
                      lensIndex.snapTo(clampedSlot)
                      edgeOverscroll.snapTo(rubberOver)
                    }

                    val nextSlot = clampedSlot.roundToInt().coerceIn(0, count - 1)
                    val crossedTab = nextSlot != lastHover
                    if (crossedTab) {
                      lastHover = nextSlot
                      hoverIndex = nextSlot
                      view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                    }

                    if (!currentReduceMotion) {
                      val edgeCompression = (abs(rubberOver) / 0.35f).coerceIn(0f, 1f)
                      if (abs(rubberOver) > 0.005f) {
                        val wallSign = if (rubberOver > 0f) 1f else -1f
                        stretchSpring.target = -0.22f * edgeCompression
                        skewSpring.target = -wallSign * (0.06f * edgeCompression)
                      } else {
                        stretchSpring.target = (abs(smoothedVelocity) * 0.28f).coerceIn(0f, 0.34f)
                        // Positive skewX lags the top edge left during rightward drags.
                        skewSpring.target = (smoothedVelocity * 0.14f).coerceIn(-0.10f, 0.10f)
                      }
                      if (reversed) {
                        stretchSpring.velocity -= 2.2f
                      }
                      if (crossedTab) {
                        stretchSpring.velocity -= 1.6f
                      }
                      ensureJellyPhysics()
                    }
                  }
                }
              } finally {
                val count = currentTabs.size.coerceAtLeast(1)
                val targetIndex = if (committed) {
                  (hoverIndex ?: downSlot).coerceIn(0, count - 1)
                } else {
                  currentTabs.indexOf(currentSelectedTab).coerceAtLeast(0)
                }
                val targetTab = if (committed) currentTabs.getOrNull(targetIndex) else null
                val releaseVelocity = jellyState.smoothedVelocity
                isGestureActive = false
                hoverIndex = null
                jellyState.draggingNow = false
                jellyState.smoothedVelocity = 0f
                jellyState.idleSinceMoveSec = 0f
                pressJob?.cancel()
                lensJob?.cancel()
                snapJob?.cancel()
                if (targetTab != null) {
                  pendingSelection =
                    if (targetTab != currentSelectedTab) currentSelectedTab to targetTab else null
                  onTabSelected(mapOf("tab" to targetTab))
                }
                if (currentReduceMotion) {
                  stopAndResetJelly()
                  scope.launch {
                    lensIndex.snapTo(targetIndex.toFloat())
                    pressProgress.snapTo(0f)
                    edgeOverscroll.snapTo(0f)
                  }
                } else {
                  stretchSpring.target = 0f
                  skewSpring.target = 0f
                  stretchSpring.velocity -= (1.5f + abs(releaseVelocity) * 1.4f).coerceAtMost(3.6f)
                  skewSpring.velocity -= (releaseVelocity * 0.9f).coerceIn(-1.4f, 1.4f)
                  ensureJellyPhysics()
                  scope.launch {
                    launch {
                      lensIndex.animateTo(
                        targetIndex.toFloat(),
                        spring(dampingRatio = 0.50f, stiffness = 360f),
                      )
                    }
                    launch {
                      pressProgress.animateTo(
                        0f,
                        spring(dampingRatio = 0.56f, stiffness = 360f),
                      )
                    }
                    launch {
                      edgeOverscroll.animateTo(
                        0f,
                        spring(dampingRatio = 0.56f, stiffness = 360f),
                      )
                    }
                  }
                }
              }
            }
          },
      ) {
        val count = tabs.size.coerceAtLeast(1)
        val slotWidth = maxWidth / count
        val slotHeightDp = maxHeight.value
        val pillHeightDp = slotHeightDp + innerPadding.value * 2f
        val targetPressedScaleY =
          ((pillHeightDp + 14f) / slotHeightDp.coerceAtLeast(1f)).coerceIn(1.28f, 1.60f)
        val baseSx = 1f + 0.18f * p
        val baseSy = 1f + (targetPressedScaleY - 1f) * p
        val baseArea = baseSx * baseSy
        val minSxForArea = maxOf(0.86f, baseArea / 1.88f)
        val maxSxForArea = minOf(1.64f, baseArea / 0.92f)
        val lensScaleX = (baseSx + stretch).coerceIn(minSxForArea, maxOf(minSxForArea, maxSxForArea))
        val lensScaleY = baseArea / lensScaleX
        val slotWidthPx = with(density) { slotWidth.toPx() }
        val slotHeightPx = with(density) { maxHeight.toPx() }
        val rowWidthPx = slotWidthPx * count
        val pillWidthPx = rowWidthPx + innerPaddingPx * 2f
        val pillHeightPx = slotHeightPx + innerPaddingPx * 2f
        val lensEdgeWidth = (0.5f + 0.9f * p).dp
        val isDropletActive = p > 0.01f || abs(stretch) > 0.008f || abs(skew) > 0.003f
        val restPillAlpha = if (reduceMotion) 1f else (1f - (opticalMorph / 0.16f)).coerceIn(0f, 1f)
        val useNativeLens =
          opticsApiSupported && activeScopeId.isNotEmpty() && isDropletActive && !reduceMotion

        // Light-mode droplets clip shadow layers outside their contour so translucent centers stay clear.
        val lensShadowModifier = if (dark) {
          Modifier.shadow(
            elevation = (2f + 10f * p).dp,
            shape = CircleShape,
            clip = false,
            ambientColor = Color.Black.copy(alpha = 0.55f),
            spotColor = Color.Black.copy(alpha = 0.6f),
          )
        } else {
          val dropletPath = remember { Path() }
          val cachedDropletSize = remember { floatArrayOf(-1f, -1f) }
          Modifier.drawBehind {
            val strength = p.coerceIn(0f, 1f)
            if (strength <= 0.001f) return@drawBehind
            if (cachedDropletSize[0] != size.width || cachedDropletSize[1] != size.height) {
              dropletPath.reset()
              dropletPath.addRoundRect(
                RoundRect(
                  Rect(Offset.Zero, size),
                  CornerRadius(size.height / 2f, size.height / 2f),
                ),
              )
              cachedDropletSize[0] = size.width
              cachedDropletSize[1] = size.height
            }
            val shadowTint = Color(0xFF1E3A6E)
            clipPath(dropletPath, ClipOp.Difference) {
              for (layer in 0..2) {
                val spread: Float
                val offsetY: Float
                val alpha: Float
                when (layer) {
                  0 -> {
                    spread = (1.5f + 1.5f * strength).dp.toPx()
                    offsetY = (1f + 1f * strength).dp.toPx()
                    alpha = 0.045f * strength
                  }
                  1 -> {
                    spread = (3f + 2.5f * strength).dp.toPx()
                    offsetY = (2f + 2f * strength).dp.toPx()
                    alpha = 0.030f * strength
                  }
                  else -> {
                    spread = (5f + 4f * strength).dp.toPx()
                    offsetY = (3f + 3f * strength).dp.toPx()
                    alpha = 0.018f * strength
                  }
                }
                val width = size.width + spread * 2f
                val height = size.height + spread * 1.65f
                drawRoundRect(
                  color = shadowTint.copy(alpha = alpha),
                  topLeft = Offset(-spread, -spread * 0.65f + offsetY),
                  size = Size(width, height),
                  cornerRadius = CornerRadius(height / 2f, height / 2f),
                )
              }
            }
          }
        }

        // Neutral translucent indicator while resting (matches 1000043270.jpg).
        if (restPillAlpha > 0.001f) {
          Box(
            modifier = Modifier
              .offset { IntOffset((lensPosition * slotWidthPx).roundToInt(), 0) }
              .width(slotWidth)
              .fillMaxHeight()
              .graphicsLayer {
                clip = false
                alpha = restPillAlpha
                translationX = pillShiftPx * 0.3f
              }
              .background(restLensBrush, CircleShape)
              .border(0.75.dp, lensBorder, CircleShape),
          )
        }

        // Fallback translucent droplet beneath icons when AGSL refraction isn't active.
        if (isDropletActive && !useNativeLens) {
          Box(
            modifier = Modifier
              .offset { IntOffset((lensPosition * slotWidthPx).roundToInt(), 0) }
              .width(slotWidth)
              .fillMaxHeight()
              .graphicsLayer {
                clip = false
                translationX = pillShiftPx * 0.3f
                scaleX = lensScaleX
                scaleY = lensScaleY
                transformOrigin = TransformOrigin.Center
              }
              .drawWithContent {
                if (abs(skew) > 0.0005f) {
                  drawIntoCanvas { composeCanvas ->
                    val nativeCanvas = composeCanvas.nativeCanvas
                    val save = nativeCanvas.save()
                    val cx = size.width * 0.5f
                    val cy = size.height * 0.5f
                    nativeCanvas.translate(cx, cy)
                    nativeCanvas.skew(skew, 0f)
                    nativeCanvas.translate(-cx, -cy)
                    drawContent()
                    nativeCanvas.restoreToCount(save)
                  }
                } else {
                  drawContent()
                }
              }
              .then(lensShadowModifier)
              .background(lensBrush, CircleShape)
              .border(lensEdgeWidth, lensEdgeBrush, CircleShape),
          ) {
            Box(
              modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 1.dp)
                .height((1.2f + 0.6f * p).dp)
                .background(lensTopArcBrush, CircleShape),
            )
            Box(
              modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 1.dp)
                .height((0.8f + 0.4f * p).dp)
                .alpha(0.35f + 0.55f * p)
                .background(lensBottomArcBrush, CircleShape),
            )
          }
        }

        Row(
          modifier = Modifier
            .fillMaxSize()
            .graphicsLayer {
              clip = false
              translationX = pillShiftPx
            }
            .drawWithContent {
              if (useNativeLens) {
                tabRowLayer.record {
                  this@drawWithContent.drawContent()
                }
                drawLayer(tabRowLayer)
              } else {
                drawContent()
              }
            }
            .selectableGroup(),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          val activeVisualTab =
            pendingSelection?.second?.takeIf { it in tabs } ?: selectedTab
          tabs.forEachIndexed { index, tab ->
            val isSelected = selectedTab == tab
            val visuallySelected = activeVisualTab == tab
            val coverage = if (isGestureActive) {
              (1f - abs(lensPosition - index) * 1.15f).coerceIn(0f, 1f)
            } else {
              (if (visuallySelected) 1f else 0f)
                .coerceAtLeast((1f - abs(lensPosition - index) * 1.25f).coerceIn(0f, 1f))
            }
            val iconTint = lerpColor(
              Color(effectiveUnselectedIconColor),
              Color(effectiveSelectedIconColor),
              coverage,
            )
            val labelTint = lerpColor(Color(unselectedColor), Color(selectedColor), coverage)
            val itemScale = 1f + (if (reduceMotion) 0f else 0.08f * p * coverage)
            val title = expandedTabTitle(tab)
            Column(
              modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .graphicsLayer {
                  clip = false
                  scaleX = itemScale
                  scaleY = itemScale
                }
                .semantics(mergeDescendants = true) {
                  role = Role.Tab
                  selected = isSelected
                  contentDescription = title
                  onClick {
                    pendingSelection = null
                    onTabSelected(mapOf("tab" to tab))
                    true
                  }
                }
                .padding(horizontal = 2.dp),
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.Center,
            ) {
              Icon(
                tabIconPainter(tab),
                contentDescription = null,
                modifier = Modifier.size((20 * textScale).coerceAtMost(24f).dp),
                tint = iconTint,
              )
              Spacer(Modifier.height(1.dp))
              Text(
                tabTitle(tab),
                color = labelTint,
                fontSize = (10 * textScale).coerceIn(9f, 12f).sp,
                lineHeight = (12 * textScale).coerceIn(10f, 14f).sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
            }
          }
        }

        // Real refracting droplet replaces the pixels underneath with premultiplied alpha = 1.0
        // (page + capsule tint + captured Tab Row), eliminating double-icon ghosting.
        if (useNativeLens) {
          val dropletAlpha = (opticalMorph / 0.10f).coerceIn(0f, 1f)
          val bufW = (slotWidthPx * 1.18f).roundToInt().coerceAtLeast(1)
          val bufH = (slotHeightPx * targetPressedScaleY).roundToInt().coerceAtLeast(1)
          Box(
            modifier = Modifier
              .offset { IntOffset((lensPosition * slotWidthPx).roundToInt(), 0) }
              .width(slotWidth)
              .fillMaxHeight()
              .graphicsLayer {
                clip = false
                translationX = pillShiftPx * 0.3f
                scaleX = lensScaleX
                scaleY = lensScaleY
                transformOrigin = TransformOrigin.Center
              }
              .then(lensShadowModifier)
              .drawBehind {
                backdropTick.intValue
                var refracted = false
                drawIntoCanvas { composeCanvas ->
                  val nativeCanvas = composeCanvas.nativeCanvas
                  if (nativeCanvas.isHardwareAccelerated) {
                    val source = GlassScopeRegistry.resolveSource(hostView, activeScopeId)
                    val cache = lensCache as? GlassOpticsApi33.LensEffectCache
                    if (source != null && cache != null && GlassOpticsApi33.isAvailable()) {
                      if (cache.prepare(bufW, bufH, dark, density.density, opticalMorph)) {
                        val dropletW = slotWidthPx * lensScaleX
                        val dropletH = slotHeightPx * lensScaleY
                        val centerInWindowX =
                          pillOriginInWindow[0] +
                            innerPaddingPx +
                            (lensPosition + 0.5f) * slotWidthPx +
                            pillShiftPx * 0.3f
                        val centerInWindowY =
                          pillOriginInWindow[1] + innerPaddingPx + 0.5f * slotHeightPx
                        val dropletLeftInWindow = centerInWindowX - dropletW * 0.5f
                        val dropletTopInWindow = centerInWindowY - dropletH * 0.5f
                        val srcOrigin = source.windowOrigin()
                        val sx = bufW.toFloat() / dropletW.coerceAtLeast(1f)
                        val sy = bufH.toFloat() / dropletH.coerceAtLeast(1f)

                        val canvasSave = nativeCanvas.save()
                        val layerSave = if (dropletAlpha < 0.999f) {
                          nativeCanvas.saveLayerAlpha(
                            0f,
                            0f,
                            size.width,
                            size.height,
                            (dropletAlpha * 255f).roundToInt().coerceIn(0, 255),
                          )
                        } else {
                          -1
                        }
                        nativeCanvas.scale(size.width / bufW.toFloat(), size.height / bufH.toFloat())
                        cache.recordAndDraw(
                          canvas = nativeCanvas,
                          bufferWidth = bufW,
                          bufferHeight = bufH,
                          clearColor = lensOpaqueBaseColor,
                          skewX = skew,
                        ) { rec ->
                          val contentSave = rec.save()
                          rec.scale(sx, sy)
                          // 1. Live underlying page content at 1:1 true screen scale.
                          source.drawBackdropInto(
                            rec,
                            dropletLeftInWindow - srcOrigin[0].toFloat(),
                            dropletTopInWindow - srcOrigin[1].toFloat(),
                          )
                          // 2. Translucent capsule glass shell tint where it crosses the droplet.
                          val scaledPillW = pillWidthPx * pillScaleX
                          val scaledPillH = pillHeightPx * pillScaleY
                          val pillCenterX =
                            pillOriginInWindow[0] + pillWidthPx * 0.5f + pillShiftPx
                          val pillCenterY = pillOriginInWindow[1] + pillHeightPx * 0.5f
                          capsuleRect.set(
                            pillCenterX - scaledPillW * 0.5f - dropletLeftInWindow,
                            pillCenterY - scaledPillH * 0.5f - dropletTopInWindow,
                            pillCenterX + scaledPillW * 0.5f - dropletLeftInWindow,
                            pillCenterY + scaledPillH * 0.5f - dropletTopInWindow,
                          )
                          lensClipPath.reset()
                          lensClipPath.addRoundRect(
                            capsuleRect,
                            scaledPillH * 0.5f,
                            scaledPillH * 0.5f,
                            AndroidPath.Direction.CW,
                          )
                          capsulePaint.style = Paint.Style.FILL
                          capsulePaint.color = capsuleRefractionTint
                          rec.drawPath(lensClipPath, capsulePaint)
                          // 3. Captured real Tab Row (icons + labels) shifted into droplet coords.
                          val rowSave = rec.save()
                          rec.translate(
                            pillOriginInWindow[0] + innerPaddingPx + pillShiftPx - dropletLeftInWindow,
                            pillOriginInWindow[1] + innerPaddingPx - dropletTopInWindow,
                          )
                          lensDrawScope.draw(
                            density = density,
                            layoutDirection = layoutDirection,
                            canvas = ComposeCanvas(rec),
                            size = Size(rowWidthPx, slotHeightPx),
                          ) {
                            drawLayer(tabRowLayer)
                          }
                          rec.restoreToCount(rowSave)
                          rec.restoreToCount(contentSave)
                        }
                        if (layerSave != -1) {
                          nativeCanvas.restoreToCount(layerSave)
                        }
                        nativeCanvas.restoreToCount(canvasSave)
                        refracted = true
                      }
                    }
                  }
                }
                if (!refracted) {
                  drawRoundRect(
                    brush = lensBrush,
                    cornerRadius = CornerRadius(size.height / 2f, size.height / 2f),
                  )
                  drawRoundRect(
                    brush = lensEdgeBrush,
                    cornerRadius = CornerRadius(size.height / 2f, size.height / 2f),
                    style = androidx.compose.ui.graphics.drawscope.Stroke(
                      width = lensEdgeWidth.toPx(),
                    ),
                  )
                }
              },
          )
        }
      }
    }
  }

  @Composable
  private fun rail() {
    // One rail surface widens in place over the list. Material's ModalWideNavigationRail
    // instead moves its destinations into a dialog window copy, which blanks them for a few
    // frames while the window attaches and lays them out at a different height.
    var expanded by remember { mutableStateOf(false) }
    // React Native sizes this view to the rail. While the rail is open it spans the workspace,
    // and it only widens once the host has made room, so the surface is never clipped.
    var roomy by remember { mutableStateOf(false) }
    val progress by animateFloatAsState(
      targetValue = if (expanded && roomy) 1f else 0f,
      animationSpec = MaterialTheme.motionScheme.defaultSpatialSpec(),
    )
    val overlay = expanded || progress != 0f
    LaunchedEffect(overlay) { onOverlayChange(mapOf("overlay" to overlay)) }
    // The activity handles Back before React Native, so an open rail closes first.
    val backDispatcher = (appContext.currentActivity as? ComponentActivity)?.onBackPressedDispatcher
    DisposableEffect(backDispatcher, expanded) {
      val callback = object : OnBackPressedCallback(expanded) {
        override fun handleOnBackPressed() {
          expanded = false
        }
      }
      backDispatcher?.addCallback(callback)
      onDispose { callback.remove() }
    }
    val density = LocalDensity.current
    Box(
      Modifier.fillMaxSize().onSizeChanged {
        roomy = with(density) { it.width.toDp() } >= EXPANDED_RAIL_WIDTH
      },
    ) {
      val fraction = progress.coerceIn(0f, 1f)
      val railShape = RoundedCornerShape(topEnd = 16.dp * fraction, bottomEnd = 16.dp * fraction)
      if (fraction > 0f) {
        Scrim(
          contentDescription = "Close navigation rail",
          onClick = { expanded = false },
          alpha = { fraction },
        )
      }
      Column(
        Modifier
          .fillMaxHeight()
          .width(lerp(RAIL_WIDTH, EXPANDED_RAIL_WIDTH, progress.coerceAtLeast(0f)))
          .shadow(RAIL_SHADOW * fraction, railShape, clip = false)
          .background(Color(containerColor), railShape)
          .padding(top = safeAreaTop.dp, bottom = safeAreaBottom.dp + 12.dp)
          .selectableGroup(),
      ) {
        // As tall as the list toolbar so the menu lines up with the toolbar's actions.
        Box(
          Modifier.height(headerHeight.dp).padding(start = RAIL_INSET),
          contentAlignment = Alignment.CenterStart,
        ) {
          IconButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.semantics {
              contentDescription =
                if (expanded) "Collapse navigation rail" else "Expand navigation rail"
            },
          ) {
            Icon(
              painterResource(R.drawable.t3_menu),
              contentDescription = null,
              tint = Color(unselectedColor),
            )
          }
        }
        newThreadButton(fraction) {
          expanded = false
          onNewThread(emptyMap<String, Any>())
        }
        Spacer(Modifier.weight(1f))
        tabs.forEach { tab ->
          railItem(tab, fraction) {
            expanded = false
            onTabSelected(mapOf("tab" to tab))
          }
        }
        Spacer(Modifier.weight(1f))
      }
    }
  }

  /** The collapsed FAB widens with the rail and reveals its label as it goes. */
  @Composable
  private fun newThreadButton(fraction: Float, onClick: () -> Unit) {
    Surface(
      onClick = onClick,
      enabled = newEnabled,
      shape = MaterialTheme.shapes.large,
      color = Color(actionColor),
      contentColor = Color(actionContentColor),
      shadowElevation = 3.dp,
      modifier = Modifier
        .padding(start = RAIL_INSET, top = 12.dp)
        .height(FAB_SIZE)
        .width(lerp(FAB_SIZE, EXPANDED_RAIL_WIDTH - RAIL_INSET * 2, fraction))
        .alpha(if (newEnabled) 1f else DISABLED_ALPHA)
        .semantics { contentDescription = newThreadTitle },
    ) {
      Row(
        Modifier.padding(start = (FAB_SIZE - ICON_SIZE) / 2).clipToBounds(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(painterResource(R.drawable.t3_new_thread), contentDescription = null)
        Text(
          newThreadTitle,
          Modifier.padding(start = 12.dp).alpha(labelAlpha(fraction)).clearAndSetSemantics {},
          style = MaterialTheme.typography.labelLarge,
          fontSize = (14 * textScale).sp,
          maxLines = 1,
          softWrap = false,
        )
      }
    }
  }

  /**
   * A destination whose indicator stretches from a circle around the icon into a pill around
   * the icon and label. The icon never moves, so the collapsed and expanded rails share it.
   */
  @Composable
  private fun railItem(tab: String, fraction: Float, onClick: () -> Unit) {
    val selected = selectedTab == tab
    val title = expandedTabTitle(tab)
    val tint = Color(if (selected) selectedColor else unselectedColor)
    Box(
      Modifier
        .padding(start = RAIL_INSET, bottom = 4.dp)
        .height(ITEM_HEIGHT)
        .width(lerp(ITEM_HEIGHT, EXPANDED_RAIL_WIDTH - RAIL_INSET * 2, fraction))
        .clip(CircleShape)
        .background(if (selected) Color(indicatorColor) else Color.Transparent)
        .selectable(selected = selected, role = Role.Tab, onClick = onClick)
        .semantics { contentDescription = title },
    ) {
      Row(
        Modifier.fillMaxHeight().padding(start = (ITEM_HEIGHT - ICON_SIZE) / 2).clipToBounds(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(tabIconPainter(tab), contentDescription = null, tint = tint)
        Text(
          title,
          Modifier.padding(start = 12.dp).alpha(labelAlpha(fraction)).clearAndSetSemantics {},
          color = tint,
          style = MaterialTheme.typography.labelLarge,
          fontSize = (14 * textScale).sp,
          maxLines = 1,
          softWrap = false,
        )
      }
    }
  }

  private fun tabTitle(tab: String) = tabTitles[tab] ?: when (tab) {
    "threads" -> "Chats"
    "pullRequests" -> "Pulls"
    "issues" -> "Issues"
    "workflows" -> "Workflows"
    "usage" -> "Usage"
    else -> "Settings"
  }

  private fun expandedTabTitle(tab: String) =
    expandedTabTitles[tab] ?: if (tab == "pullRequests") "Pull requests" else tabTitle(tab)

  @Composable
  private fun tabIconPainter(tab: String) = painterResource(
    when (tab) {
      "threads" -> R.drawable.t3_chats
      "pullRequests" -> R.drawable.t3_pull_requests
      "issues" -> R.drawable.t3_issues
      "workflows" -> R.drawable.t3_workflows
      "usage" -> R.drawable.t3_usage
      else -> R.drawable.t3_settings
    }
  )

  private companion object {
    // Material's 80dp compact rail, minus 8dp: still a 48dp touch target with 12dp margins.
    val RAIL_WIDTH = 72.dp
    val EXPANDED_RAIL_WIDTH = 240.dp
    val RAIL_INSET = 12.dp
    val ITEM_HEIGHT = 48.dp
    val FAB_SIZE = 48.dp
    val ICON_SIZE = 24.dp
    val RAIL_SHADOW = 6.dp
    const val DISABLED_ALPHA = 0.4f

    // Labels fade in over the second half of the widening, once there is room for them, and
    // fade out over the first half of the narrowing, before the surface clips them.
    fun labelAlpha(fraction: Float) = ((fraction - 0.5f) / 0.5f).coerceIn(0f, 1f)

    fun rubberBand(overscroll: Float, limit: Float): Float {
      if (overscroll == 0f || limit <= 0f) return 0f
      val absVal = abs(overscroll)
      val clamped = (1f - 1f / (absVal * 0.55f / limit + 1f)) * limit
      return if (overscroll > 0f) clamped else -clamped
    }
  }
}

private class JellySpring1D(var value: Float = 0f) {
  var velocity = 0f
  var target = 0f

  fun step(dtSec: Float, stiffness: Float, dampingRatio: Float, epsilon: Float): Boolean {
    val omega = sqrt(stiffness)
    val accel = -stiffness * (value - target) - 2f * dampingRatio * omega * velocity
    velocity += accel * dtSec
    value += velocity * dtSec
    if (abs(value - target) < epsilon && abs(velocity) < epsilon * 5f) {
      value = target
      velocity = 0f
      return false
    }
    return true
  }

  fun reset() {
    value = 0f
    velocity = 0f
    target = 0f
  }
}

/**
 * Transparent circular compose button backdrop using the shared GlassSource RenderNode and AGSL
 * OrbEffect on API 33+, falling back to a translucent glass gradient below API 33 or without a source.
 */
class T3GlassOrbView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  private var registeredToken: IBinder? = null
  private var registeredScopeId: String = ""
  private val windowCoords = IntArray(2)
  private val preDrawLoc = IntArray(2)
  private val scaleOut = FloatArray(2)
  private var lastDrawnScaleX = 1f
  private var lastDrawnScaleY = 1f
  private var lastDrawnWinX = Int.MIN_VALUE
  private var lastDrawnWinY = Int.MIN_VALUE
  private var observedTree: java.lang.ref.WeakReference<android.view.ViewTreeObserver>? = null
  private val preDrawListener = android.view.ViewTreeObserver.OnPreDrawListener {
    if (width <= 0 || height <= 0 || !isShown) return@OnPreDrawListener true
    val source =
      if (
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        scopeId.isNotEmpty() &&
        GlassOpticsApi33.isAvailable()
      ) {
        GlassScopeRegistry.resolveSource(this, scopeId)
      } else {
        null
      }
    if (source == null) return@OnPreDrawListener true
    readAncestorScale(source, scaleOut)
    getLocationInWindow(preDrawLoc)
    if (
      abs(scaleOut[0] - lastDrawnScaleX) > 0.0005f ||
      abs(scaleOut[1] - lastDrawnScaleY) > 0.0005f ||
      preDrawLoc[0] != lastDrawnWinX ||
      preDrawLoc[1] != lastDrawnWinY
    ) {
      invalidate()
    }
    true
  }
  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
  private var lastGradientKey = 0L
  private val orbCache: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      GlassOpticsApi33.createOrbCache()
    } else {
      null
    }

  var scopeId: String = ""
    set(value) {
      if (field == value) return
      field = value
      syncRegistration()
      invalidate()
    }

  var dark: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      lastGradientKey = 0L
      invalidate()
    }

  var barTop: Int = 0
    set(value) {
      if (field == value) return
      field = value
      lastGradientKey = 0L
      invalidate()
    }

  var barMid: Int = 0
    set(value) {
      if (field == value) return
      field = value
      lastGradientKey = 0L
      invalidate()
    }

  var barBottom: Int = 0
    set(value) {
      if (field == value) return
      field = value
      lastGradientKey = 0L
      invalidate()
    }

  var borderColor: Int = 0
    set(value) {
      if (field == value) return
      field = value
      invalidate()
    }

  var ringColor: Int = 0
    set(value) {
      if (field == value) return
      field = value
      invalidate()
    }

  init {
    setWillNotDraw(false)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attachPreDrawListener()
    syncRegistration()
  }

  override fun onDetachedFromWindow() {
    detachPreDrawListener()
    unregisterCurrent()
    lastDrawnWinX = Int.MIN_VALUE
    lastDrawnWinY = Int.MIN_VALUE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      (orbCache as? GlassOpticsApi33.SurfaceEffectCache)?.discard()
    }
    super.onDetachedFromWindow()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    lastGradientKey = 0L
  }

  override fun onDraw(canvas: AndroidCanvas) {
    val w = width
    val h = height
    if (w <= 0 || h <= 0) return
    val cx = w * 0.5f
    val cy = h * 0.5f
    val radius = minOf(w, h) * 0.5f
    val density = resources.displayMetrics.density

    var refracted = false
    var recordedSnapshot = false
    var resolvedSource: android.view.View? = null
    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      canvas.isHardwareAccelerated &&
      scopeId.isNotEmpty() &&
      GlassOpticsApi33.isAvailable()
    ) {
      val source = GlassScopeRegistry.resolveSource(this, scopeId)
      resolvedSource = source
      val cache = orbCache as? GlassOpticsApi33.SurfaceEffectCache
      if (source != null && cache != null && cache.prepare(w, h, dark, density)) {
        getLocationInWindow(windowCoords)
        val srcOrigin = source.windowOrigin()
        readAncestorScale(source, scaleOut)
        val totalScaleX = scaleOut[0]
        val totalScaleY = scaleOut[1]
        val centerWinX = windowCoords[0] + cx * totalScaleX
        val centerWinY = windowCoords[1] + cy * totalScaleY
        val unscaledOriginX = centerWinX - cx
        val unscaledOriginY = centerWinY - cy
        val offsetX = unscaledOriginX - srcOrigin[0].toFloat()
        val offsetY = unscaledOriginY - srcOrigin[1].toFloat()
        val needsScale = abs(totalScaleX - 1f) > 0.001f || abs(totalScaleY - 1f) > 0.001f
        cache.recordAndDraw(canvas, w, h) { rec ->
          val scaleSave = if (needsScale) {
            rec.save().also {
              rec.scale(1f / totalScaleX, 1f / totalScaleY, cx, cy)
            }
          } else {
            -1
          }
          refracted = source.drawBackdropInto(rec, offsetX, offsetY)
          if (scaleSave != -1) {
            rec.restoreToCount(scaleSave)
          }
        }
        lastDrawnScaleX = totalScaleX
        lastDrawnScaleY = totalScaleY
        lastDrawnWinX = windowCoords[0]
        lastDrawnWinY = windowCoords[1]
        recordedSnapshot = true
      }
    }

    if (!refracted) {
      if (!recordedSnapshot) {
        getLocationInWindow(windowCoords)
        readAncestorScale(resolvedSource, scaleOut)
        lastDrawnScaleX = scaleOut[0]
        lastDrawnScaleY = scaleOut[1]
        lastDrawnWinX = windowCoords[0]
        lastDrawnWinY = windowCoords[1]
      }
      val key = (w.toLong() shl 32) xor (h.toLong() and 0xffffffffL)
      if (lastGradientKey != key || fillPaint.shader == null) {
        lastGradientKey = key
        val top = if (barTop != 0) barTop else if (dark) 0x70272A31 else 0x66FFFFFF
        val mid = if (barMid != 0) barMid else if (dark) 0x61181A20 else 0x4DFFFFFF
        val bot = if (barBottom != 0) barBottom else if (dark) 0x701E2128 else 0x5CFFFFFF
        fillPaint.shader = android.graphics.LinearGradient(
          0f,
          0f,
          0f,
          h.toFloat(),
          intArrayOf(top, mid, bot),
          floatArrayOf(0f, 0.54f, 1f),
          android.graphics.Shader.TileMode.CLAMP,
        )
      }
      canvas.drawCircle(cx, cy, radius, fillPaint)
    }

    if (ringColor != 0) {
      val ringStroke = (0.75f * density).coerceAtLeast(1f)
      strokePaint.strokeWidth = ringStroke
      strokePaint.color = ringColor
      canvas.drawCircle(cx, cy, (radius - ringStroke * 0.5f).coerceAtLeast(0f), strokePaint)
    }
    if (borderColor != 0) {
      val borderStroke = (1f * density).coerceAtLeast(1f)
      strokePaint.strokeWidth = borderStroke
      strokePaint.color = borderColor
      canvas.drawCircle(cx, cy, (radius - borderStroke).coerceAtLeast(0f), strokePaint)
    }
  }

  private fun readAncestorScale(source: android.view.View?, out: FloatArray) {
    var totalScaleX = 1f
    var totalScaleY = 1f
    var current: android.view.View? = this
    while (current != null && current !== source) {
      totalScaleX *= current.scaleX
      totalScaleY *= current.scaleY
      current = current.parent as? android.view.View
    }
    out[0] = totalScaleX.coerceAtLeast(0.01f)
    out[1] = totalScaleY.coerceAtLeast(0.01f)
  }

  private fun attachPreDrawListener() {
    detachPreDrawListener()
    val observer = viewTreeObserver
    if (observer.isAlive) {
      observer.addOnPreDrawListener(preDrawListener)
      observedTree = java.lang.ref.WeakReference(observer)
    }
  }

  private fun detachPreDrawListener() {
    val observer = observedTree?.get()
    observedTree = null
    if (observer != null && observer.isAlive) {
      observer.removeOnPreDrawListener(preDrawListener)
    }
  }

  private fun syncRegistration() {
    val token = if (isAttachedToWindow && scopeId.isNotEmpty()) windowToken else null
    if (token === registeredToken && scopeId == registeredScopeId) return
    unregisterCurrent()
    if (token != null && scopeId.isNotEmpty()) {
      registeredToken = token
      registeredScopeId = scopeId
      GlassScopeRegistry.registerConsumer(token, scopeId, this)
    }
  }

  private fun unregisterCurrent() {
    val token = registeredToken
    val oldScope = registeredScopeId
    registeredToken = null
    registeredScopeId = ""
    if (token != null && oldScope.isNotEmpty()) {
      GlassScopeRegistry.unregisterConsumer(token, oldScope, this)
    }
  }
}
