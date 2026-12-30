package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Canvas
import android.graphics.RenderNode
import android.os.Build
import android.os.IBinder
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import androidx.annotation.RequiresApi
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.util.WeakHashMap

/**
 * Window- and scope-isolated registry linking explicit GlassSource subtrees to glass consumers.
 * Never guesses sibling views or retains detached sources.
 */
internal object GlassScopeRegistry {
  private val sources = WeakHashMap<IBinder, MutableMap<String, MutableList<WeakReference<T3GlassSourceView>>>>()
  private val consumers = WeakHashMap<IBinder, MutableMap<String, MutableList<WeakReference<View>>>>()

  fun registerSource(token: IBinder, scopeId: String, source: T3GlassSourceView) {
    if (scopeId.isEmpty()) return
    val byScope = sources.getOrPut(token) { mutableMapOf() }
    val list = byScope.getOrPut(scopeId) { mutableListOf() }
    list.removeAll { it.get() == null || it.get() === source }
    list.add(WeakReference(source))
    notifyConsumers(token, scopeId)
  }

  fun unregisterSource(token: IBinder, scopeId: String, source: T3GlassSourceView) {
    if (scopeId.isEmpty()) return
    val byScope = sources[token] ?: return
    val list = byScope[scopeId] ?: return
    val removed = list.removeAll { it.get() == null || it.get() === source }
    if (list.isEmpty()) byScope.remove(scopeId)
    if (byScope.isEmpty()) sources.remove(token)
    if (removed) notifyConsumers(token, scopeId)
  }

  fun registerConsumer(token: IBinder, scopeId: String, consumer: View) {
    if (scopeId.isEmpty()) return
    val byScope = consumers.getOrPut(token) { mutableMapOf() }
    val list = byScope.getOrPut(scopeId) { mutableListOf() }
    list.removeAll { it.get() == null || it.get() === consumer }
    list.add(WeakReference(consumer))
  }

  fun unregisterConsumer(token: IBinder, scopeId: String, consumer: View) {
    if (scopeId.isEmpty()) return
    val byScope = consumers[token] ?: return
    val list = byScope[scopeId] ?: return
    list.removeAll { it.get() == null || it.get() === consumer }
    if (list.isEmpty()) byScope.remove(scopeId)
    if (byScope.isEmpty()) consumers.remove(token)
  }

  fun hasActiveConsumers(token: IBinder, scopeId: String): Boolean {
    if (scopeId.isEmpty()) return false
    val list = consumers[token]?.get(scopeId) ?: return false
    list.removeAll { ref ->
      val view = ref.get()
      view == null || !view.isAttachedToWindow
    }
    return list.isNotEmpty()
  }

  fun resolveSource(consumer: View, scopeId: String): T3GlassSourceView? {
    if (scopeId.isEmpty() || !consumer.isAttachedToWindow) return null
    val token = consumer.windowToken ?: return null
    val list = sources[token]?.get(scopeId) ?: return null
    for (index in list.lastIndex downTo 0) {
      val candidate = list[index].get()
      if (candidate == null || !candidate.isAttachedToWindow) {
        list.removeAt(index)
        continue
      }
      if (!candidate.isRecordingEnabled()) continue
      // Prevent self-capture recursion if a consumer is accidentally nested inside its source.
      if (isAncestor(candidate, consumer)) continue
      return candidate
    }
    return null
  }

  fun notifyConsumers(token: IBinder, scopeId: String) {
    if (scopeId.isEmpty()) return
    val list = consumers[token]?.get(scopeId) ?: return
    for (index in list.lastIndex downTo 0) {
      val consumer = list[index].get()
      if (consumer == null || !consumer.isAttachedToWindow) {
        list.removeAt(index)
        continue
      }
      consumer.postInvalidateOnAnimation()
      (consumer as? GlassBackdropConsumer)?.onGlassBackdropInvalidated()
    }
  }

  private fun isAncestor(possibleAncestor: View, view: View): Boolean {
    var current: Any? = view
    while (current is View) {
      if (current === possibleAncestor) return true
      current = current.parent
    }
    return false
  }
}

internal interface GlassBackdropConsumer {
  fun onGlassBackdropInvalidated()
}

/**
 * Isolated API 29+ RenderNode wrapper so older API runtimes never verify RenderNode bytecode.
 */
@RequiresApi(Build.VERSION_CODES.Q)
internal class GlassBackdropNodeHolder(name: String) {
  val node = RenderNode(name)
  var hasDisplayList = false
    private set

  fun record(width: Int, height: Int, draw: (Canvas) -> Unit): Boolean {
    if (width <= 0 || height <= 0) return false
    node.setPosition(0, 0, width, height)
    node.setClipToBounds(true)
    val recordingCanvas = node.beginRecording(width, height)
    try {
      recordingCanvas.enableZ()
      try {
        draw(recordingCanvas)
      } finally {
        recordingCanvas.disableZ()
      }
    } finally {
      node.endRecording()
    }
    hasDisplayList = true
    return true
  }

  fun drawTo(canvas: Canvas) {
    if (hasDisplayList) {
      canvas.drawRenderNode(node)
    }
  }

  fun discard() {
    hasDisplayList = false
    node.discardDisplayList()
  }
}

/**
 * Captures an explicit React Native subtree into a shared RenderNode for glass consumers in the
 * same window and scope. Leaves touch dispatch and Yoga layout untouched.
 */
class T3GlassSourceView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private var registeredToken: IBinder? = null
  private var registeredScopeId: String = ""
  private var sourceDirty = true
  private var recordingBackdrop = false
  private var lastNotifiedVersion = -1L
  private var contentVersion = 0L
  private val windowCoords = IntArray(2)
  private var observedScrollTree: WeakReference<ViewTreeObserver>? = null
  private val scrollChangedListener = ViewTreeObserver.OnScrollChangedListener {
    markDirtyAndNotify()
  }

  private val backdropHolder: Any? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      GlassBackdropNodeHolder("T3GlassSource")
    } else {
      null
    }

  var scopeId: String = ""
    set(value) {
      if (field == value) return
      field = value
      syncRegistration()
    }

  var active: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      if (!value) {
        discardBackdrop()
      } else {
        markDirtyAndNotify()
      }
      syncRegistration()
    }

  fun isRecordingEnabled(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      active &&
      scopeId.isNotEmpty() &&
      isAttachedToWindow &&
      isShown &&
      windowVisibility == VISIBLE &&
      width > 0 &&
      height > 0 &&
      !recordingBackdrop

  fun windowOrigin(): IntArray {
    getLocationInWindow(windowCoords)
    return windowCoords
  }

  fun isCurrentlyRecording(): Boolean = recordingBackdrop

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  fun drawBackdropInto(targetCanvas: Canvas, targetOffsetX: Float, targetOffsetY: Float): Boolean {
    if (!isRecordingEnabled() || !targetCanvas.isHardwareAccelerated) return false
    val holder = backdropHolder as? GlassBackdropNodeHolder ?: return false
    if (sourceDirty || !holder.hasDisplayList) {
      recordSubtree(holder)
    }
    if (!holder.hasDisplayList) return false
    val saveCount = targetCanvas.save()
    targetCanvas.translate(-targetOffsetX, -targetOffsetY)
    holder.drawTo(targetCanvas)
    targetCanvas.restoreToCount(saveCount)
    return true
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    sourceDirty = true
    syncRegistration()
  }

  override fun onDetachedFromWindow() {
    unregisterCurrent()
    discardBackdrop()
    super.onDetachedFromWindow()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    if (visibility != VISIBLE || !isShown || windowVisibility != VISIBLE) {
      unregisterCurrent()
      discardBackdrop()
    } else {
      sourceDirty = true
      syncRegistration()
    }
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != VISIBLE) {
      unregisterCurrent()
      discardBackdrop()
    } else {
      sourceDirty = true
      syncRegistration()
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    if (changed) {
      markDirtyAndNotify()
    }
  }

  override fun onDescendantInvalidated(child: View, target: View) {
    super.onDescendantInvalidated(child, target)
    markDirtyAndNotify()
  }

  @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
  override fun invalidateChildInParent(location: IntArray?, dirty: android.graphics.Rect?): android.view.ViewParent? {
    markDirtyAndNotify()
    return super.invalidateChildInParent(location, dirty)
  }

  override fun dispatchDraw(canvas: Canvas) {
    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      active &&
      scopeId.isNotEmpty() &&
      canvas.isHardwareAccelerated &&
      !recordingBackdrop &&
      width > 0 &&
      height > 0
    ) {
      val token = windowToken
      val holder = backdropHolder as? GlassBackdropNodeHolder
      if (token != null && holder != null && GlassScopeRegistry.hasActiveConsumers(token, scopeId)) {
        val updated = if (sourceDirty || !holder.hasDisplayList) {
          recordSubtree(holder)
        } else {
          false
        }
        if (holder.hasDisplayList) {
          holder.drawTo(canvas)
          if (updated && lastNotifiedVersion != contentVersion) {
            lastNotifiedVersion = contentVersion
            GlassScopeRegistry.notifyConsumers(token, scopeId)
          }
          return
        }
      }
    }
    super.dispatchDraw(canvas)
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun recordSubtree(holder: GlassBackdropNodeHolder): Boolean {
    if (recordingBackdrop || width <= 0 || height <= 0) return false
    recordingBackdrop = true
    return try {
      val recorded = holder.record(width, height) { recordingCanvas ->
        super.dispatchDraw(recordingCanvas)
      }
      if (recorded) {
        sourceDirty = false
      }
      recorded
    } finally {
      recordingBackdrop = false
    }
  }

  private fun markDirtyAndNotify() {
    if (!active || scopeId.isEmpty() || !isAttachedToWindow || !isShown || windowVisibility != VISIBLE) {
      sourceDirty = true
      return
    }
    val wasDirty = sourceDirty
    sourceDirty = true
    contentVersion += 1L
    if (!wasDirty) {
      val token = windowToken ?: return
      if (GlassScopeRegistry.hasActiveConsumers(token, scopeId)) {
        lastNotifiedVersion = contentVersion
        GlassScopeRegistry.notifyConsumers(token, scopeId)
      }
    }
  }

  private fun syncRegistration() {
    val token = if (isAttachedToWindow && active && isShown && windowVisibility == VISIBLE && scopeId.isNotEmpty()) {
      windowToken
    } else {
      null
    }
    if (token === registeredToken && scopeId == registeredScopeId) {
      if (token != null) {
        ensureScrollListener()
      }
      return
    }
    unregisterCurrent()
    if (token != null && scopeId.isNotEmpty()) {
      registeredToken = token
      registeredScopeId = scopeId
      GlassScopeRegistry.registerSource(token, scopeId, this)
      attachScrollListener()
    }
  }

  private fun unregisterCurrent() {
    detachScrollListener()
    val token = registeredToken
    val oldScope = registeredScopeId
    registeredToken = null
    registeredScopeId = ""
    if (token != null && oldScope.isNotEmpty()) {
      GlassScopeRegistry.unregisterSource(token, oldScope, this)
    }
  }

  private fun ensureScrollListener() {
    val current = viewTreeObserver
    val observed = observedScrollTree?.get()
    if (observed === current && current.isAlive) return
    attachScrollListener()
  }

  private fun attachScrollListener() {
    detachScrollListener()
    val observer = viewTreeObserver
    if (observer.isAlive) {
      observer.addOnScrollChangedListener(scrollChangedListener)
      observedScrollTree = WeakReference(observer)
    }
  }

  private fun detachScrollListener() {
    val observer = observedScrollTree?.get()
    observedScrollTree = null
    if (observer != null && observer.isAlive) {
      observer.removeOnScrollChangedListener(scrollChangedListener)
    }
  }

  private fun discardBackdrop() {
    sourceDirty = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      (backdropHolder as? GlassBackdropNodeHolder)?.discard()
    }
  }
}
