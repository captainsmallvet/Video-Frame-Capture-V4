/**
 * Bulletproof Cross-Browser Video Frame Capture Utilities
 * Specifically handles Firefox Gecko media decoder / seeking / GPU surface readback quirks
 * so captured frames are never blank/transparent/black unless the frame itself is truly black.
 */

export interface FrameCaptureResult {
  dataUrl: string;
  width: number;
  height: number;
  method: 'canvas2d' | 'imagebitmap' | 'webgl' | 'nudged-canvas2d' | 'nudged-webgl';
  isSolidBlack: boolean;
  isFirefox: boolean;
}

export function detectFirefox(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /firefox/i.test(navigator.userAgent);
}

/**
 * Waits until the <video> element is no longer seeking and has readyState >= 2 (HAVE_CURRENT_DATA),
 * then waits for presentation frame flush via requestVideoFrameCallback / requestAnimationFrame.
 */
async function waitForVideoFrameReady(video: HTMLVideoElement, timeoutMs = 2500): Promise<void> {
  if (video.seeking || video.readyState < 2) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', checkReady);
        video.removeEventListener('canplay', checkReady);
        video.removeEventListener('loadeddata', checkReady);
        clearTimeout(timer);
        resolve();
      };

      const checkReady = () => {
        if (!video.seeking && video.readyState >= 2) {
          done();
        }
      };

      video.addEventListener('seeked', checkReady);
      video.addEventListener('canplay', checkReady);
      video.addEventListener('loadeddata', checkReady);

      const timer = setTimeout(done, timeoutMs);
    });
  }

  // Give Firefox/Gecko compositor time to paint the newly decoded frame into its ImageContainer
  if ('requestVideoFrameCallback' in video) {
    await new Promise<void>((resolve) => {
      let called = false;
      const finish = () => {
        if (!called) {
          called = true;
          resolve();
        }
      };
      try {
        (video as any).requestVideoFrameCallback(finish);
      } catch {
        finish();
      }
      // On paused videos, requestVideoFrameCallback may not fire unless a frame was just presented
      setTimeout(finish, 120);
    });
  }

  // Double animation frame flush ensures WebRender / GPU surface sync
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

/**
 * Inspects a sample grid of pixels on a 2D canvas to determine whether:
 * - allTransparent: every sampled pixel has alpha === 0 (drawImage failed / frame buffer empty)
 * - allBlack: every sampled pixel has RGB near zero (r<=2, g<=2, b<=2)
 */
function inspectCanvasPixels(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): { allTransparent: boolean; allBlack: boolean } {
  try {
    // Sample a fast 16x16 grid across the interior of the frame (avoids allocating full 4K ImageData)
    const cols = 16;
    const rows = 16;
    let hasAlpha = false;
    let hasColor = false;

    for (let r = 1; r <= rows; r++) {
      const y = Math.min(height - 1, Math.floor((r / (rows + 1)) * height));
      const rowData = ctx.getImageData(0, y, width, 1).data;
      for (let c = 1; c <= cols; c++) {
        const x = Math.min(width - 1, Math.floor((c / (cols + 1)) * width));
        const idx = x * 4;
        const red = rowData[idx];
        const green = rowData[idx + 1];
        const blue = rowData[idx + 2];
        const alpha = rowData[idx + 3];

        if (alpha > 0) hasAlpha = true;
        if (red > 3 || green > 3 || blue > 3) hasColor = true;

        if (hasAlpha && hasColor) {
          return { allTransparent: false, allBlack: false };
        }
      }
    }

    return {
      allTransparent: !hasAlpha,
      allBlack: !hasColor,
    };
  } catch {
    // If security/tainted error occurs, skip inspection
    return { allTransparent: false, allBlack: false };
  }
}

// Reusable singleton WebGL offscreen canvas to avoid exhausting browser WebGL contexts
let cachedWebglCanvas: HTMLCanvasElement | null = null;

/**
 * Fallback 2: Extracts a video frame via WebGL GPU texture upload (`texImage2D`)
 * In Firefox, Canvas 2D CPU readback can sometimes return black for GPU-decoded frames
 * while WebGL `texImage2D(..., video)` reads the GPU surface directly.
 */
function drawVideoViaWebGL(
  video: HTMLVideoElement,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number
): boolean {
  try {
    if (!cachedWebglCanvas) {
      cachedWebglCanvas = document.createElement('canvas');
    }
    const glCanvas = cachedWebglCanvas;
    glCanvas.width = width;
    glCanvas.height = height;

    const gl =
      (glCanvas.getContext('webgl2', { preserveDrawingBuffer: true, alpha: false }) as WebGL2RenderingContext | null) ||
      (glCanvas.getContext('webgl', { preserveDrawingBuffer: true, alpha: false }) as WebGLRenderingContext | null);

    if (!gl || gl.isContextLost()) {
      return false;
    }

    const vsSource = `
      attribute vec2 a_pos;
      attribute vec2 a_uv;
      varying vec2 v_uv;
      void main() {
        gl_Position = vec4(a_pos, 0.0, 1.0);
        v_uv = a_uv;
      }
    `;
    const fsSource = `
      precision mediump float;
      uniform sampler2D u_tex;
      varying vec2 v_uv;
      void main() {
        gl_FragColor = texture2D(u_tex, v_uv);
      }
    `;

    const compileShader = (type: number, source: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    };

    const vs = compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSource);
    if (!vs || !fs) return false;

    const program = gl.createProgram();
    if (!program) return false;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return false;
    }

    gl.useProgram(program);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const uvLoc = gl.getAttribLocation(program, 'a_uv');
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.finish();

    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(glCanvas, 0, 0, width, height);

    // Cleanup per-call GL objects while keeping context alive
    gl.deleteTexture(tex);
    gl.deleteBuffer(posBuf);
    gl.deleteBuffer(uvBuf);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(program);

    return true;
  } catch {
    return false;
  }
}

/**
 * Fallback 1: Extracts frame using createImageBitmap(video) which forces synchronous texture realization in Gecko.
 */
async function drawVideoViaImageBitmap(
  video: HTMLVideoElement,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number
): Promise<boolean> {
  if (typeof createImageBitmap !== 'function') return false;
  try {
    const bitmap = await createImageBitmap(video);
    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Executes a multi-stage capture pipeline to extract a sharp, non-blank frame from <video>.
 */
export async function captureVideoFrameBulletproof(
  video: HTMLVideoElement,
  fps: number,
  explicitDuration?: number
): Promise<FrameCaptureResult> {
  const isFirefox = detectFirefox();
  const videoDuration = explicitDuration || video.duration || 0;

  // 1. Ensure video is not at EOF where Firefox often drops the last frame to black
  if (video.ended && videoDuration > 0.02) {
    video.currentTime = Math.max(0, videoDuration - Math.max(0.02, 1 / fps));
  }

  // 2. Align cleanly to nearest frame center only if needed, clamped safely inside [0, duration - 0.005]
  if (videoDuration > 0.01) {
    const frameDuration = 1 / fps;
    const totalFrames = Math.max(1, Math.floor(videoDuration * fps));
    const currentFrameNum = Math.max(0, Math.min(totalFrames - 1, Math.round(video.currentTime * fps)));
    const maxSafeTime = Math.max(0, videoDuration - 0.005);
    const exactCenterTime = Math.max(0, Math.min(maxSafeTime, (currentFrameNum * frameDuration) + (frameDuration * 0.5)));

    // Only seek if we are significantly off-frame (> half frame or different frame)
    if (Math.abs(video.currentTime - exactCenterTime) > frameDuration * 0.35 || video.seeking) {
      video.currentTime = exactCenterTime;
    }
  }

  // 3. Wait properly (up to 2500ms) for Firefox seeking & decoding to settle completely
  await waitForVideoFrameReady(video, 2500);

  const width = video.videoWidth || video.clientWidth || 1280;
  const height = video.videoHeight || video.clientHeight || 720;
  if (width === 0 || height === 0) {
    throw new Error('Video dimensions not ready yet. Please wait for the video to load.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // --- STAGE 1: Standard Canvas 2D drawImage ---
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(video, 0, 0, width, height);
  let check = inspectCanvasPixels(ctx, width, height);
  if (!check.allTransparent && !check.allBlack) {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width,
      height,
      method: 'canvas2d',
      isSolidBlack: false,
      isFirefox,
    };
  }

  // --- STAGE 2: ImageBitmap Extraction (Forces Gecko texture copy) ---
  const bitmapOk = await drawVideoViaImageBitmap(video, ctx, width, height);
  if (bitmapOk) {
    check = inspectCanvasPixels(ctx, width, height);
    if (!check.allTransparent && !check.allBlack) {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'imagebitmap',
        isSolidBlack: false,
        isFirefox,
      };
    }
  }

  // --- STAGE 3: WebGL GPU Texture Copy ---
  const webglOk = drawVideoViaWebGL(video, ctx, width, height);
  if (webglOk) {
    check = inspectCanvasPixels(ctx, width, height);
    if (!check.allTransparent && !check.allBlack) {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'webgl',
        isSolidBlack: false,
        isFirefox,
      };
    }
  }

  // --- STAGE 4: Decoder Nudge (Muted micro-play or ±1ms seek nudge for stalled Firefox decoder) ---
  const prevTime = video.currentTime;
  const prevMuted = video.muted;
  try {
    // Try micro seek nudge within the same frame
    const nudgeTime = prevTime > 0.01 ? prevTime - 0.002 : Math.min(videoDuration, prevTime + 0.002);
    video.currentTime = nudgeTime;
    await waitForVideoFrameReady(video, 1500);

    // If still stalled, do a silent single-frame play/pause wake-up
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(video, 0, 0, width, height);
    check = inspectCanvasPixels(ctx, width, height);

    if (check.allTransparent || check.allBlack) {
      video.muted = true;
      await video.play().catch(() => {});
      await new Promise<void>((r) => setTimeout(r, 60));
      video.pause();
      await waitForVideoFrameReady(video, 1500);

      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(video, 0, 0, width, height);
      check = inspectCanvasPixels(ctx, width, height);

      if (!check.allTransparent && !check.allBlack) {
        return {
          dataUrl: canvas.toDataURL('image/png'),
          width,
          height,
          method: 'nudged-canvas2d',
          isSolidBlack: false,
          isFirefox,
        };
      }

      if (drawVideoViaWebGL(video, ctx, width, height)) {
        check = inspectCanvasPixels(ctx, width, height);
        if (!check.allTransparent && !check.allBlack) {
          return {
            dataUrl: canvas.toDataURL('image/png'),
            width,
            height,
            method: 'nudged-webgl',
            isSolidBlack: false,
            isFirefox,
          };
        }
      }
    } else {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'nudged-canvas2d',
        isSolidBlack: false,
        isFirefox,
      };
    }
  } finally {
    video.muted = prevMuted;
    if (Math.abs(video.currentTime - prevTime) > 0.01) {
      video.currentTime = prevTime;
    }
  }

  // Re-draw final canvas state cleanly
  if (check.allTransparent) {
    // Wait: if canvas is STILL 100% transparent (alpha = 0), Firefox's hardware decoder blocked readback completely
    throw new Error(
      isFirefox
        ? 'Firefox blocked reading pixels from the video decoder (empty/transparent buffer). Try disabling Hardware Acceleration in Firefox Settings or convert video to standard 8-bit H.264 MP4.'
        : 'Video frame buffer was empty during capture. Please wait a moment and try again.'
    );
  }

  // Otherwise it's opaque black (rgba(0,0,0,255)) — either a genuine black frame or Firefox GPU hardware readback returning black
  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl || dataUrl === 'data:,') {
    throw new Error('Canvas generated empty data URL. Video source may be restricted.');
  }

  return {
    dataUrl,
    width,
    height,
    method: 'canvas2d',
    isSolidBlack: check.allBlack,
    isFirefox,
  };
}
