package expo.modules.t3nativecontrols

import android.content.Context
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp as lerpColor
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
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
import kotlin.math.roundToInt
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
      Events("onTabSelected", "onNewThread", "onOverlayChange")
    }
  }
}

/** One Material3 selection surface moves from below the list to its leading edge. */
class T3WorkspaceNavigationView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  // Compose must remeasure native children when Yoga resizes the folded window.
  override val shouldUseAndroidLayout = true

  private val onTabSelected by EventDispatcher()
  private val onNewThread by EventDispatcher()
  private val onOverlayChange by EventDispatcher()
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
    requestLayout()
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
    val view = LocalView.current
    val scope = rememberCoroutineScope()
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
      else Color.White.copy(alpha = if (dark) 0.28f else 0.9f)
    val borderColor =
      if (glassBorderColor != 0) Color(glassBorderColor)
      else Color.White.copy(alpha = if (dark) 0.16f else 0.65f)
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
    val dragVelocity = remember { Animatable(0f) }
    val edgeOverscroll = remember { Animatable(0f) }
    var isGestureActive by remember { mutableStateOf(false) }
    var hoverIndex by remember { mutableStateOf<Int?>(null) }
    // Holds (fromTab, targetTab) only until JS reports any tab other than fromTab.
    var pendingSelection by remember { mutableStateOf<Pair<String, String>?>(null) }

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
    val p = if (reduceMotion) 0f else pressProgress.value.coerceIn(0f, 1.25f)
    val overscroll = if (reduceMotion) 0f else edgeOverscroll.value
    val speed = if (reduceMotion) 0f else abs(dragVelocity.value).coerceIn(0f, 1.5f)
    val pillScaleX = 1f + 0.018f * p + abs(overscroll) * 0.055f
    val pillScaleY = 1f + 0.018f * p - abs(overscroll) * 0.025f
    val pillShiftPx = with(density) { (overscroll * 10f).dp.toPx() }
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

    Box(
      modifier = Modifier
        .fillMaxSize()
        .padding(shadowInset)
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
          .clip(CircleShape)
          .background(pillBrush, CircleShape)
          .border(1.dp, borderColor, CircleShape),
      ) {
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

              if (!currentReduceMotion) {
                pressJob = scope.launch {
                  pressProgress.animateTo(
                    1f,
                    spring(dampingRatio = 0.72f, stiffness = 460f),
                  )
                }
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

                    val smoothedVelocity =
                      (dragVelocity.value * 0.55f + rawVelocity * 0.45f).coerceIn(-1.5f, 1.5f)
                    snapJob?.cancel()
                    snapJob = scope.launch {
                      lensIndex.snapTo(clampedSlot)
                      edgeOverscroll.snapTo(rubberOver)
                      if (!currentReduceMotion) {
                        dragVelocity.snapTo(smoothedVelocity)
                      }
                    }

                    val nextSlot = clampedSlot.roundToInt().coerceIn(0, count - 1)
                    if (nextSlot != lastHover) {
                      lastHover = nextSlot
                      hoverIndex = nextSlot
                      view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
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
                isGestureActive = false
                hoverIndex = null
                pressJob?.cancel()
                lensJob?.cancel()
                snapJob?.cancel()
                if (targetTab != null) {
                  pendingSelection =
                    if (targetTab != currentSelectedTab) currentSelectedTab to targetTab else null
                  onTabSelected(mapOf("tab" to targetTab))
                }
                scope.launch {
                  if (currentReduceMotion) {
                    lensIndex.snapTo(targetIndex.toFloat())
                    pressProgress.snapTo(0f)
                    dragVelocity.snapTo(0f)
                    edgeOverscroll.snapTo(0f)
                  } else {
                    launch {
                      lensIndex.animateTo(
                        targetIndex.toFloat(),
                        spring(dampingRatio = 0.62f, stiffness = 380f),
                      )
                    }
                    launch {
                      pressProgress.animateTo(
                        0f,
                        spring(dampingRatio = 0.62f, stiffness = 420f),
                      )
                    }
                    launch {
                      dragVelocity.animateTo(
                        0f,
                        spring(dampingRatio = 0.68f, stiffness = 400f),
                      )
                    }
                    launch {
                      edgeOverscroll.animateTo(
                        0f,
                        spring(dampingRatio = 0.62f, stiffness = 380f),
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
        val lensScaleX = 1f + (0.18f * p) + (0.14f * speed) - (0.04f * abs(overscroll))
        val lensScaleY =
          1f + ((targetPressedScaleY - 1f) * p) - (0.07f * speed) + (0.02f * abs(overscroll))
        val slotWidthPx = with(density) { slotWidth.toPx() }
        val lensEdgeWidth = (0.5f + 0.9f * p).dp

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

        Row(
          modifier = Modifier
            .fillMaxSize()
            .graphicsLayer {
              clip = false
              translationX = pillShiftPx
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
