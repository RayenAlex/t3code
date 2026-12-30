package com.margelo.nitro.app.t3uikit

import android.graphics.Canvas
import android.graphics.RenderNode
import android.os.Build
import android.view.View
import android.view.ViewTreeObserver
import androidx.annotation.RequiresApi
import java.lang.ref.WeakReference
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Dirty-driven shared GPU RenderNode recorder for the compact page container (mainRow).
 * Never runs a standing Choreographer loop and refuses recursive captures.
 */
internal class GlassBackdropCapture {
  private var sourceRef: WeakReference<View>? = null
  private var consumerRef: WeakReference<View>? = null
  private var onUpdated: (() -> Unit)? = null
  private var scrollListener: ViewTreeObserver.OnScrollChangedListener? = null
  private var preDrawListener: ViewTreeObserver.OnPreDrawListener? = null
  private var sourceLayoutListener: View.OnLayoutChangeListener? = null
  private var consumerLayoutListener: View.OnLayoutChangeListener? = null

  private var sourceDirty = true
  private var dockOnlyInvalidation = false
  internal var fallbackBgColor: Int = 0xFFFFFFFF.toInt()
    private set
  private var attached = false

  private val consumerLoc = IntArray(2)
  private val sourceLoc = IntArray(2)

  private val nodeHolder: Api29NodeHolder? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Api29NodeHolder() else null

  internal var recordingBackdrop: Boolean = false
    private set

  internal var pageRecordCount: Long = 0L
    private set

  internal var generation: Long = 0L
    private set

  internal var hasValidCapture: Boolean = false
    private set

  internal var captureLeft: Int = 0
    private set

  internal var captureTop: Int = 0
    private set

  internal var captureWidth: Int = 0
    private set

  internal var captureHeight: Int = 0
    private set

  internal var sourceOriginX: Int = 0
    private set

  internal var sourceOriginY: Int = 0
    private set

  fun setFallbackBgColor(color: Int) {
    if (fallbackBgColor == color) return
    fallbackBgColor = color
    sourceDirty = true
  }

  /** Marks that the upcoming PreDraw originates solely from dock gesture/spring invalidation. */
  fun markDockOnlyFrame() {
    dockOnlyInvalidation = true
  }

  fun attach(source: View, consumer: View, onBackdropUpdated: () -> Unit) {
    if (attached && sourceRef?.get() === source && consumerRef?.get() === consumer) {
      onUpdated = onBackdropUpdated
      return
    }
    detach()
    if (containsView(source, consumer)) return
    attached = true
    sourceRef = WeakReference(source)
    consumerRef = WeakReference(consumer)
    onUpdated = onBackdropUpdated
    sourceDirty = true
    dockOnlyInvalidation = false

    val scroll = ViewTreeObserver.OnScrollChangedListener { sourceDirty = true }
    scrollListener = scroll
    if (source.viewTreeObserver.isAlive) {
      source.viewTreeObserver.addOnScrollChangedListener(scroll)
    }

    val preDraw =
      ViewTreeObserver.OnPreDrawListener {
        val currentSource = sourceRef?.get()
        val currentConsumer = consumerRef?.get()
        if (currentSource != null && currentConsumer != null) {
          val updated = onPreDraw(currentSource, currentConsumer)
          if (updated) {
            dockOnlyInvalidation = true
            onUpdated?.invoke()
          }
        }
        true
      }
    preDrawListener = preDraw
    if (source.viewTreeObserver.isAlive) {
      source.viewTreeObserver.addOnPreDrawListener(preDraw)
    }

    val layout =
      View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
        if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
          sourceDirty = true
        }
      }
    sourceLayoutListener = layout
    source.addOnLayoutChangeListener(layout)
    consumerLayoutListener = layout
    consumer.addOnLayoutChangeListener(layout)
  }

  fun detach() {
    attached = false
    val source = sourceRef?.get()
    val consumer = consumerRef?.get()
    if (source != null) {
      sourceLayoutListener?.let(source::removeOnLayoutChangeListener)
      val vto = source.viewTreeObserver
      if (vto.isAlive) {
        scrollListener?.let(vto::removeOnScrollChangedListener)
        preDrawListener?.let(vto::removeOnPreDrawListener)
      }
    }
    if (consumer != null) {
      consumerLayoutListener?.let(consumer::removeOnLayoutChangeListener)
    }
    scrollListener = null
    preDrawListener = null
    sourceLayoutListener = null
    consumerLayoutListener = null
    sourceRef = null
    consumerRef = null
    onUpdated = null
    sourceDirty = true
    dockOnlyInvalidation = false
    hasValidCapture = false
    captureLeft = 0
    captureTop = 0
    captureWidth = 0
    captureHeight = 0
    recordingBackdrop = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      nodeHolder?.release()
    }
  }

  /** Called when the dock is hidden or unmounted so the cached display list is released immediately. */
  fun discard() {
    hasValidCapture = false
    sourceDirty = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      nodeHolder?.release()
    }
  }

  /** Forces the next PreDraw or explicit capture call to re-record the backdrop. */
  fun invalidateSource() {
    sourceDirty = true
  }

  internal fun onPreDraw(source: View, consumer: View): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false
    if (consumer.visibility != View.VISIBLE || !consumer.isHardwareAccelerated) {
      dockOnlyInvalidation = false
      return false
    }
    val wasDockOnly = dockOnlyInvalidation
    dockOnlyInvalidation = false
    val rectValid = computeSampleRect(source, consumer)
    if (!rectValid) {
      discard()
      return false
    }
    val needsRecord = sourceDirty || !hasValidCapture || !wasDockOnly
    if (!needsRecord) return false
    return captureNow(source, consumer)
  }

  internal fun captureNow(source: View, consumer: View): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    if (recordingBackdrop) return false
    if (!source.isAttachedToWindow || !consumer.isAttachedToWindow) return false
    if (source.width <= 0 || source.height <= 0 || consumer.width <= 0 || consumer.height <= 0) {
      return false
    }
    if (containsView(source, consumer)) return false
    val holder = nodeHolder ?: return false
    if (!computeSampleRect(source, consumer)) {
      discard()
      return false
    }
    recordingBackdrop = true
    return try {
      val ok =
        holder.record(
          source = source,
          width = captureWidth,
          height = captureHeight,
          translateX = (sourceOriginX - captureLeft).toFloat(),
          translateY = (sourceOriginY - captureTop).toFloat(),
          fallbackBgColor = fallbackBgColor,
        )
      if (ok) {
        hasValidCapture = true
        sourceDirty = false
        pageRecordCount++
        generation++
      }
      ok
    } finally {
      recordingBackdrop = false
    }
  }

  internal fun drawPageInto(canvas: Canvas, viewWindowX: Int, viewWindowY: Int): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    if (!hasValidCapture) return false
    val holder = nodeHolder ?: return false
    return holder.drawInto(
      canvas,
      dx = (captureLeft - viewWindowX).toFloat(),
      dy = (captureTop - viewWindowY).toFloat(),
    )
  }

  private fun computeSampleRect(source: View, consumer: View): Boolean {
    if (source.width <= 0 || source.height <= 0 || consumer.width <= 0 || consumer.height <= 0) {
      return false
    }
    consumer.getLocationInWindow(consumerLoc)
    source.getLocationInWindow(sourceLoc)
    val padPx = (CAPTURE_PADDING_DP * consumer.resources.displayMetrics.density).roundToInt()
    val srcL = sourceLoc[0]
    val srcT = sourceLoc[1]
    val srcR = srcL + source.width
    val srcB = srcT + source.height

    val reqL = consumerLoc[0] - padPx
    val reqT = consumerLoc[1] - padPx
    val reqR = consumerLoc[0] + consumer.width + padPx
    val reqB = consumerLoc[1] + consumer.height + padPx

    val left = max(srcL, reqL)
    val top = max(srcT, reqT)
    val right = min(srcR, reqR)
    val bottom = min(srcB, reqB)
    val width = right - left
    val height = bottom - top
    if (width <= 0 || height <= 0) return false

    if (
      left != captureLeft ||
        top != captureTop ||
        width != captureWidth ||
        height != captureHeight ||
        srcL != sourceOriginX ||
        srcT != sourceOriginY
    ) {
      captureLeft = left
      captureTop = top
      captureWidth = width
      captureHeight = height
      sourceOriginX = srcL
      sourceOriginY = srcT
      sourceDirty = true
    }
    return true
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private class Api29NodeHolder {
    private val pageNode = RenderNode("glass-backdrop-page")

    fun record(
      source: View,
      width: Int,
      height: Int,
      translateX: Float,
      translateY: Float,
      fallbackBgColor: Int,
    ): Boolean {
      if (width <= 0 || height <= 0) return false
      pageNode.setPosition(0, 0, width, height)
      val rc = pageNode.beginRecording(width, height)
      return try {
        rc.drawColor(fallbackBgColor)
        rc.translate(translateX, translateY)
        source.draw(rc)
        true
      } catch (_: Throwable) {
        false
      } finally {
        pageNode.endRecording()
      }
    }

    fun drawInto(canvas: Canvas, dx: Float, dy: Float): Boolean {
      if (!pageNode.hasDisplayList()) return false
      val save = canvas.save()
      canvas.translate(dx, dy)
      canvas.drawRenderNode(pageNode)
      canvas.restoreToCount(save)
      return true
    }

    fun release() {
      pageNode.discardDisplayList()
    }
  }

  companion object {
    private const val CAPTURE_PADDING_DP = 48f

    internal fun containsView(ancestor: View, candidate: View): Boolean {
      var cur: Any? = candidate
      while (cur != null) {
        if (cur === ancestor) return true
        cur = (cur as? View)?.parent
      }
      return false
    }
  }
}
