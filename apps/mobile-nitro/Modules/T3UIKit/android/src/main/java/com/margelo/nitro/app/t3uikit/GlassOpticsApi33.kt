package com.margelo.nitro.app.t3uikit

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import androidx.annotation.RequiresApi
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * API 33+ native AGSL rounded-box liquid glass refraction renderer backed by RenderNode + RenderEffect.
 * Each effect node carries a transparent sampling pad so edge refraction pulls real neighboring pixels
 * instead of clamping at the shape boundary.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
internal class GlassOpticsApi33 {
  private val capsuleNode = RenderNode("glass-capsule")
  private val orbNode = RenderNode("glass-orb")
  private val lensNode = RenderNode("glass-lens")
  private val itemsNode = RenderNode("glass-items")

  private var shaderFailed = false
  private var lastCapsulePad = 0f
  private var capsuleKey: EffectKey? = null
  private var capsuleEffect: RenderEffect? = null
  private var orbKey: EffectKey? = null
  private var orbEffect: RenderEffect? = null
  private var lensCacheKey: LensCacheKey? = null
  private val lensEffects = arrayOfNulls<RenderEffect>(LENS_LEVEL_COUNT)

  internal var lensEffectBuildCount: Int = 0
    private set

  internal var lensCacheResetCount: Int = 0
    private set

  val isAvailable: Boolean
    get() = !shaderFailed

  private data class EffectKey(
    val width: Int,
    val height: Int,
    val padPx: Int,
    val cornerRadiusPx: Int,
    val dark: Boolean,
  )

  private data class LensCacheKey(
    val baseWidth: Int,
    val baseHeight: Int,
    val padPx: Int,
    val dark: Boolean,
  )

  fun drawCapsule(
    canvas: Canvas,
    width: Int,
    height: Int,
    density: Float,
    dark: Boolean,
    capture: GlassBackdropCapture,
    viewWindowX: Int,
    viewWindowY: Int,
    scaleX: Float = 1f,
    scaleY: Float = 1f,
  ): Boolean {
    if (shaderFailed || width <= 0 || height <= 0 || !canvas.isHardwareAccelerated) return false
    val padPx = ceil(CAPSULE_PAD_DP * density).toInt()
    val paddedW = width + padPx * 2
    val paddedH = height + padPx * 2
    val radiusPx = min(width, height) / 2f
    val key = EffectKey(width, height, padPx, radiusPx.roundToInt(), dark)
    val effect =
      if (key == capsuleKey && capsuleEffect != null) {
        capsuleEffect
      } else {
        buildEffect(
          paddedWidthPx = paddedW.toFloat(),
          paddedHeightPx = paddedH.toFloat(),
          shapeWidthPx = width.toFloat(),
          shapeHeightPx = height.toFloat(),
          cornerRadiusPx = radiusPx,
          bevelWidthPx = CAPSULE_BEVEL_DP * density,
          displacementPx = CAPSULE_DISPLACEMENT_DP * density,
          dispersionPx = CAPSULE_DISPERSION_DP * density,
          blurPx = REST_BLUR_DP * density,
          tintColor = if (dark) DARK_BAR_TINT else LIGHT_BAR_TINT,
          highlightStrength = if (dark) 0.72f else 0.85f,
          dark = dark,
          darkLumaCap = if (dark) DARK_LUMA_CAP else 0f,
        ).also {
          capsuleKey = key
          capsuleEffect = it
        }
      } ?: return false

    lastCapsulePad = padPx.toFloat()
    capsuleNode.setPosition(0, 0, paddedW, paddedH)
    val rc = capsuleNode.beginRecording(paddedW, paddedH)
    val recorded =
      try {
        rc.drawColor(capture.fallbackBgColor)
        rc.translate(padPx.toFloat(), padPx.toFloat())
        recordScaledPage(rc, width, height, capture, viewWindowX, viewWindowY, scaleX, scaleY)
      } finally {
        capsuleNode.endRecording()
      }
    if (!recorded) {
      capsuleNode.discardDisplayList()
      return false
    }
    capsuleNode.setRenderEffect(effect)
    val save = canvas.save()
    canvas.translate(-padPx.toFloat(), -padPx.toFloat())
    canvas.drawRenderNode(capsuleNode)
    canvas.restoreToCount(save)
    return true
  }

  fun drawOrb(
    canvas: Canvas,
    width: Int,
    height: Int,
    density: Float,
    dark: Boolean,
    capture: GlassBackdropCapture,
    viewWindowX: Int,
    viewWindowY: Int,
    scaleX: Float = 1f,
    scaleY: Float = 1f,
  ): Boolean {
    if (shaderFailed || width <= 0 || height <= 0 || !canvas.isHardwareAccelerated) return false
    val padPx = ceil(ORB_PAD_DP * density).toInt()
    val paddedW = width + padPx * 2
    val paddedH = height + padPx * 2
    val radiusPx = min(width, height) / 2f
    val key = EffectKey(width, height, padPx, radiusPx.roundToInt(), dark)
    val effect =
      if (key == orbKey && orbEffect != null) {
        orbEffect
      } else {
        buildEffect(
          paddedWidthPx = paddedW.toFloat(),
          paddedHeightPx = paddedH.toFloat(),
          shapeWidthPx = width.toFloat(),
          shapeHeightPx = height.toFloat(),
          cornerRadiusPx = radiusPx,
          bevelWidthPx = ORB_BEVEL_DP * density,
          displacementPx = ORB_DISPLACEMENT_DP * density,
          dispersionPx = ORB_DISPERSION_DP * density,
          blurPx = REST_BLUR_DP * density,
          tintColor = if (dark) DARK_BAR_TINT else LIGHT_BAR_TINT,
          highlightStrength = if (dark) 0.78f else 0.88f,
          dark = dark,
          darkLumaCap = if (dark) DARK_LUMA_CAP else 0f,
        ).also {
          orbKey = key
          orbEffect = it
        }
      } ?: return false

    orbNode.setPosition(0, 0, paddedW, paddedH)
    val rc = orbNode.beginRecording(paddedW, paddedH)
    val recorded =
      try {
        rc.drawColor(capture.fallbackBgColor)
        rc.translate(padPx.toFloat(), padPx.toFloat())
        recordScaledPage(rc, width, height, capture, viewWindowX, viewWindowY, scaleX, scaleY)
      } finally {
        orbNode.endRecording()
      }
    if (!recorded) {
      orbNode.discardDisplayList()
      return false
    }
    orbNode.setRenderEffect(effect)
    val save = canvas.save()
    canvas.translate(-padPx.toFloat(), -padPx.toFloat())
    canvas.drawRenderNode(orbNode)
    canvas.restoreToCount(save)
    return true
  }

  // Keep background pixels locked to screen coordinates when the capsule or orb scales around its center.
  internal fun recordScaledPage(
    rc: Canvas,
    width: Int,
    height: Int,
    capture: GlassBackdropCapture,
    viewWindowX: Int,
    viewWindowY: Int,
    scaleX: Float,
    scaleY: Float,
  ): Boolean {
    val sx = if (abs(scaleX) > 0.05f) scaleX else 1f
    val sy = if (abs(scaleY) > 0.05f) scaleY else 1f
    if (abs(sx - 1f) <= 0.001f && abs(sy - 1f) <= 0.001f) {
      return capture.drawPageInto(rc, viewWindowX, viewWindowY)
    }
    val halfW = width * 0.5f
    val halfH = height * 0.5f
    val unscaledOriginX = (viewWindowX + halfW * sx - halfW).roundToInt()
    val unscaledOriginY = (viewWindowY + halfH * sy - halfH).roundToInt()
    val save = rc.save()
    rc.scale(1f / sx, 1f / sy, halfW, halfH)
    val ok = capture.drawPageInto(rc, unscaledOriginX, unscaledOriginY)
    rc.restoreToCount(save)
    return ok
  }

  /** Records the tab items row once so the active droplet can refract real icons without ghosting. */
  fun recordAndDrawItems(
    canvas: Canvas,
    width: Int,
    height: Int,
    drawContent: (Canvas) -> Unit,
  ) {
    if (width <= 0 || height <= 0 || !canvas.isHardwareAccelerated) {
      drawContent(canvas)
      return
    }
    itemsNode.setPosition(0, 0, width, height)
    val rc = itemsNode.beginRecording(width, height)
    try {
      drawContent(rc)
    } finally {
      itemsNode.endRecording()
    }
    canvas.drawRenderNode(itemsNode)
  }

  /**
   * Draws the inflated liquid droplet on top of the capsule, refracting the shared page backdrop,
   * capsule glass layer, and recorded tab items as a single premultiplied-alpha replacement pass.
   * Foreground icons must never be dimmed by darkLumaCap (only pure background layers use it).
   */
  fun drawDynamicDroplet(
    canvas: Canvas,
    dropLeft: Float,
    dropTop: Float,
    dropWidth: Int,
    dropHeight: Int,
    baseWidth: Int,
    baseHeight: Int,
    morphProgress: Float,
    stretch: Float = 0f,
    skewX: Float = 0f,
    density: Float,
    dark: Boolean,
    capture: GlassBackdropCapture,
    capsuleWindowX: Int,
    capsuleWindowY: Int,
    capsuleWidth: Int,
    capsuleHeight: Int,
    capsuleScaleX: Float = 1f,
    capsuleScaleY: Float = 1f,
    itemsLeft: Float,
    itemsTop: Float,
    drawCapsuleBackdrop: (Canvas) -> Unit,
  ): Boolean {
    if (
      shaderFailed ||
        dropWidth < 2 ||
        dropHeight < 2 ||
        baseWidth < 2 ||
        baseHeight < 2 ||
        capsuleWidth <= 0 ||
        capsuleHeight <= 0 ||
        !canvas.isHardwareAccelerated
    ) {
      return false
    }
    val padPx = ceil(LENS_PAD_DP * density).toInt()
    val paddedW = baseWidth + padPx * 2
    val paddedH = baseHeight + padPx * 2
    val opticalMorph = (morphProgress + abs(stretch) * 0.55f + abs(skewX) * 1.4f).coerceIn(0f, 1f)
    val level = (opticalMorph * (LENS_LEVEL_COUNT - 1)).roundToInt()
    val effect = resolveLensEffect(level, baseWidth, baseHeight, padPx, density, dark) ?: return false

    val invSx = baseWidth.toFloat() / dropWidth.toFloat()
    val invSy = baseHeight.toFloat() / dropHeight.toFloat()
    val cx = dropWidth * 0.5f
    val cy = dropHeight * 0.5f
    val applySkew = abs(skewX) > 0.0005f
    lensNode.setPosition(0, 0, paddedW, paddedH)
    val rc = lensNode.beginRecording(paddedW, paddedH)
    val recorded =
      try {
        rc.drawColor(capture.fallbackBgColor)
        rc.translate(padPx.toFloat(), padPx.toFloat())
        rc.scale(invSx, invSy)
        // Inverse-skew around droplet center so world pixels & icons stay locked to screen while the outline wobbles.
        if (applySkew) {
          rc.translate(cx, cy)
          rc.skew(-skewX, 0f)
          rc.translate(-cx, -cy)
        }
        rc.translate(-dropLeft, -dropTop)
        // Compensate parent capsule scale only for world-space pageNode; capsule glass and itemsNode are capsule-local.
        val ok =
          recordScaledPage(
            rc = rc,
            width = capsuleWidth,
            height = capsuleHeight,
            capture = capture,
            viewWindowX = capsuleWindowX,
            viewWindowY = capsuleWindowY,
            scaleX = capsuleScaleX,
            scaleY = capsuleScaleY,
          )
        if (!ok) {
          false
        } else {
          drawCapsuleBackdrop(rc)
          if (itemsNode.hasDisplayList()) {
            val saveItems = rc.save()
            rc.translate(itemsLeft, itemsTop)
            rc.drawRenderNode(itemsNode)
            rc.restoreToCount(saveItems)
          }
          true
        }
      } finally {
        lensNode.endRecording()
      }
    if (!recorded) {
      lensNode.discardDisplayList()
      return false
    }
    lensNode.setRenderEffect(effect)
    val fwdSx = dropWidth.toFloat() / baseWidth.toFloat()
    val fwdSy = dropHeight.toFloat() / baseHeight.toFloat()
    val save = canvas.save()
    canvas.translate(dropLeft, dropTop)
    if (applySkew) {
      canvas.translate(cx, cy)
      canvas.skew(skewX, 0f)
      canvas.translate(-cx, -cy)
    }
    canvas.scale(fwdSx, fwdSy)
    canvas.translate(-padPx.toFloat(), -padPx.toFloat())
    canvas.drawRenderNode(lensNode)
    canvas.restoreToCount(save)
    return true
  }

  internal fun resolveLensEffect(
    level: Int,
    baseWidth: Int,
    baseHeight: Int,
    padPx: Int,
    density: Float,
    dark: Boolean,
  ): RenderEffect? {
    val clampedLevel = level.coerceIn(0, LENS_LEVEL_COUNT - 1)
    val cacheKey = LensCacheKey(baseWidth, baseHeight, padPx, dark)
    if (cacheKey != lensCacheKey) {
      lensCacheKey = cacheKey
      lensCacheResetCount++
      for (i in lensEffects.indices) lensEffects[i] = null
    }
    lensEffects[clampedLevel]?.let { return it }
    val u = clampedLevel / (LENS_LEVEL_COUNT - 1).toFloat()
    val t = u
    val paddedW = baseWidth + padPx * 2
    val paddedH = baseHeight + padPx * 2
    val built =
      buildEffect(
        paddedWidthPx = paddedW.toFloat(),
        paddedHeightPx = paddedH.toFloat(),
        shapeWidthPx = baseWidth.toFloat(),
        shapeHeightPx = baseHeight.toFloat(),
        cornerRadiusPx = baseHeight / 2f,
        bevelWidthPx = lerp(LENS_BEVEL_START_DP, LENS_BEVEL_END_DP, t) * density,
        displacementPx = lerp(LENS_DISP_START_DP, LENS_DISP_END_DP, t) * density,
        dispersionPx = lerp(LENS_CHROMA_START_DP, LENS_CHROMA_END_DP, t) * density,
        blurPx = 0f,
        tintColor = if (dark) DARK_DROPLET_TINT else LIGHT_DROPLET_TINT,
        highlightStrength = if (dark) lerp(0.55f, 0.95f, t) else lerp(0.60f, 1.0f, t),
        dark = dark,
        darkLumaCap = 0f,
      )
    if (built != null) {
      lensEffects[clampedLevel] = built
      lensEffectBuildCount++
    }
    return built
  }

  fun drawRecordedCapsuleInto(canvas: Canvas) {
    if (!capsuleNode.hasDisplayList()) return
    val save = canvas.save()
    canvas.translate(-lastCapsulePad, -lastCapsulePad)
    canvas.drawRenderNode(capsuleNode)
    canvas.restoreToCount(save)
  }

  fun release() {
    capsuleNode.discardDisplayList()
    orbNode.discardDisplayList()
    lensNode.discardDisplayList()
    itemsNode.discardDisplayList()
    lastCapsulePad = 0f
    capsuleKey = null
    capsuleEffect = null
    orbKey = null
    orbEffect = null
    lensCacheKey = null
    for (i in lensEffects.indices) lensEffects[i] = null
  }

  private fun buildEffect(
    paddedWidthPx: Float,
    paddedHeightPx: Float,
    shapeWidthPx: Float,
    shapeHeightPx: Float,
    cornerRadiusPx: Float,
    bevelWidthPx: Float,
    displacementPx: Float,
    dispersionPx: Float,
    blurPx: Float,
    tintColor: Int,
    highlightStrength: Float,
    dark: Boolean,
    darkLumaCap: Float,
  ): RenderEffect? {
    if (shaderFailed) return null
    return try {
      val shader = RuntimeShader(AGSL_SOURCE)
      shader.setFloatUniform("resolution", max(paddedWidthPx, 1f), max(paddedHeightPx, 1f))
      shader.setFloatUniform("shapeHalfSize", max(shapeWidthPx * 0.5f, 0.5f), max(shapeHeightPx * 0.5f, 0.5f))
      shader.setFloatUniform("cornerRadius", cornerRadiusPx.coerceIn(0f, min(shapeWidthPx, shapeHeightPx) / 2f))
      shader.setFloatUniform("bevelWidth", max(bevelWidthPx, 1f))
      shader.setFloatUniform("displacement", max(displacementPx, 0f))
      shader.setFloatUniform("dispersion", max(dispersionPx, 0f))
      shader.setFloatUniform(
        "tintColor",
        Color.red(tintColor) / 255f,
        Color.green(tintColor) / 255f,
        Color.blue(tintColor) / 255f,
        Color.alpha(tintColor) / 255f,
      )
      shader.setFloatUniform("highlightStrength", highlightStrength)
      shader.setFloatUniform("darkMode", if (dark) 1f else 0f)
      shader.setFloatUniform("darkLumaCap", darkLumaCap)
      val shaderEffect = RenderEffect.createRuntimeShaderEffect(shader, "content")
      if (blurPx > 0.05f) {
        val blur = RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
        RenderEffect.createChainEffect(shaderEffect, blur)
      } else {
        shaderEffect
      }
    } catch (_: Throwable) {
      shaderFailed = true
      null
    }
  }

  companion object {
    private const val LENS_LEVEL_COUNT = 17
    private const val REST_BLUR_DP = 0f
    private const val CAPSULE_PAD_DP = 20f
    private const val CAPSULE_BEVEL_DP = 20f
    private const val CAPSULE_DISPLACEMENT_DP = 9.2f
    private const val CAPSULE_DISPERSION_DP = 0.12f
    private const val ORB_PAD_DP = 18f
    private const val ORB_BEVEL_DP = 18f
    private const val ORB_DISPLACEMENT_DP = 8.2f
    private const val ORB_DISPERSION_DP = 0.12f
    private const val LENS_PAD_DP = 24f
    private const val LENS_BEVEL_START_DP = 18f
    private const val LENS_BEVEL_END_DP = 26f
    private const val LENS_DISP_START_DP = 8.0f
    private const val LENS_DISP_END_DP = 11.0f
    private const val LENS_CHROMA_START_DP = 0.35f
    private const val LENS_CHROMA_END_DP = 0.85f
    private const val DARK_LUMA_CAP = 0.18f

    private val LIGHT_BAR_TINT = Color.argb((0.14f * 255f).roundToInt(), 255, 255, 255)
    private val DARK_BAR_TINT = Color.argb((0.28f * 255f).roundToInt(), 24, 26, 32)
    private val LIGHT_DROPLET_TINT = Color.argb(10, 255, 255, 255)
    private val DARK_DROPLET_TINT = Color.argb(30, 24, 30, 42)

    private fun lerp(start: Float, end: Float, t: Float): Float = start + (end - start) * t

    private const val AGSL_SOURCE =
      """
      uniform shader content;
      uniform float2 resolution;
      uniform float2 shapeHalfSize;
      uniform float cornerRadius;
      uniform float bevelWidth;
      uniform float displacement;
      uniform float dispersion;
      uniform float4 tintColor;
      uniform float highlightStrength;
      uniform float darkMode;
      uniform float darkLumaCap;

      float sdRoundedBox(float2 p, float2 b, float r) {
        float2 q = abs(p) - b + r;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
      }

      float2 sdRoundedBoxNormal(float2 p, float2 b, float r) {
        float2 inner = max(b - float2(r), float2(0.0));
        float2 s = sign(p);
        float2 q = abs(p) - inner;
        if (q.x > 0.0 && q.y > 0.0) {
          float len = max(length(q), 0.0001);
          return (q / len) * s;
        } else if (q.x > q.y) {
          return float2(s.x == 0.0 ? 1.0 : s.x, 0.0);
        } else {
          return float2(0.0, s.y == 0.0 ? 1.0 : s.y);
        }
      }

      half4 main(float2 fragCoord) {
        float2 local = fragCoord - resolution * 0.5;
        float dist = sdRoundedBox(local, shapeHalfSize, cornerRadius);
        if (dist > 0.5) {
          return half4(0.0);
        }
        float alphaMask = clamp(0.5 - dist, 0.0, 1.0);
        float depth = max(-dist, 0.0);
        float minHalf = min(shapeHalfSize.x, shapeHalfSize.y);
        float rawBevel = max(bevelWidth, 1.0);
        // Reserve at least 24% of the minor axis as a flat 1:1 transparent center window on narrow screens.
        float b = min(rawBevel, max(minHalf * 0.76, 1.0));
        float bScale = b / rawBevel;
        float effDisplacement = displacement * bScale;
        float effDispersion = dispersion * bScale;
        // C1-continuous convex meniscus profile: zero value and slope at the flat center window.
        float x = clamp(1.0 - depth / b, 0.0, 1.0);
        float profile = x * x;
        float2 n = sdRoundedBoxNormal(local, shapeHalfSize, cornerRadius);

        float2 maxUV = max(resolution - float2(0.5), float2(0.5));
        float maxSafeShift = minHalf * 0.65;
        float shift = min(effDisplacement * profile, maxSafeShift);
        float2 sampleUV = clamp(fragCoord - n * shift, float2(0.5), maxUV);
        float chromaStrength = profile * profile;
        half3 refracted;
        if (chromaStrength <= 0.0 || effDispersion <= 0.0) {
          refracted = content.eval(sampleUV).rgb;
        } else {
          float2 chroma = n * effDispersion * chromaStrength;
          float2 uvR = clamp(sampleUV + chroma, float2(0.5), maxUV);
          float2 uvB = clamp(sampleUV - chroma, float2(0.5), maxUV);
          refracted = half3(
            content.eval(uvR).r,
            content.eval(sampleUV).g,
            content.eval(uvB).b
          );
        }

        if (darkMode > 0.5 && darkLumaCap > 0.0) {
          float luma = dot(float3(refracted), float3(0.2126, 0.7152, 0.0722));
          if (luma > darkLumaCap) {
            float softLuma = darkLumaCap + (luma - darkLumaCap) * 0.08;
            refracted = half3(float3(refracted) * (softLuma / max(luma, 0.0001)));
          }
        }

        half3 color = mix(refracted, half3(tintColor.rgb), half(tintColor.a));

        float outerHairline = 1.0 - smoothstep(0.0, 2.4, depth);
        float2 lightDir = normalize(float2(-0.35, -1.0));
        float ndl = dot(n, lightDir);
        float topMag = max(ndl, 0.0);
        float botMag = max(-ndl, 0.0);
        float rimScale = darkMode > 0.5 ? 0.42 : 0.58;
        float directional = 0.18 + 0.82 * topMag * sqrt(topMag) + 0.36 * botMag * botMag;
        float rimWhite = outerHairline * directional * rimScale * highlightStrength;
        color = mix(color, half3(1.0), half(clamp(rimWhite, 0.0, rimScale)));

        float br = max(dot(n, normalize(float2(0.35, 1.0))), 0.0);
        float bottomDark = br * br * outerHairline;
        color *= half(1.0 - bottomDark * (darkMode > 0.5 ? 0.18 : 0.08));

        // Keep edge0 < edge1 for well-defined AGSL smoothstep across all GPU drivers.
        float wallContour = (1.0 - smoothstep(b * 0.14, b * 0.55, depth)) * (1.0 - outerHairline);
        color *= half(1.0 - wallContour * (darkMode > 0.5 ? 0.08 : 0.015));

        return half4(color * half(alphaMask), half(alphaMask));
      }
      """
  }
}
