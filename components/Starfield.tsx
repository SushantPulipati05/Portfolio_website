"use client";

import { useEffect, useRef } from "react";

// The night sky behind every page: the real sky above Pune.
// - About 3,200 real stars (brighter than magnitude 5.6) at their actual positions
//   and colours, plus a soft Milky Way, calculated for 18.52°N 73.86°E.
// - Scrolling moves time forward through the night (up to 8 hours over a page),
//   so the sky slowly turns as you read. During the day it starts at 21:00 tonight.
// - Stars twinkle, brighten near the mouse, and shooting stars still cross the sky.
// - The well-known constellations (Orion, the Big Dipper, Scorpius...) are drawn as
//   faint lines; bright named stars are labelled near the cursor.
// - A small clock in the corner shows the sky's time in Pune.
// Star data: /public/sky.json (d3-celestial data set, BSD licence).
// Light mode is dawn instead: a sunrise over Sahyadri-style hills near Pune. Scrolling
// moves the morning on (about 04:45 to 07:45): the sky brightens, the real stars of that
// hour fade out one by one, and the sun rises behind the ridges.
// With "reduced motion" on, it draws a still sky that only changes when you scroll.

type Star = [number, number, number, number, string?];
type SkyData = {
  stars: Star[];
  milkyway: [number, [number, number][]][];
  lines: Record<string, [number, number][][]>;
};

const LAT = (18.5204 * Math.PI) / 180;
const LON = 73.8567;
const D2R = Math.PI / 180;
const SIN_LAT = Math.sin(LAT);
const COS_LAT = Math.cos(LAT);
const NIGHT_HOURS = 8; // how much time one full page scroll covers
const IST_OFFSET_MIN = 330;

// Local sidereal time in degrees: which part of the sky is overhead at this moment.
function siderealDeg(date: Date) {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const gmst = 280.46061837 + 360.98564736629 * (jd - 2451545);
  return (((gmst + LON) % 360) + 360) % 360;
}

// B-V colour index to a soft star colour (blue-white to orange).
function starColour(bv: number) {
  if (bv < 0) return "190,205,255";
  if (bv < 0.4) return "220,228,255";
  if (bv < 0.8) return "255,246,230";
  if (bv < 1.2) return "255,222,180";
  return "255,196,150";
}

// Dawn sky colours (top, middle, bottom) at points through the scroll, from "last stars"
// to full morning. Kept light enough at the top for dark text to stay readable.
const DAWN: [number, number[][]][] = [
  [0, [[143, 159, 214], [183, 191, 228], [251, 230, 214]]],
  [0.4, [[185, 196, 230], [224, 212, 234], [248, 210, 191]]],
  [0.7, [[205, 213, 238], [240, 226, 230], [255, 220, 174]]],
  [1, [[219, 230, 246], [238, 238, 242], [243, 241, 236]]],
];
const DAWN_START_MIN = 4 * 60 + 45; // 04:45 IST
const DAWN_HOURS = 3;
const mixRgb = (a: number[], b: number[], k: number) => a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(",");

const toIst = (d: Date) => new Date(d.getTime() + (IST_OFFSET_MIN + d.getTimezoneOffset()) * 60000);

export default function Starfield() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clockRef = useRef<HTMLSpanElement>(null);
  const zoneRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const root = document.documentElement;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let W = 0;
    let H = 0;
    let dpr = 1;
    let scale = 1;
    let mx = -999;
    let my = -999;
    let frame = 0;
    let sky: SkyData | null = null;
    let colours: string[] = [];
    let phases: number[] = [];
    let night = root.getAttribute("data-theme") !== "light";
    let themeColour = "223,228,255";
    let lastClock = "";
    // Hill outlines for dawn mode (heights as a fraction of the screen), made on resize.
    let ridges: number[][] = [];
    // Star labels follow the mouse, so they only show on devices with one.
    const canHover = window.matchMedia("(hover: hover)").matches;
    const P = [0, 0, 0];

    // Milky Way is drawn on a small canvas and scaled up (which softens it), and only
    // redrawn when the sky has turned a little.
    const mw = document.createElement("canvas");
    let mwKey = "";

    type Shooter = { x: number; y: number; l: number; speed: number; max: number; slope: number; fade: number };
    let shooters: Shooter[] = [];
    let nextShoot = performance.now() + 1200;

    const readTheme = () => {
      night = root.getAttribute("data-theme") !== "light";
      themeColour = getComputedStyle(root).getPropertyValue("--star").trim() || themeColour;
      mwKey = "";
    };

    // Equatorial (RA/Dec, degrees) to screen. Stereographic projection centred on the
    // zenith: north up, east on the left, like looking straight up at the sky.
    const project = (ra: number, dec: number, lst: number) => {
      const ha = (lst - ra) * D2R;
      const d = dec * D2R;
      const alt = Math.asin(Math.sin(d) * SIN_LAT + Math.cos(d) * COS_LAT * Math.cos(ha));
      const az = Math.atan2(-Math.cos(d) * Math.sin(ha), Math.sin(d) * COS_LAT - Math.cos(d) * SIN_LAT * Math.cos(ha));
      const r = 2 * Math.tan((Math.PI / 2 - alt) / 2) * scale;
      P[0] = W / 2 - r * Math.sin(az);
      P[1] = H * 0.46 - r * Math.cos(az);
      P[2] = alt;
      return P;
    };

    // The sky's time: now (or 21:00 tonight during the day), plus however far you've scrolled.
    const scrollFrac = () => {
      const max = Math.max(1, root.scrollHeight - window.innerHeight);
      return Math.min(1, Math.max(0, window.scrollY / max));
    };
    const skyTime = () => {
      const now = new Date();
      const ist = toIst(now);
      const istMin = ist.getHours() * 60 + ist.getMinutes();
      if (!night) {
        // Dawn mode: this morning's (or tomorrow's, after 08:00) sunrise in Pune.
        let base = now.getTime() + (DAWN_START_MIN - istMin) * 60000;
        if (istMin > 8 * 60) base += 86400000;
        return new Date(base + scrollFrac() * DAWN_HOURS * 3600000);
      }
      let base = now.getTime();
      const h = ist.getHours();
      if (h >= 6 && h < 19) base += ((21 - h) * 60 - ist.getMinutes()) * 60000;
      return new Date(base + scrollFrac() * NIGHT_HOURS * 3600000);
    };

    // Three layers of hills, far to near, from a few overlapping waves (same shape every time).
    const makeRidges = () => {
      const layers = [
        { base: 0.11, amp: 0.035, waves: [[0.7, 1.3], [1.9, 0.4], [4.3, 2.2]] },
        { base: 0.075, amp: 0.028, waves: [[1.1, 2.9], [2.6, 0.9], [5.7, 1.7]] },
        { base: 0.045, amp: 0.02, waves: [[1.5, 0.2], [3.4, 2.5], [7.1, 1.1]] },
      ];
      ridges = layers.map(({ base, amp, waves }) => {
        const pts: number[] = [];
        for (let x = 0; x <= W + 24; x += 24) {
          const u = (x / Math.max(W, 1)) * Math.PI * 2;
          const n = waves.reduce((sum, [f, ph], i) => sum + Math.sin(u * f + ph) / (i + 1), 0);
          pts.push(base + amp * n * 0.6);
        }
        return pts;
      });
    };

    const drawDawn = (f: number) => {
      // Sky
      let i = 0;
      while (i < DAWN.length - 2 && f > DAWN[i + 1][0]) i++;
      const [f0, c0] = DAWN[i];
      const [f1, c1] = DAWN[i + 1];
      const k = Math.min(1, Math.max(0, (f - f0) / (f1 - f0)));
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, `rgb(${mixRgb(c0[0], c1[0], k)})`);
      g.addColorStop(0.5, `rgb(${mixRgb(c0[1], c1[1], k)})`);
      g.addColorStop(1, `rgb(${mixRgb(c0[2], c1[2], k)})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);

      // Sun: rises from below the hills on the right as you scroll.
      const sx = W * 0.8;
      const sy = H * (1.04 - Math.min(1, f * 1.25) * 0.42);
      const glowR = Math.max(W, H) * 0.5;
      const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, glowR);
      const warm = 0.35 + 0.55 * Math.min(1, f * 1.6);
      glow.addColorStop(0, `rgba(255,226,180,${warm})`);
      glow.addColorStop(0.3, `rgba(255,200,165,${warm * 0.45})`);
      glow.addColorStop(1, "rgba(255,200,165,0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);
      ctx.save();
      ctx.shadowColor = "rgba(255,220,170,0.9)";
      ctx.shadowBlur = 40;
      ctx.fillStyle = "#fff4de";
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(18, Math.min(W, H) * 0.03), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    const drawRidges = (f: number) => {
      // Far hills are hazier; everything gets lighter as the morning goes on.
      const colours = [
        `rgba(150,140,190,${0.32 - f * 0.12})`,
        `rgba(128,118,172,${0.4 - f * 0.12})`,
        `rgba(150,142,192,${0.85 - f * 0.25})`,
      ];
      ridges.forEach((pts, li) => {
        ctx.fillStyle = colours[li];
        ctx.beginPath();
        ctx.moveTo(0, H);
        pts.forEach((h, j) => ctx.lineTo(j * 24, H - h * H));
        ctx.lineTo(W, H);
        ctx.closePath();
        ctx.fill();
      });
    };

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      scale = Math.max(W, H) * 0.42;
      mwKey = "";
      makeRidges();
    };

    const drawMilkyWay = (lst: number) => {
      if (!sky || !night) return;
      const key = `${Math.round(lst * 4)}:${W}x${H}`;
      if (key !== mwKey) {
        mwKey = key;
        const s = 0.12;
        mw.width = Math.ceil(W * s);
        mw.height = Math.ceil(H * s);
        const m = mw.getContext("2d");
        if (!m) return;
        m.setTransform(s, 0, 0, s, 0, 0);
        m.clearRect(0, 0, W, H);
        for (const [level, ring] of sky.milkyway) {
          m.beginPath();
          let visible = 0;
          ring.forEach(([ra, dec], i) => {
            project(ra, dec, lst);
            if (P[2] > -0.9) visible++;
            if (i) m.lineTo(P[0], P[1]);
            else m.moveTo(P[0], P[1]);
          });
          if (visible < ring.length * 0.5) continue;
          m.fillStyle = `rgba(140,155,230,${level === 1 ? 0.028 : level === 2 ? 0.035 : 0.05})`;
          m.fill("evenodd");
        }
      }
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(mw, 0, 0, W, H);
    };

    const drawShooters = (t: number) => {
      const c = night ? "236,238,255" : themeColour;
      if (t > nextShoot && shooters.length < 3) {
        shooters.push({
          x: Math.random() * W * 0.8 + W * 0.25,
          y: Math.random() * H * 0.5,
          l: 0,
          speed: 9 + Math.random() * 10,
          max: 80 + Math.random() * 110,
          slope: 0.3 + Math.random() * 0.35,
          fade: W * (0.35 + Math.random() * 0.35),
        });
        nextShoot = t + 1500 + Math.random() * 2500;
      }
      for (const s of shooters) {
        s.l += s.speed;
        const len = Math.min(s.l, s.max);
        const hx = s.x - s.l;
        const hy = s.y + s.l * s.slope;
        const life = Math.max(0, 1 - s.l / s.fade);
        const g = ctx.createLinearGradient(hx, hy, hx + len, hy - len * s.slope);
        g.addColorStop(0, `rgba(${c},${life})`);
        g.addColorStop(1, `rgba(${c},0)`);
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(hx, hy);
        ctx.lineTo(hx + len, hy - len * s.slope);
        ctx.stroke();
        const head = ctx.createRadialGradient(hx, hy, 0, hx, hy, 6);
        head.addColorStop(0, `rgba(${c},${life})`);
        head.addColorStop(1, `rgba(${c},0)`);
        ctx.fillStyle = head;
        ctx.beginPath();
        ctx.arc(hx, hy, 6, 0, Math.PI * 2);
        ctx.fill();
      }
      shooters = shooters.filter((s) => s.l < s.fade);
    };

    const draw = (t: number) => {
      ctx.clearRect(0, 0, W, H);
      const date = skyTime();
      const lst = siderealDeg(date);
      const f = scrollFrac();
      // In dawn mode the stars fade out over the first half of the scroll.
      const starFade = night ? 1 : Math.max(0, 1 - f * 1.9);
      if (!night) drawDawn(f);

      if (sky) {
        drawMilkyWay(lst);

        // Constellation lines (famous ones only), drawn faintly in one pass.
        ctx.strokeStyle = `rgba(${night ? "170,182,255" : "255,255,255"},${night ? 0.13 : 0.3 * starFade})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        for (const k in sky.lines) {
          for (const seg of sky.lines[k]) {
            let px = 0;
            let py = 0;
            let pAlt = -1;
            for (let i = 0; i < seg.length; i++) {
              project(seg[i][0], seg[i][1], lst);
              if (i && P[2] > 0 && pAlt > 0) {
                ctx.moveTo(px, py);
                ctx.lineTo(P[0], P[1]);
              }
              px = P[0];
              py = P[1];
              pAlt = P[2];
            }
          }
        }
        ctx.stroke();

        const labels: [string, number, number][] = [];
        const stars = sky.stars;
        for (let i = 0; i < stars.length; i++) {
          const [ra, dec, mag, , name] = stars[i];
          project(ra, dec, lst);
          if (P[2] < 0 || P[0] < -10 || P[0] > W + 10 || P[1] < -10 || P[1] > H + 10) continue;
          const x = P[0];
          const y = P[1];
          const nearHorizon = Math.min(1, P[2] / 0.35);
          const r = Math.max(0.45, 2.6 - mag * 0.42);
          const twinkle = reduceMotion ? 1 : 0.75 + 0.25 * Math.sin(t / 900 + phases[i]);
          const dist = Math.hypot(x - mx, y - my);
          const near = dist < 140 ? 1 - dist / 140 : 0;
          const a = Math.min(1, (1.15 - mag * 0.15) * twinkle * (0.35 + 0.65 * nearHorizon) + near * 0.5);
          if (!night && starFade <= 0) continue;
          const c = night ? colours[i] : "255,255,255";
          if (!night) {
            // Dawn: white stars with a soft blue halo so they show on a pale sky.
            const da = a * starFade * (1 - y / (H * 1.1));
            if (da <= 0.02) continue;
            if (mag < 2.5) {
              const g = ctx.createRadialGradient(x, y, 0, x, y, r * 5);
              g.addColorStop(0, `rgba(150,165,230,${da * 0.5})`);
              g.addColorStop(1, "rgba(150,165,230,0)");
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.arc(x, y, r * 5, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.fillStyle = `rgba(255,255,255,${Math.min(1, da * 1.2)})`;
            ctx.beginPath();
            ctx.arc(x, y, r + near * 0.6, 0, Math.PI * 2);
            ctx.fill();
            if (name && canHover && dist < 160 && da > 0.15) labels.push([name, x, y]);
            continue;
          }
          if (mag < 1.6) {
            const g = ctx.createRadialGradient(x, y, 0, x, y, r * 6);
            g.addColorStop(0, `rgba(${c},${a * 0.35})`);
            g.addColorStop(1, `rgba(${c},0)`);
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(x, y, r * 6, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.fillStyle = `rgba(${c},${a})`;
          ctx.beginPath();
          ctx.arc(x, y, r + near * 0.6, 0, Math.PI * 2);
          ctx.fill();
          if (name && canHover && dist < 160) labels.push([name, x, y]);
        }

        // Names of bright stars near the cursor.
        if (labels.length) {
          ctx.font = '10px "JetBrains Mono", monospace';
          ctx.fillStyle = night ? "rgba(236,235,230,.75)" : "rgba(42,37,64,.75)";
          for (const [n, x, y] of labels) ctx.fillText(n, x + 8, y - 6);
        }
      }

      if (!night) drawRidges(f);
      else if (!reduceMotion) drawShooters(t);

      // Clock: only touch the DOM when the minute changes.
      const ist = toIst(date);
      const label = `${String(ist.getHours()).padStart(2, "0")}:${String(ist.getMinutes()).padStart(2, "0")}`;
      // Say what the time is: the real time ("now"), tonight's sky ("tonight"), or the dawn scene ("sunrise").
      const nowIst = toIst(new Date()).getHours();
      const isRealNight = nowIst >= 19 || nowIst < 6;
      const tag = !night ? "sunrise" : isRealNight && f < 0.02 ? "now" : "tonight";
      const key = `${label}|${tag}`;
      if (key !== lastClock && clockRef.current) {
        lastClock = key;
        clockRef.current.textContent = label;
        if (zoneRef.current) zoneRef.current.textContent = `IST · ${tag}`;
      }

      if (!reduceMotion) frame = requestAnimationFrame(draw);
    };

    const onMove = (e: PointerEvent) => {
      mx = e.clientX;
      my = e.clientY;
    };
    const onLeave = () => {
      mx = -999;
      my = -999;
    };
    const onScroll = () => {
      if (reduceMotion) draw(0);
    };
    const onResize = () => {
      resize();
      if (reduceMotion) draw(0);
    };

    readTheme();
    resize();
    const themeWatcher = new MutationObserver(() => {
      readTheme();
      if (reduceMotion) draw(0);
    });
    themeWatcher.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("pointerleave", onLeave);

    // Load the star catalogue after the page is up, so it never slows the first paint.
    const controller = new AbortController();
    fetch("/sky.json", { signal: controller.signal })
      .then((r) => r.json())
      .then((data: SkyData) => {
        sky = data;
        colours = data.stars.map((s) => starColour(s[3]));
        phases = data.stars.map(() => Math.random() * Math.PI * 2);
        mwKey = "";
        if (reduceMotion) draw(0);
      })
      .catch(() => {});

    frame = requestAnimationFrame(draw);

    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
      themeWatcher.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return (
    <>
      <canvas ref={canvasRef} className="starfield" aria-hidden="true" />
      <div className="sky-clock" aria-hidden="true">
        <div className="sky-caption">the sky I&apos;m under right now</div>
        <div className="sky-row">
          <span ref={clockRef} className="sky-time" />
          <span ref={zoneRef} className="sky-zone">IST</span>
        </div>
        <div className="sky-coords">18.52°N 73.86°E</div>
      </div>
    </>
  );
}
