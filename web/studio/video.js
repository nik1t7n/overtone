// Silky, audio-reactive Harmonic Orb MP4 video renderer (pure ES module + WebCodecs hardware H.264).
// Extracts real 3-band musical envelopes (bass / mid / high) from an AudioBuffer, smooths them with liquid-glass
// attack/release inertia so motion is never sharp or twitchy, renders 30fps frames on canvas, and encodes an
// Annex-B H.264 bitstream via VideoEncoder so the server muxes it with AAC audio in ~0.1s (-c:v copy).

export const VIDEO_RATIOS = {
  "16:9": { width: 1280, height: 720, label: "16:9", hint: "Landscape · X & YouTube" },
  "1:1":  { width: 720,  height: 720, label: "1:1",  hint: "Square · Feed & Cover" },
  "9:16": { width: 720,  height: 1280, label: "9:16", hint: "Vertical · Reels & Shorts" },
};

// Extract smooth 3-band musical envelopes (bass, mid, high) at `fps` directly from a rendered AudioBuffer.
export function extractAudioEnvelopes(buffer, fps = 30) {
  const sr = buffer.sampleRate || 48000;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const totalSamples = buffer.length;
  const totalFrames = Math.max(1, Math.ceil((totalSamples / sr) * fps));
  const step = totalSamples / totalFrames;

  const rawB = new Float32Array(totalFrames);
  const rawM = new Float32Array(totalFrames);
  const rawH = new Float32Array(totalFrames);

  // Single-pole IIR crossover (lp1 ~ 170 Hz for bass, lp2 ~ 2400 Hz for mid/high split).
  const aLow = 1 - Math.exp((-2 * Math.PI * 170) / sr);
  const aHigh = 1 - Math.exp((-2 * Math.PI * 2400) / sr);
  let lp1 = 0, lp2 = 0;

  for (let f = 0; f < totalFrames; f++) {
    const s0 = Math.floor(f * step);
    const s1 = Math.min(totalSamples, Math.floor((f + 1) * step));
    let eb = 0, em = 0, eh = 0, n = 0;
    // Stride by 2 samples (~24 kHz effective) for ~2x faster analysis with identical envelope quality.
    for (let i = s0; i < s1; i += 2) {
      const x = (ch0[i] + ch1[i]) * 0.5;
      lp1 += aLow * (x - lp1);
      lp2 += aHigh * (x - lp2);
      const b = lp1;
      const m = lp2 - lp1;
      const h = x - lp2;
      eb += b * b; em += m * m; eh += h * h;
      n++;
    }
    if (n > 0) {
      rawB[f] = Math.sqrt(eb / n);
      rawM[f] = Math.sqrt(em / n);
      rawH[f] = Math.sqrt(eh / n);
    }
  }

  // Normalize each band by its 95th percentile so quiet lo-fi and loud rock both breathe gracefully in 0..1.
  const norm = (arr) => {
    const sorted = Float32Array.from(arr).sort();
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 1e-4;
    const scale = 1 / Math.max(1e-4, p95);
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = Math.tanh(arr[i] * scale * 0.95);
    return out;
  };

  // Double-smoothed attack/release spring inertia so motion is liquid and calm (zero sharp spikes).
  const smoothBand = (arr, attack, release) => {
    const s1 = new Float32Array(arr.length);
    let v = arr[0] || 0;
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i] > v ? attack : release;
      v += (arr[i] - v) * c;
      s1[i] = v;
    }
    // Second gentle moving-average pass removes any residual frame-to-frame micro-jitter.
    const s2 = new Float32Array(arr.length);
    let v2 = s1[0] || 0;
    for (let i = 0; i < arr.length; i++) {
      v2 += (s1[i] - v2) * 0.24;
      s2[i] = v2;
    }
    return s2;
  };

  return {
    frames: totalFrames,
    fps,
    bass: smoothBand(norm(rawB), 0.16, 0.055),
    mid: smoothBand(norm(rawM), 0.11, 0.045),
    high: smoothBand(norm(rawH), 0.10, 0.045),
  };
}

let cachedGrain = null;
function makeGrainCanvas() {
  if (cachedGrain) return cachedGrain;
  const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(160, 160) : document.createElement("canvas");
  c.width = 160; c.height = 160;
  const x = c.getContext("2d");
  const img = x.createImageData(160, 160);
  let s = 1337;
  for (let i = 0; i < img.data.length; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const v = s >>> 24;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 9;
  }
  x.putImageData(img, 0, 0);
  cachedGrain = c;
  return c;
}

// Gentle, low-order organic harmonic contour (only 2- and 3-lobe slow waves for silky liquid motion).
function smoothOrbPath(ctx, cx, cy, baseR, t, bass, mid, high, phase = 0, amp = 1) {
  const N = 120;
  ctx.beginPath();
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * Math.PI * 2;
    const w1 = Math.sin(a * 2 + t * 0.65 + phase) * (0.022 + mid * 0.032) * amp;
    const w2 = Math.cos(a * 3 - t * 0.92 + phase * 1.3) * (0.015 + high * 0.024) * amp;
    const w3 = Math.sin(a * 4 + t * 0.48 - phase * 0.7) * (0.008 + bass * 0.014) * amp;
    const r = baseR * (1 + w1 + w2 + w3);
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawMiniLogo(ctx, x, y, size, dark) {
  ctx.save();
  ctx.translate(x, y);
  const s = size / 120;
  ctx.scale(s, s);
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(4, 4, 112, 112, 26); else ctx.rect(4, 4, 112, 112);
  ctx.save();
  ctx.clip();
  const bg = ctx.createLinearGradient(0, 4, 0, 116);
  bg.addColorStop(0, "#ffffff"); bg.addColorStop(1, "#f7f4ee");
  ctx.fillStyle = bg; ctx.fillRect(4, 4, 112, 112);
  ctx.beginPath();
  ctx.moveTo(-6, 52); ctx.bezierCurveTo(18, 28, 36, 74, 60, 48); ctx.bezierCurveTo(84, 22, 102, 68, 126, 44);
  ctx.lineTo(126, 122); ctx.lineTo(-6, 122); ctx.closePath();
  ctx.fillStyle = "rgba(245, 165, 36, 0.42)"; ctx.fill();
  ctx.beginPath();
  ctx.moveTo(-6, 66); ctx.bezierCurveTo(24, 40, 50, 86, 82, 58); ctx.bezierCurveTo(100, 42, 112, 50, 126, 58);
  ctx.lineTo(126, 122); ctx.lineTo(-6, 122); ctx.closePath();
  ctx.fillStyle = "rgba(30, 117, 94, 0.86)"; ctx.fill();
  ctx.beginPath();
  ctx.moveTo(-6, 82); ctx.bezierCurveTo(28, 60, 58, 98, 90, 74); ctx.bezierCurveTo(106, 62, 115, 68, 126, 76);
  ctx.lineTo(126, 122); ctx.lineTo(-6, 122); ctx.closePath();
  ctx.fillStyle = "#121a23"; ctx.fill();
  ctx.restore();
  ctx.strokeStyle = dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,32,0.12)";
  ctx.lineWidth = 2.2;
  ctx.stroke();
  ctx.restore();
}

export function drawHarmonicOrbFrame(ctx, w, h, { t, progress, bass, mid, high, title, subtitle, dark, grainPattern }) {
  const energy = Math.min(1, bass * 0.5 + mid * 0.35 + high * 0.15);

  // 1. Matte studio background
  const bg = ctx.createRadialGradient(w * 0.5, h * 0.44, 0, w * 0.5, h * 0.48, Math.max(w, h) * 0.78);
  if (dark) {
    bg.addColorStop(0, "#121820");
    bg.addColorStop(0.55, "#0b0f14");
    bg.addColorStop(1, "#06080b");
  } else {
    bg.addColorStop(0, "#ffffff");
    bg.addColorStop(0.62, "#f6f4ef");
    bg.addColorStop(1, "#ece8df");
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const portrait = h > w;
  const cx = w * 0.5;
  const cy = h * (portrait ? 0.43 : 0.44);
  const baseR = Math.min(w, h) * (portrait ? 0.245 : 0.22);
  const pulseR = baseR * (0.91 + energy * 0.08 + bass * 0.075);

  // 2. Soft breathing atmospheric aura
  const aura = ctx.createRadialGradient(cx, cy, pulseR * 0.12, cx, cy, pulseR * 2.45);
  aura.addColorStop(0, dark ? `rgba(63, 174, 140, ${0.18 + energy * 0.14})` : `rgba(30, 117, 94, ${0.12 + energy * 0.09})`);
  aura.addColorStop(0.48, dark ? `rgba(245, 165, 36, ${0.06 + bass * 0.06})` : `rgba(245, 165, 36, ${0.05 + bass * 0.05})`);
  aura.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, w, h);

  // 3. Delicate outer harmonic echo ring
  ctx.save();
  smoothOrbPath(ctx, cx, cy, pulseR * (1.20 + mid * 0.05), t * 0.85, bass, mid, high, 2.1, 1.05);
  ctx.strokeStyle = dark ? `rgba(63, 174, 140, ${0.14 + bass * 0.16})` : `rgba(30, 117, 94, ${0.14 + bass * 0.14})`;
  ctx.lineWidth = Math.max(1.2, Math.min(w, h) * 0.002);
  ctx.stroke();
  ctx.restore();

  // 4. Liquid glass Harmonic Orb body (3 slow-orbiting Overtone harmonic lobes clipped inside)
  ctx.save();
  smoothOrbPath(ctx, cx, cy, pulseR, t, bass, mid, high, 0, 0.85);
  ctx.save();
  ctx.clip();

  const core = ctx.createRadialGradient(cx - pulseR * 0.28, cy - pulseR * 0.30, pulseR * 0.05, cx, cy, pulseR * 1.15);
  if (dark) {
    core.addColorStop(0, "#1d3834");
    core.addColorStop(0.55, "#112028");
    core.addColorStop(1, "#090e14");
  } else {
    core.addColorStop(0, "#ffffff");
    core.addColorStop(0.55, "#e7f2ed");
    core.addColorStop(1, "#cadcd6");
  }
  ctx.fillStyle = core;
  ctx.fillRect(cx - pulseR * 1.4, cy - pulseR * 1.4, pulseR * 2.8, pulseR * 2.8);

  ctx.globalCompositeOperation = dark ? "screen" : "multiply";
  const lobes = [
    { ang: t * 0.42,       dist: pulseR * 0.30, r: pulseR * 0.90, col: dark ? "rgba(52, 211, 153, 0.70)" : "rgba(30, 117, 94, 0.40)" },
    { ang: -t * 0.34 + 2.1, dist: pulseR * 0.34, r: pulseR * 0.80, col: dark ? "rgba(245, 165, 36, 0.62)" : "rgba(217, 119, 6, 0.32)" },
    { ang: t * 0.28 + 4.3, dist: pulseR * 0.28, r: pulseR * 0.84, col: dark ? "rgba(91, 146, 219, 0.58)" : "rgba(37, 99, 168, 0.28)" },
  ];
  for (const lb of lobes) {
    const lx = cx + Math.cos(lb.ang) * lb.dist;
    const ly = cy + Math.sin(lb.ang) * lb.dist;
    const g = ctx.createRadialGradient(lx, ly, 0, lx, ly, lb.r * (0.92 + bass * 0.12));
    g.addColorStop(0, lb.col);
    g.addColorStop(1, dark ? "rgba(0,0,0,0)" : "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(lx, ly, lb.r * 1.2, 0, Math.PI * 2);
    ctx.fill();
  }

  // Soft specular glass sheen
  ctx.globalCompositeOperation = "source-over";
  const spec = ctx.createRadialGradient(cx - pulseR * 0.34, cy - pulseR * 0.36, 0, cx - pulseR * 0.24, cy - pulseR * 0.26, pulseR * 0.68);
  spec.addColorStop(0, dark ? "rgba(255, 255, 255, 0.34)" : "rgba(255, 255, 255, 0.86)");
  spec.addColorStop(0.5, dark ? "rgba(255, 255, 255, 0.05)" : "rgba(255, 255, 255, 0.16)");
  spec.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = spec;
  ctx.fillRect(cx - pulseR * 1.2, cy - pulseR * 1.2, pulseR * 2.4, pulseR * 2.4);
  ctx.restore();

  ctx.strokeStyle = dark ? `rgba(255, 255, 255, ${0.16 + bass * 0.14})` : "rgba(255, 255, 255, 0.85)";
  ctx.lineWidth = Math.max(1.4, Math.min(w, h) * 0.0022);
  ctx.stroke();
  ctx.restore();

  // 5. Whisper-quiet editorial typography + hairline progress bar
  const padX = Math.round(w * (portrait ? 0.08 : 0.055));
  const padY = Math.round(h * (portrait ? 0.065 : 0.075));
  const titleSize = Math.round(portrait ? 34 : Math.max(24, Math.min(34, w * 0.027)));
  const metaSize = Math.round(portrait ? 18 : Math.max(15, Math.min(18, w * 0.014)));
  const cleanTitle = String(title || "Untitled Vibe").slice(0, 38);

  if (portrait) {
    ctx.textAlign = "center";
    ctx.fillStyle = dark ? "#f3f6f8" : "#151b22";
    ctx.font = `600 ${titleSize}px 'Plus Jakarta Sans', Onest, -apple-system, system-ui, sans-serif`;
    ctx.fillText(cleanTitle, cx, h - padY - 92);
    ctx.fillStyle = dark ? "rgba(255,255,255,0.44)" : "rgba(15,23,32,0.46)";
    ctx.font = `500 ${metaSize}px Onest, -apple-system, system-ui, sans-serif`;
    ctx.fillText(subtitle, cx, h - padY - 58);

    // Hairline progress bar
    const bw = w - padX * 2;
    ctx.fillStyle = dark ? "rgba(255,255,255,0.09)" : "rgba(15,23,32,0.09)";
    ctx.fillRect(padX, h - padY - 34, bw, 3);
    ctx.fillStyle = dark ? "#3fae8c" : "#1e755e";
    ctx.fillRect(padX, h - padY - 34, bw * progress, 3);

    const mark = 24;
    ctx.font = `600 18px Onest, -apple-system, system-ui, sans-serif`;
    const bwTxt = ctx.measureText("Overtone").width;
    const totalW = mark + 9 + bwTxt;
    drawMiniLogo(ctx, cx - totalW / 2, h - padY - 12, mark, dark);
    ctx.textAlign = "left";
    ctx.fillStyle = dark ? "rgba(255,255,255,0.56)" : "rgba(15,23,32,0.56)";
    ctx.fillText("Overtone", cx - totalW / 2 + mark + 9, h - padY + 6);
  } else {
    ctx.textAlign = "left";
    ctx.fillStyle = dark ? "#f3f6f8" : "#151b22";
    ctx.font = `600 ${titleSize}px 'Plus Jakarta Sans', Onest, -apple-system, system-ui, sans-serif`;
    ctx.fillText(cleanTitle, padX, h - padY - 32);

    ctx.fillStyle = dark ? "rgba(255,255,255,0.44)" : "rgba(15,23,32,0.46)";
    ctx.font = `500 ${metaSize}px Onest, -apple-system, system-ui, sans-serif`;
    ctx.fillText(subtitle, padX, h - padY - 6);

    const mark = 26;
    ctx.textAlign = "right";
    ctx.fillStyle = dark ? "rgba(255,255,255,0.56)" : "rgba(15,23,32,0.56)";
    ctx.font = `600 19px Onest, -apple-system, system-ui, sans-serif`;
    const brandW = ctx.measureText("Overtone").width;
    ctx.fillText("Overtone", w - padX, h - padY - 12);
    drawMiniLogo(ctx, w - padX - brandW - mark - 10, h - padY - 31, mark, dark);

    // Hairline progress bar
    const by = h - padY + 14;
    const bw = w - padX * 2;
    ctx.fillStyle = dark ? "rgba(255,255,255,0.09)" : "rgba(15,23,32,0.09)";
    ctx.fillRect(padX, by, bw, 2.5);
    ctx.fillStyle = dark ? "#3fae8c" : "#1e755e";
    ctx.fillRect(padX, by, bw * progress, 2.5);
  }

  // 6. Subtle film grain so H.264 dark gradients stay velvety smooth without banding
  if (grainPattern) {
    ctx.save();
    ctx.globalAlpha = dark ? 0.55 : 0.22;
    ctx.fillStyle = grainPattern;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }
}

// Encode the full animated Harmonic Orb video as an Annex-B H.264 bitstream via hardware WebCodecs,
// falling back cleanly to a single high-res Harmonic Orb PNG frame if WebCodecs is unavailable.
export async function encodeHarmonicOrbVideo(audioBuffer, { title = "Untitled Vibe", subtitle = "", ratio = "16:9", dark = true, fps = 30, onProgress = null } = {}) {
  const spec = VIDEO_RATIOS[ratio] || VIDEO_RATIOS["16:9"];
  const { width: W, height: H } = spec;
  const env = extractAudioEnvelopes(audioBuffer, fps);

  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(W, H) : Object.assign(document.createElement("canvas"), { width: W, height: H });
  const ctx = canvas.getContext("2d", { alpha: false });
  const grainPattern = ctx.createPattern(makeGrainCanvas(), "repeat");

  // Try hardware WebCodecs VideoEncoder (Annex-B H.264) for real silky 30fps video!
  let useWebCodecs = typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
  const cfg = {
    codec: "avc1.420028",
    width: W,
    height: H,
    bitrate: W * H > 800000 ? 3_400_000 : 2_600_000,
    framerate: fps,
    hardwareAcceleration: "prefer-hardware",
    avc: { format: "annexb" },
  };
  if (useWebCodecs) {
    try {
      const sup = await VideoEncoder.isConfigSupported(cfg);
      if (!sup?.supported) useWebCodecs = false;
    } catch { useWebCodecs = false; }
  }

  if (useWebCodecs) {
    const chunks = [];
    let totalBytes = 0;
    let encError = null;
    const enc = new VideoEncoder({
      output: (chunk) => {
        const arr = new Uint8Array(chunk.byteLength);
        chunk.copyTo(arr);
        chunks.push(arr);
        totalBytes += arr.byteLength;
      },
      error: (e) => { encError = e; },
    });
    enc.configure(cfg);
    const frameDurUs = Math.round(1_000_000 / fps);
    const total = env.frames;
    for (let i = 0; i < total; i++) {
      if (encError) throw encError;
      drawHarmonicOrbFrame(ctx, W, H, {
        t: i / fps,
        progress: total > 1 ? i / (total - 1) : 0,
        bass: env.bass[i],
        mid: env.mid[i],
        high: env.high[i],
        title,
        subtitle,
        dark,
        grainPattern,
      });
      const vf = new VideoFrame(canvas, { timestamp: Math.round((i * 1_000_000) / fps), duration: frameDurUs });
      enc.encode(vf, { keyFrame: i % (fps * 2) === 0 });
      vf.close();
      if (enc.encodeQueueSize > 10 || i % 16 === 15) {
        onProgress?.(i / total);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    await enc.flush();
    enc.close();
    if (encError) throw encError;
    const out = new Uint8Array(totalBytes);
    let offset = 0;
    for (const ch of chunks) { out.set(ch, offset); offset += ch.byteLength; }
    onProgress?.(1);
    return { kind: "h264", fps, bytes: out };
  }

  // Fallback for browsers without WebCodecs: render a single silky Harmonic Orb hero PNG frame.
  const midIdx = Math.floor(env.frames * 0.5);
  drawHarmonicOrbFrame(ctx, W, H, {
    t: midIdx / fps,
    progress: 0.5,
    bass: Math.max(0.45, env.bass[midIdx] || 0.5),
    mid: Math.max(0.4, env.mid[midIdx] || 0.45),
    high: Math.max(0.35, env.high[midIdx] || 0.4),
    title,
    subtitle,
    dark,
    grainPattern,
  });
  let blob;
  if (typeof canvas.convertToBlob === "function") blob = await canvas.convertToBlob({ type: "image/png" });
  else blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
  onProgress?.(1);
  return { kind: "png", fps, bytes: blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0) };
}
