package expo.modules.t3nativecontrols

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import androidx.annotation.RequiresApi
import kotlin.math.ceil
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Shared AGSL liquid glass SDF refraction effects isolated behind API 33.
 * Matches the optical parameters of the Nitro dock while keeping zero per-frame effect allocations.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
internal object GlassOpticsApi33 {
  const val LENS_STEP_COUNT = 17

  private const val AGSL_SOURCE = """
    uniform shader content;
    uniform float2 resolution;
    uniform float2 shapeHalfSize;
    uniform float radius;
    uniform float bevelWidth;
    uniform float displacement;
    uniform float dispersion;
    uniform half4 tintColor;
    uniform float fresnelStrength;
    uniform float darkMode;
    uniform float isLens;

    float sdRoundBox(float2 p, float2 b, float r) {
      float2 q = abs(p) - b + float2(r);
      return min(max(q.x, q.y), 0.0) + length(max(q, float2(0.0))) - r;
    }

    half4 main(float2 fragCoord) {
      float2 halfSize = shapeHalfSize;
      float clampedRadius = min(radius, min(halfSize.x, halfSize.y));
      float2 p = fragCoord - resolution * 0.5;
      float d = sdRoundBox(p, halfSize, clampedRadius);
      float edgeAlpha = 1.0 - smoothstep(-0.75, 0.75, d);
      if (edgeAlpha <= 0.001) {
        return half4(0.0);
      }

      float eps = 1.0;
      float gx = sdRoundBox(p + float2(eps, 0.0), halfSize, clampedRadius)
        - sdRoundBox(p - float2(eps, 0.0), halfSize, clampedRadius);
      float gy = sdRoundBox(p + float2(0.0, eps), halfSize, clampedRadius)
        - sdRoundBox(p - float2(0.0, eps), halfSize, clampedRadius);
      float2 grad = float2(gx, gy);
      float2 normal = grad / max(length(grad), 0.0001);

      float inset = max(0.0, -d);
      float minHalf = min(halfSize.x, halfSize.y);
      float rawBevel = max(bevelWidth, 1.0);
      // Reserve at least 24% of the minor axis as a flat 1:1 transparent center window on narrow screens.
      float b = min(rawBevel, max(minHalf * 0.76, 1.0));
      float bScale = b / rawBevel;
      float effDisplacement = displacement * bScale;
      float effDispersion = dispersion * bScale;
      float x = clamp(1.0 - inset / b, 0.0, 1.0);
      float profile = x * x;

      // Snell's law inward convex refraction: stretches text continuously along the curved glass rim.
      float maxSafeShift = minHalf * 0.65;
      float shift = min(profile * effDisplacement, maxSafeShift);
      float2 baseCoord = fragCoord - normal * shift;
      float2 dispDir = normal * (profile * profile * effDispersion);
      float2 minCoord = float2(0.5);
      float2 maxCoord = max(minCoord, resolution - float2(0.5));

      half4 sR = content.eval(clamp(baseCoord + dispDir, minCoord, maxCoord));
      half4 sG = content.eval(clamp(baseCoord, minCoord, maxCoord));
      half4 sB = content.eval(clamp(baseCoord - dispDir, minCoord, maxCoord));
      half3 rgb = half3(sR.r, sG.g, sB.b);
      float sampleAlpha = sG.a;
      if (sampleAlpha > 0.001 && sampleAlpha < 0.999) {
        rgb = clamp(rgb / half(sampleAlpha), half3(0.0), half3(1.0));
      }
      half3 fallbackBase = darkMode > 0.5 ? half3(0.06, 0.065, 0.08) : half3(0.96, 0.965, 0.975);
      rgb = mix(fallbackBase, rgb, half(sampleAlpha));

      if (darkMode > 0.5 && isLens < 0.5) {
        half luma = dot(rgb, half3(0.2126, 0.7152, 0.0722));
        half cap = 0.18;
        if (luma > cap) {
          half compressed = cap + (luma - cap) * 0.08;
          rgb *= compressed / max(luma, 0.001);
        }
      }

      rgb = mix(rgb, tintColor.rgb, tintColor.a);

      float outerHairline = 1.0 - smoothstep(0.0, 2.4, inset);
      float topLight = clamp(-normal.y * 0.65 - normal.x * 0.30 + 0.30, 0.0, 1.0);
      float bottomLight = clamp(normal.y * 0.55 + normal.x * 0.25, 0.0, 1.0);
      half fresnel = half(
        outerHairline * (0.18 + 0.82 * topLight + 0.34 * bottomLight) * fresnelStrength
      );
      half3 rimColor = mix(
        half3(1.0),
        half3(0.84, 0.94, 1.0),
        half(isLens * clamp(-normal.x, 0.0, 1.0) * 0.65)
      );
      rimColor = mix(
        rimColor,
        half3(0.88, 0.90, 1.0),
        half(isLens * clamp(normal.x, 0.0, 1.0) * 0.65)
      );
      rgb = clamp(rgb + rimColor * fresnel, half3(0.0), half3(1.0));

      float wallContour = (1.0 - smoothstep(b * 0.14, b * 0.55, inset)) * (1.0 - outerHairline);
      rgb *= half(1.0 - wallContour * (darkMode > 0.5 ? 0.08 : 0.015));

      return half4(rgb * half(edgeAlpha), half(edgeAlpha));
    }
  """

  @Volatile
  private var shaderCompileFailed = false

  fun isAvailable(): Boolean = !shaderCompileFailed

  private fun buildEffect(
    shapeWidthPx: Float,
    shapeHeightPx: Float,
    padPx: Int,
    radiusPx: Float,
    bevelPx: Float,
    displacementPx: Float,
    dispersionPx: Float,
    blurPx: Float,
    tintColor: Int,
    fresnelStrength: Float,
    dark: Boolean,
    isLens: Boolean,
  ): RenderEffect? {
    if (shaderCompileFailed || shapeWidthPx <= 1f || shapeHeightPx <= 1f) return null
    val totalWidthPx = shapeWidthPx + padPx * 2f
    val totalHeightPx = shapeHeightPx + padPx * 2f
    return try {
      val shader = RuntimeShader(AGSL_SOURCE)
      shader.setFloatUniform("resolution", totalWidthPx, totalHeightPx)
      shader.setFloatUniform("shapeHalfSize", shapeWidthPx * 0.5f, shapeHeightPx * 0.5f)
      shader.setFloatUniform("radius", min(radiusPx, min(shapeWidthPx, shapeHeightPx) * 0.5f))
      shader.setFloatUniform("bevelWidth", bevelPx.coerceAtLeast(1f))
      shader.setFloatUniform("displacement", displacementPx.coerceAtLeast(0f))
      shader.setFloatUniform("dispersion", dispersionPx.coerceAtLeast(0f))
      shader.setFloatUniform(
        "tintColor",
        Color.red(tintColor) / 255f,
        Color.green(tintColor) / 255f,
        Color.blue(tintColor) / 255f,
        Color.alpha(tintColor) / 255f,
      )
      shader.setFloatUniform("fresnelStrength", fresnelStrength)
      shader.setFloatUniform("darkMode", if (dark) 1f else 0f)
      shader.setFloatUniform("isLens", if (isLens) 1f else 0f)
      val shaderEffect = RenderEffect.createRuntimeShaderEffect(shader, "content")
      if (blurPx > 0.05f) {
        val blurEffect = RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
        RenderEffect.createChainEffect(shaderEffect, blurEffect)
      } else {
        shaderEffect
      }
    } catch (_: Throwable) {
      shaderCompileFailed = true
      null
    }
  }

  private fun surfaceTint(dark: Boolean): Int =
    if (dark) Color.argb((0.28f * 255).roundToInt(), 24, 26, 32)
    else Color.argb((0.14f * 255).roundToInt(), 255, 255, 255)

  private fun lensTint(dark: Boolean): Int =
    if (dark) Color.argb(30, 24, 30, 42)
    else Color.argb(10, 255, 255, 255)

  class SurfaceEffectCache(
    private val name: String,
    private val padDp: Float,
    private val bevelDp: Float,
    private val displacementDp: Float,
    private val dispersionDp: Float,
    private val blurDp: Float,
  ) {
    val node = RenderNode(name)
    private var cachedWidth = -1
    private var cachedHeight = -1
    private var cachedDark = false
    private var cachedDensity = -1f
    private var cachedPadPx = 0
    private var cachedEffect: RenderEffect? = null

    fun prepare(width: Int, height: Int, dark: Boolean, density: Float): Boolean {
      if (shaderCompileFailed || width <= 1 || height <= 1) return false
      if (
        cachedWidth != width ||
        cachedHeight != height ||
        cachedDark != dark ||
        cachedDensity != density
      ) {
        cachedWidth = width
        cachedHeight = height
        cachedDark = dark
        cachedDensity = density
        cachedPadPx = ceil(padDp * density).toInt().coerceAtLeast(0)
        cachedEffect = buildEffect(
          shapeWidthPx = width.toFloat(),
          shapeHeightPx = height.toFloat(),
          padPx = cachedPadPx,
          radiusPx = height * 0.5f,
          bevelPx = bevelDp * density,
          displacementPx = displacementDp * density,
          dispersionPx = dispersionDp * density,
          blurPx = blurDp * density,
          tintColor = surfaceTint(dark),
          fresnelStrength = if (dark) 0.24f else 0.44f,
          dark = dark,
          isLens = false,
        )
        node.setRenderEffect(cachedEffect)
      }
      return cachedEffect != null
    }

    fun recordAndDraw(canvas: Canvas, width: Int, height: Int, drawContent: (Canvas) -> Unit) {
      val pad = cachedPadPx
      val totalWidth = width + pad * 2
      val totalHeight = height + pad * 2
      node.setPosition(0, 0, totalWidth, totalHeight)
      node.setClipToBounds(true)
      val rec = node.beginRecording(totalWidth, totalHeight)
      try {
        rec.translate(pad.toFloat(), pad.toFloat())
        drawContent(rec)
      } finally {
        node.endRecording()
      }
      val saveCount = canvas.save()
      canvas.translate(-pad.toFloat(), -pad.toFloat())
      canvas.drawRenderNode(node)
      canvas.restoreToCount(saveCount)
    }

    fun discard() {
      node.discardDisplayList()
    }
  }

  /** Pre-caches 17 quantized droplet strength steps (0..16) to avoid per-frame allocations. */
  class LensEffectCache(name: String, private val padDp: Float) {
    val node = RenderNode(name)
    private val effects = arrayOfNulls<RenderEffect>(LENS_STEP_COUNT)
    private var cachedWidth = -1
    private var cachedHeight = -1
    private var cachedDark = false
    private var cachedDensity = -1f
    private var cachedPadPx = 0
    private var appliedStep = -1

    fun prepare(width: Int, height: Int, dark: Boolean, density: Float, progress: Float): Boolean {
      if (shaderCompileFailed || width <= 1 || height <= 1) return false
      if (
        cachedWidth != width ||
        cachedHeight != height ||
        cachedDark != dark ||
        cachedDensity != density
      ) {
        cachedWidth = width
        cachedHeight = height
        cachedDark = dark
        cachedDensity = density
        cachedPadPx = ceil(padDp * density).toInt().coerceAtLeast(0)
        appliedStep = -1
        for (step in 0 until LENS_STEP_COUNT) {
          val t = step.toFloat() / (LENS_STEP_COUNT - 1).toFloat()
          effects[step] = buildEffect(
            shapeWidthPx = width.toFloat(),
            shapeHeightPx = height.toFloat(),
            padPx = cachedPadPx,
            radiusPx = height * 0.5f,
            bevelPx = (18f + 8f * t) * density,
            displacementPx = (8.0f + 3.0f * t) * density,
            dispersionPx = (0.35f + 0.50f * t) * density,
            blurPx = 0f,
            tintColor = lensTint(dark),
            fresnelStrength = (if (dark) 0.24f else 0.42f) + (if (dark) 0.26f else 0.34f) * t,
            dark = dark,
            isLens = true,
          )
          if (shaderCompileFailed) {
            effects.fill(null)
            return false
          }
        }
      }
      val step = (progress.coerceIn(0f, 1f) * (LENS_STEP_COUNT - 1)).roundToInt()
        .coerceIn(0, LENS_STEP_COUNT - 1)
      val effect = effects[step] ?: return false
      if (appliedStep != step) {
        appliedStep = step
        node.setRenderEffect(effect)
      }
      return true
    }

    fun recordAndDraw(
      canvas: Canvas,
      bufferWidth: Int,
      bufferHeight: Int,
      clearColor: Int? = null,
      skewX: Float = 0f,
      drawContent: (Canvas) -> Unit,
    ) {
      val pad = cachedPadPx
      val totalWidth = bufferWidth + pad * 2
      val totalHeight = bufferHeight + pad * 2
      val centerX = bufferWidth * 0.5f
      val centerY = bufferHeight * 0.5f
      val hasSkew = kotlin.math.abs(skewX) > 0.0005f
      node.setPosition(0, 0, totalWidth, totalHeight)
      node.setClipToBounds(true)
      val rec = node.beginRecording(totalWidth, totalHeight)
      try {
        if (clearColor != null) {
          rec.drawColor(clearColor)
        }
        rec.translate(pad.toFloat(), pad.toFloat())
        if (hasSkew) {
          rec.translate(centerX, centerY)
          rec.skew(-skewX, 0f)
          rec.translate(-centerX, -centerY)
        }
        drawContent(rec)
      } finally {
        node.endRecording()
      }
      val saveCount = canvas.save()
      if (hasSkew) {
        canvas.translate(centerX, centerY)
        canvas.skew(skewX, 0f)
        canvas.translate(-centerX, -centerY)
      }
      canvas.translate(-pad.toFloat(), -pad.toFloat())
      canvas.drawRenderNode(node)
      canvas.restoreToCount(saveCount)
    }

    fun discard() {
      node.discardDisplayList()
    }
  }

  fun createCapsuleCache() = SurfaceEffectCache(
    name = "T3GlassCapsule",
    padDp = 20f,
    bevelDp = 20f,
    displacementDp = 9.2f,
    dispersionDp = 0.12f,
    blurDp = 0f,
  )

  fun createOrbCache() = SurfaceEffectCache(
    name = "T3GlassOrb",
    padDp = 18f,
    bevelDp = 18f,
    displacementDp = 8.2f,
    dispersionDp = 0.12f,
    blurDp = 0f,
  )

  fun createLensCache() = LensEffectCache(
    name = "T3GlassLens",
    padDp = 24f,
  )
}
