function autoFit(el, target, base) {
  const current = el.style.fontSize;
  if (el.dataset.autoSize && current !== el.dataset.autoSize) return;
  el.style.fontSize = base + 'px';
  const size = Math.max(60, Math.min(210, base * target / el.offsetWidth));
  el.style.fontSize = size + 'px';
  el.dataset.autoSize = el.style.fontSize;
}

function fitHeadings() {
  const first = document.querySelector('[data-template-id="hero-title"]');
  const second = document.querySelector('[data-template-id="hero-title-two"]');
  const secondWasEdited = second.dataset.autoSize && second.style.fontSize !== second.dataset.autoSize;
  autoFit(second, 1142, 152);
  if (!secondWasEdited && (!first.dataset.autoSize || first.style.fontSize === first.dataset.autoSize)) {
    first.style.fontSize = second.style.fontSize;
    first.dataset.autoSize = first.style.fontSize;
  }
  const postcardsTitle = document.querySelector('[data-template-id="postcards-title"]');
  const postcardsTextWidth = () => {
    const range = document.createRange();
    range.selectNodeContents(postcardsTitle);
    return range.getBoundingClientRect().width;
  };
  const fitPostcards = (target) => {
    const current = postcardsTitle.style.fontSize;
    if (postcardsTitle.dataset.autoSize && current !== postcardsTitle.dataset.autoSize) return;
    postcardsTitle.style.fontSize = '100px';
    postcardsTitle.style.fontSize = Math.max(60, Math.min(210, 100 * target / postcardsTextWidth())) + 'px';
    postcardsTitle.dataset.autoSize = postcardsTitle.style.fontSize;
  };
  fitPostcards(1004);
  if (postcardsTitle.style.fontSize === postcardsTitle.dataset.autoSize && parseFloat(postcardsTitle.style.fontSize) > 130) {
    postcardsTitle.dataset.autoSize = '';
    fitPostcards(900);
  }
  autoFit(document.querySelector('[data-template-id="outro-title"]'), 764, 100);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', fitHeadings, { once: true });
} else {
  fitHeadings();
}
document.fonts.ready.then(fitHeadings);

function initHeroFog(heroElement, overrides = {}) {
  if (heroElement._fogCleanup) heroElement._fogCleanup();
  const canvas = heroElement.querySelector('.hero-fog');
  if (!canvas) return;
  const settings = {
    scale: 1, speed: .6, cover: .1, density: 2.5, shading: .1, opacity: .64,
    shadow: .06, shadowOffsetX: 200, shadowOffsetY: -10, shadowSoftness: 1,
    wind: .6, windRadius: 350, quality: 1, color: [.96, .94, 1],
    ...overrides
  };
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let gl, observer, resizeObserver, raf = 0, visible = false, lastTime = 0, previous = null, disposed = false;
  let fieldTarget = null, windTargets = [], windIndex = 0, programs = [], resources = [];
  const strokes = [];

  function fallback() {
    canvas.classList.add('fog-fallback');
    canvas.style.opacity = '1';
  }

  const vertex = `#version 300 es
  precision highp float;out vec2 v_uv;
  void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);v_uv=p;gl_Position=vec4(p*2.-1.,0.,1.);}`;
  const fieldShader = `#version 300 es
  precision highp float;in vec2 v_uv;out vec4 outColor;
  uniform vec2 u_resolution,u_offset;uniform float u_time,u_scale,u_density,u_cover,u_softness;
  float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
  float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
  float fbm(vec2 p){return .48*noise(p)+.27*noise(p*2.03)+.15*noise(p*4.07)+.10*noise(p*8.11);}
  void main(){vec2 p=v_uv*vec2(u_resolution.x/u_resolution.y,1.)*u_density/u_scale;
    float n=fbm(p+vec2(u_time*.065,-u_time*.022));
    n+=.12*(fbm(p*1.7-vec2(u_time*.041,u_time*.017))-.5);
    float shade=fbm(p+u_offset/u_resolution*u_density*u_softness+vec2(u_time*.065,-u_time*.022));
    float coverage=smoothstep(u_cover+.20,u_cover+.70,n);
    outColor=vec4(coverage,shade,n,1.);}`;
  const windShader = `#version 300 es
  precision highp float;in vec2 v_uv;out vec4 outColor;
  uniform sampler2D u_previous;uniform vec2 u_resolution;uniform float u_decay,u_radius;
  uniform int u_count;uniform vec4 u_strokes[16];
  void main(){float w=texture(u_previous,v_uv).r*u_decay;
    for(int i=0;i<16;i++){if(i>=u_count)break;vec2 a=u_strokes[i].xy,b=u_strokes[i].zw;
      vec2 p=v_uv*u_resolution,aa=a*u_resolution,bb=b*u_resolution,d=bb-aa;
      float t=clamp(dot(p-aa,d)/max(dot(d,d),.001),0.,1.);
      float distanceToTrail=length(p-aa-t*d);
      w=max(w,exp(-pow(distanceToTrail/max(u_radius,1.),2.)*2.5));}
    outColor=vec4(w,0.,0.,1.);}`;
  const compositeShader = `#version 300 es
  precision highp float;in vec2 v_uv;out vec4 outColor;
  uniform sampler2D u_field,u_windMap;uniform vec3 u_color;
  uniform float u_opacity,u_shading,u_shadow,u_wind;
  void main(){vec3 f=texture(u_field,v_uv).rgb;
    float cleared=texture(u_windMap,v_uv).r;
    float depth=clamp(.70+u_shading*(f.b-.5)*2.-u_shadow*f.g,0.,1.);
    float alpha=clamp(f.r*depth*u_opacity*(1.-cleared*u_wind),0.,1.);
    vec3 lit=u_color*(.85+.15*f.b);
    outColor=vec4(lit,alpha);}`;

  function makeProgram(fragment) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Fog shader unavailable');
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Fog program unavailable');
    programs.push(program);
    return program;
  }

  function target(w, h) {
    const texture = gl.createTexture(), framebuffer = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Fog framebuffer unavailable');
    const item = { texture, framebuffer };
    resources.push(item);
    return item;
  }

  function uniform(program, name) { return gl.getUniformLocation(program, name); }
  function tex(unit, texture) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture); }
  function clearTargets() {
    for (const item of resources) { gl.deleteTexture(item.texture); gl.deleteFramebuffer(item.framebuffer); }
    resources = []; fieldTarget = null; windTargets = []; windIndex = 0;
  }

  let fieldProgram, windProgram, compositeProgram;
  try {
    gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false });
    if (!gl) throw new Error('WebGL2 unavailable');
    fieldProgram = makeProgram(fieldShader);
    windProgram = makeProgram(windShader);
    compositeProgram = makeProgram(compositeShader);
  } catch (error) {
    fallback();
    return { setOptions(options) { Object.assign(settings, options); }, resize() {}, destroy() {} };
  }

  function resize() {
    if (disposed) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * settings.quality;
    const w = Math.min(2048, Math.max(1, Math.round(rect.width * dpr)));
    const h = Math.min(2048, Math.max(1, Math.round(rect.height * dpr)));
    if (canvas.width !== w || canvas.height !== h || !fieldTarget) {
      canvas.width = w; canvas.height = h;
      clearTargets();
      fieldTarget = target(w, h);
      windTargets = [target(w, h), target(w, h)];
      for (const item of windTargets) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, item.framebuffer);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
    if (visible) render(performance.now(), true);
  }

  function render(now, once = false) {
    raf = 0;
    if (!visible || disposed || !fieldTarget) return;
    const delta = lastTime ? Math.min(100, now - lastTime) : 16;
    lastTime = now;
    const w = canvas.width, h = canvas.height;
    gl.disable(gl.BLEND); gl.viewport(0, 0, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fieldTarget.framebuffer); gl.useProgram(fieldProgram);
    gl.uniform2f(uniform(fieldProgram, 'u_resolution'), w, h);
    gl.uniform2f(uniform(fieldProgram, 'u_offset'), settings.shadowOffsetX, settings.shadowOffsetY);
    gl.uniform1f(uniform(fieldProgram, 'u_time'), reduced.matches ? 0 : now * .001 * settings.speed);
    for (const key of ['scale', 'density', 'cover']) gl.uniform1f(uniform(fieldProgram, 'u_' + key), settings[key]);
    gl.uniform1f(uniform(fieldProgram, 'u_softness'), settings.shadowSoftness);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const next = 1 - windIndex;
    gl.bindFramebuffer(gl.FRAMEBUFFER, windTargets[next].framebuffer); gl.useProgram(windProgram);
    tex(0, windTargets[windIndex].texture);
    gl.uniform1i(uniform(windProgram, 'u_previous'), 0);
    gl.uniform2f(uniform(windProgram, 'u_resolution'), w, h);
    gl.uniform1f(uniform(windProgram, 'u_decay'), reduced.matches ? 1 : Math.exp(-delta / 350));
    gl.uniform1f(uniform(windProgram, 'u_radius'), settings.windRadius * Math.min(window.devicePixelRatio || 1, 2) * settings.quality * .4);
    gl.uniform1i(uniform(windProgram, 'u_count'), reduced.matches ? 0 : strokes.length);
    if (strokes.length) gl.uniform4fv(uniform(windProgram, 'u_strokes[0]'), new Float32Array(strokes.flat()));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    strokes.length = 0; windIndex = next;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.useProgram(compositeProgram);
    tex(0, fieldTarget.texture); tex(1, windTargets[windIndex].texture);
    gl.uniform1i(uniform(compositeProgram, 'u_field'), 0);
    gl.uniform1i(uniform(compositeProgram, 'u_windMap'), 1);
    gl.uniform3fv(uniform(compositeProgram, 'u_color'), settings.color);
    for (const key of ['opacity', 'shading', 'shadow', 'wind']) gl.uniform1f(uniform(compositeProgram, 'u_' + key), settings[key]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!reduced.matches && !once) raf = requestAnimationFrame(render);
  }

  function start() { if (raf) cancelAnimationFrame(raf); raf = 0; lastTime = 0; resize(); if (!reduced.matches) raf = requestAnimationFrame(render); }
  function onPointer(event) {
    if (!visible || reduced.matches) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height));
    if (strokes.length < 16) strokes.push([previous ? previous.x : x, previous ? previous.y : y, x, y]);
    previous = { x, y };
  }
  function leave() { previous = null; }
  function motionChanged() { previous = null; strokes.length = 0; if (raf) cancelAnimationFrame(raf); raf = 0; lastTime = 0; if (visible) start(); }
  function contextLost(event) { event.preventDefault(); if (raf) cancelAnimationFrame(raf); raf = 0; visible = false; fallback(); }

  heroElement.addEventListener('pointermove', onPointer);
  heroElement.addEventListener('pointerleave', leave);
  canvas.addEventListener('webglcontextlost', contextLost);
  reduced.addEventListener('change', motionChanged);
  resizeObserver = new ResizeObserver(resize); resizeObserver.observe(canvas);
  observer = new IntersectionObserver(entries => {
    visible = entries[0].isIntersecting;
    if (visible) start(); else { if (raf) cancelAnimationFrame(raf); raf = 0; lastTime = 0; previous = null; strokes.length = 0; }
  }, { threshold: 0 });
  observer.observe(heroElement);

  function destroy() {
    if (disposed) return; disposed = true; visible = false;
    if (raf) cancelAnimationFrame(raf);
    observer.disconnect(); resizeObserver.disconnect();
    heroElement.removeEventListener('pointermove', onPointer);
    heroElement.removeEventListener('pointerleave', leave);
    canvas.removeEventListener('webglcontextlost', contextLost);
    reduced.removeEventListener('change', motionChanged);
    clearTargets(); programs.forEach(program => gl.deleteProgram(program)); heroElement._fogCleanup = null;
  }
  heroElement._fogCleanup = destroy;
  return { setOptions(options) { Object.assign(settings, options); resize(); }, resize, destroy };
}

const heroFog = initHeroFog(document.getElementById('hero'));
const outroFog = initHeroFog(document.getElementById('outro'), { color: [.88, .88, .92], opacity: .88, cover: .22, density: 2.5, speed: .5, wind: .7, windRadius: 340 });
const fogMobileQuery = window.matchMedia('(max-width: 767px)');
if (fogMobileQuery.matches) { heroFog.setOptions({ quality: 0.6 }); outroFog.setOptions({ quality: 0.6 }); }
fogMobileQuery.addEventListener('change', () => { const quality = fogMobileQuery.matches ? 0.6 : 1; heroFog.setOptions({ quality }); outroFog.setOptions({ quality }); });

function initLakeLight(section) {
  const canvas = section.querySelector('.lake-light-canvas'), ctx = canvas.getContext('2d'), tools = section.querySelector('.lake-tools'), handle = tools.querySelector('.tool-handle');
  const colors = ['#FF9FDB', '#52752F', '#CDDA1C', '#BFDFAE', '#C9B3F0', '#94C0E8'];
  const spriteCache = new Map();
  function sprite(rgb) {
    const key = rgb.map(Math.round).join(',');
    if (spriteCache.has(key)) return spriteCache.get(key);
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d'), gradient = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    const mix = t => rgb.map(v => Math.round(v + (255 - v) * t)).join(',');
    gradient.addColorStop(0, `rgba(${mix(.72)},.9)`);
    gradient.addColorStop(.16, `rgba(${mix(.3)},.67)`);
    gradient.addColorStop(.4, `rgba(${mix(0)},.38)`);
    gradient.addColorStop(.72, `rgba(${mix(0)},.1)`);
    gradient.addColorStop(1, `rgba(${mix(0)},0)`);
    g.fillStyle = gradient; g.fillRect(0, 0, 128, 128);
    spriteCache.set(key, c); return c;
  }
  const palette = colors.map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
  function shade(distance) {
    const step = (distance / 150) % palette.length, a = palette[Math.floor(step)], b = palette[(Math.floor(step) + 1) % palette.length], t = step % 1;
    return a.map((v, i) => v + (b[i] - v) * t);
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let points = [], orbs = [], brush = 'thin', keep = false, distance = 0, visible = false, frame = 0, closeTimer = 0, returnTimer = 0, destroyed = false, width = 0, height = 0;
  const pointers = new Map();
  const mobileQuery = window.matchMedia('(max-width: 767px)');
  function open() { clearTimeout(closeTimer); tools.classList.add('is-open'); handle.setAttribute('aria-expanded', 'true'); tools.querySelector('.tool-options').inert = false; closeTimer = setTimeout(() => close(), 3000); }
  function close() { if (mobileQuery.matches) return; clearTimeout(closeTimer); tools.classList.remove('is-open'); handle.setAttribute('aria-expanded', 'false'); tools.querySelector('.tool-options').inert = true; }
  function position(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function resize() {
    const r = canvas.getBoundingClientRect(), w = r.width || 1366, h = r.height || 780;
    if (w !== width || h !== height) {
      if (width && height) { points.forEach(p => { p.x *= w / width; p.y *= h / height; }); orbs.forEach(o => { o.x *= w / width; o.y *= h / height; }); }
      width = w; height = h; pointers.clear(); tools.classList.remove('is-drawing');
    }
    const d = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(w * d)); canvas.height = Math.max(1, Math.round(h * d));
    draw(performance.now());
  }
  function draw(now) {
    if (!visible || destroyed) return;
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h); ctx.save(); ctx.scale(w / width, h / height); ctx.globalCompositeOperation = 'lighter';
    let animate = false;
    for (let i = points.length - 1; i >= 0; i--) {
      const p = points[i], age = now - p.time;
      if (!keep && age > 6000) { points.splice(i, 1); continue; }
      const fade = keep ? 1 : Math.pow(Math.max(0, 1 - age / 6000), 2);
      ctx.globalAlpha = fade * .75 * (1 + .3 * p.darkness);
      const radius = p.radius;
      ctx.drawImage(sprite(p.color), p.x - radius, p.y - radius, radius * 2, radius * 2);
      if (!keep && !reduced.matches) animate = true;
    }
    for (const o of orbs) {
      const wave = reduced.matches ? 0 : Math.sin(now / 1400 + o.phase), radius = 48 + 5 * wave;
      ctx.globalAlpha = .8 + .12 * wave;
      ctx.drawImage(sprite(o.color), o.x - radius, o.y - radius, radius * 2, radius * 2);
      const inner = radius * .42;
      ctx.drawImage(sprite(o.inner), o.x - inner, o.y - inner, inner * 2, inner * 2);
      if (!reduced.matches) animate = true;
    }
    ctx.restore();
    if (animate && !frame) frame = requestAnimationFrame(tick);
  }
  function tick(t) { frame = 0; draw(t); }
  function schedule() { if (visible && !frame) frame = requestAnimationFrame(tick); }
  function add(x, y, time, mode = brush) {
    points.push({ x, y, time, radius: mode === 'wide' ? 34 : 16, color: shade(distance), darkness: Math.random() });
    if (points.length > 5000) points.splice(0, points.length - 5000);
    schedule();
  }
  function down(e) {
    if (e.target.closest('.lake-tools') || e.button !== 0 || e.isPrimary === false) return;
    const p = position(e); if (p.x < 0 || p.x > width || p.y < 0 || p.y > height) return;
    clearTimeout(returnTimer); tools.classList.add('is-drawing'); close(); section.setPointerCapture(e.pointerId);
    if (e.pointerType !== 'mouse') e.preventDefault();
    if (brush === 'orb') {
      if (orbs.length >= 10) orbs.shift();
      orbs.push({ x: p.x, y: p.y, color: shade(distance), inner: shade(distance + 150), phase: distance });
      distance += 150; schedule(); returnTimer = setTimeout(() => tools.classList.remove('is-drawing'), 2000);
    } else {
      pointers.set(e.pointerId, { x: p.x, y: p.y, mode: brush });
      add(p.x, p.y, performance.now(), brush);
    }
  }
  function move(e) {
    const active = pointers.get(e.pointerId); if (!active) return;
    if (e.pointerType !== 'mouse') e.preventDefault();
    if (active.mode === 'orb') return;
    for (const sample of (e.getCoalescedEvents?.() || [e])) {
      const p = position(sample), dx = p.x - active.x, dy = p.y - active.y, len = Math.hypot(dx, dy);
      const steps = Math.ceil(len / ((active.mode === 'wide' ? 34 : 16) * .28)), now = performance.now();
      for (let i = 1; i <= steps; i++) { distance += len / steps; add(active.x + dx * i / steps, active.y + dy * i / steps, now, active.mode); }
      active.x = p.x; active.y = p.y;
    }
  }
  function up(e) {
    hover.active = false; if (!pointers.has(e.pointerId)) return;
    if (e.type === 'pointerup') move(e);
    pointers.delete(e.pointerId);
    if (section.hasPointerCapture(e.pointerId)) section.releasePointerCapture(e.pointerId);
    if (!pointers.size) { clearTimeout(returnTimer); returnTimer = setTimeout(() => { if (!destroyed) tools.classList.remove('is-drawing'); }, 2000); }
  }
  const hover = { x: 0, y: 0, active: false };
  function hoverMove(e) {
    if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
    if (e.target.closest('.lake-tools') || brush === 'orb') { hover.active = false; return; }
    const p = position(e); if (p.x < 0 || p.x > width || p.y < 0 || p.y > height) { hover.active = false; return; }
    const radius = brush === 'wide' ? 34 : 16;
    if (!hover.active) { hover.x = p.x; hover.y = p.y; hover.active = true; add(p.x, p.y, performance.now(), brush); return; }
    for (const sample of (e.getCoalescedEvents?.() || [e])) {
      const q = position(sample), dx = q.x - hover.x, dy = q.y - hover.y, len = Math.hypot(dx, dy), steps = Math.ceil(len / (radius * .28)), now = performance.now();
      for (let i = 1; i <= steps; i++) { distance += len / steps; add(hover.x + dx * i / steps, hover.y + dy * i / steps, now, brush); }
      hover.x = q.x; hover.y = q.y;
    }
  }
  function hoverLeave() { hover.active = false; }
  function stopToolPointer(e) { e.stopPropagation(); }
  function toolClick(e) {
    e.stopPropagation(); const button = e.target.closest('button'); if (!button) return;
    if (button === handle) { tools.classList.contains('is-open') ? close() : open(); return; }
    if (button.dataset.brush) { brush = button.dataset.brush; tools.querySelectorAll('[data-brush]').forEach(b => b.setAttribute('aria-pressed', String(b === button))); }
    else if (button.dataset.action === 'keep') { keep = !keep; if (!keep) { const now = performance.now(); points.forEach(p => p.time = now); } button.setAttribute('aria-pressed', String(keep)); schedule(); }
    else if (button.dataset.action === 'clear') { points = []; orbs = []; ctx.clearRect(0, 0, canvas.width, canvas.height); schedule(); }
    clearTimeout(closeTimer); closeTimer = setTimeout(close, 1000);
  }
  const ro = new ResizeObserver(resize), io = new IntersectionObserver(entries => { visible = entries[0].isIntersecting; if (visible) { resize(); schedule(); } else { cancelAnimationFrame(frame); frame = 0; } }, { threshold: 0 });
  function syncMobileTools() { const options = tools.querySelector('.tool-options'); if (mobileQuery.matches) { tools.classList.add('is-open'); options.inert = false; } else { tools.classList.remove('is-open'); options.inert = true; } }
  tools.querySelector('.tool-options').inert = true;
  section.addEventListener('pointerdown', down); section.addEventListener('pointermove', move); section.addEventListener('pointermove', hoverMove); section.addEventListener('pointerleave', hoverLeave); section.addEventListener('pointerup', up); section.addEventListener('pointercancel', up); section.addEventListener('lostpointercapture', up); section.addEventListener('contextmenu', e => e.preventDefault());
  tools.addEventListener('click', toolClick); tools.addEventListener('pointerdown', stopToolPointer); tools.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') open(); }); tools.addEventListener('pointermove', () => { if (tools.classList.contains('is-open')) open(); }); tools.addEventListener('focusin', open); tools.addEventListener('focusout', () => { if (tools.classList.contains('is-open')) { clearTimeout(closeTimer); closeTimer = setTimeout(close, 3000); } }); tools.addEventListener('pointerleave', () => { if (tools.classList.contains('is-open')) { clearTimeout(closeTimer); closeTimer = setTimeout(close, 3000); } });
  reduced.addEventListener('change', schedule); ro.observe(canvas); io.observe(section);
  syncMobileTools(); mobileQuery.addEventListener('change', syncMobileTools);
}
initLakeLight(document.getElementById('lake'));

function initScrapbook(section) {
  const board = section.querySelector('.board'), content = board.querySelector('.scrap-content'), bar = section.querySelector('.zoom-strip'), slider = bar.querySelector('#zoom'), readout = bar.querySelector('[data-template-id="zoom-value"]'), reset = bar.querySelector('[data-template-id="recentre-button"]');
  const items = [...content.querySelectorAll('.scrap-photo,.note')];
  let zoom = 1, panX = 0, panY = 0, active = null, highest = 3;
  function render() { content.style.transform = `translate(${panX}px,${panY}px) scale(${zoom})`; slider.value = Math.round(zoom * 100); readout.textContent = `${Math.round(zoom * 100)}%`; }
  function placeBar() { bar.style.top = ((board.offsetTop + board.offsetHeight + 16) * 1.045) + 'px'; }
  function recentre() { panX = panY = 0; zoom = 1; render(); }
  function setZoom(next, x = board.clientWidth / 2, y = board.clientHeight / 2) { next = Math.max(.5, Math.min(2.5, next)); const cx = board.clientWidth / 2, cy = board.clientHeight / 2, ratio = next / zoom; panX = x - cx - (x - cx - panX) * ratio; panY = y - cy - (y - cy - panY) * ratio; zoom = next; render(); }
  function local(e) { const r = board.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * board.clientWidth, y: (e.clientY - r.top) / r.height * board.clientHeight }; }
  function down(e) {
    if (e.button !== 0 || active) return;
    const item = e.target.closest('.scrap-photo,.note');
    if (item && !content.contains(item)) return;
    if (!item && (e.pointerType === 'touch' || e.pointerType === 'pen' || zoom === 1)) return;
    const p = local(e);
    active = { id: e.pointerId, item, x: p.x, y: p.y, left: item ? parseFloat(item.style.left) : 0, top: item ? parseFloat(item.style.top) : 0, panX, panY, moved: false };
    (item || board).setPointerCapture(e.pointerId);
    if (item) { item.style.zIndex = String(++highest); if (!e.target.closest('[contenteditable]')) e.preventDefault(); }
    else { board.classList.add('is-panning'); e.preventDefault(); }
  }
  function move(e) {
    if (!active || active.id !== e.pointerId) return;
    const p = local(e), dx = p.x - active.x, dy = p.y - active.y;
    if (!active.moved && Math.hypot(dx, dy) < 3) return;
    active.moved = true;
    if (active.item) {
      active.item.classList.add('is-dragging');
      active.item.style.left = (active.left + dx / zoom / board.clientWidth * 100) + '%';
      active.item.style.top = (active.top + dy / zoom / board.clientHeight * 100) + '%';
    } else { panX = active.panX + dx; panY = active.panY + dy; render(); }
    e.preventDefault();
  }
  function up(e) {
    if (!active || active.id !== e.pointerId) return;
    active.item?.classList.remove('is-dragging'); board.classList.remove('is-panning');
    const owner = active.item || board; if (owner.hasPointerCapture(e.pointerId)) owner.releasePointerCapture(e.pointerId);
    active = null;
  }
  function key(e) {
    if (e.target.closest('[contenteditable]')) return;
    const item = e.target.closest('.scrap-photo,.note');
    if (item && content.contains(item) && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const step = (e.shiftKey ? 10 : 1) / zoom; let x = 0, y = 0;
      if (e.key === 'ArrowLeft') x = -step; if (e.key === 'ArrowRight') x = step;
      if (e.key === 'ArrowUp') y = -step; if (e.key === 'ArrowDown') y = step;
      item.style.left = (parseFloat(item.style.left) + x / board.clientWidth * 100) + '%';
      item.style.top = (parseFloat(item.style.top) + y / board.clientHeight * 100) + '%';
      item.style.zIndex = String(++highest);
    } else if (e.key === 'Home' && (board.contains(e.target) || bar.contains(e.target))) { e.preventDefault(); recentre(); }
  }
  items.forEach(item => { item.tabIndex = 0; item.setAttribute('aria-label', item.classList.contains('note') ? 'Mover nota com as setas' : 'Mover foto com as setas'); });
  board.addEventListener('pointerdown', down); board.addEventListener('pointermove', move); board.addEventListener('pointerup', up); board.addEventListener('pointercancel', up); board.addEventListener('lostpointercapture', up);
  board.addEventListener('wheel', e => { if (!(e.ctrlKey || e.metaKey)) return; e.preventDefault(); const p = local(e); setZoom(zoom * Math.exp(-e.deltaY * .002), p.x, p.y); }, { passive: false });
  section.addEventListener('keydown', key); slider.addEventListener('input', () => setZoom(Number(slider.value) / 100)); reset.addEventListener('click', recentre);
  const ro = new ResizeObserver(placeBar); ro.observe(board); placeBar(); render();
}
initScrapbook(document.querySelector('[data-template-id="postcards-section"]'));

function applyMobileScrapbook() {
  const positions = {
    'note-lisbon': ['4%', '0.78%', '56%', '12%'], 'scrap-lisbon': ['38%', '11.46%', '58%', '9.9%'],
    'scrap-flowers': ['4%', '22.4%', '58%', '9.9%'], 'note-spain': ['40%', '33.33%', '56%', '12%'],
    'scrap-tapas': ['4%', '44.01%', '58%', '9.9%'], 'scrap-temple': ['38%', '54.95%', '58%', '9.9%'],
    'note-thailand': ['4%', '65.89%', '56%', '12%'], 'scrap-clouds': ['38%', '76.56%', '58%', '9.9%'],
    'scrap-city': ['4%', '87.5%', '58%', '9.9%']
  };
  const mobile = window.matchMedia('(max-width: 767px)').matches;
  for (const [id, values] of Object.entries(positions)) {
    const item = document.querySelector(`[data-template-id="${id}"]`);
    if (!item) continue;
    for (const [index, property] of ['left', 'top', 'width', 'height'].entries()) {
      const saved = 'desktop' + property[0].toUpperCase() + property.slice(1);
      if (!item.hasAttribute('data-desktop-' + property)) item.setAttribute('data-desktop-' + property, item.style[property]);
      item.style[property] = mobile ? values[index] : item.dataset[saved];
    }
  }
}
applyMobileScrapbook();
window.matchMedia('(max-width: 767px)').addEventListener('change', applyMobileScrapbook);

function initPageCursorTrail() {
  const canvas = document.querySelector('.page-cursor-trail'), ctx = canvas.getContext('2d'), motion = matchMedia('(prefers-reduced-motion: reduce)');
  const colors = ['#FF9FDB', '#C9B3F0', '#94C0E8', '#BFDFAE', '#CDDA1C'];
  const sprites = colors.map(hex => {
    const sprite = document.createElement('canvas'); sprite.width = sprite.height = 96;
    const g = sprite.getContext('2d'), gradient = g.createRadialGradient(48, 48, 0, 48, 48, 48);
    const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    gradient.addColorStop(0, 'rgba(255,255,255,.7)'); gradient.addColorStop(.13, `rgba(${rgb.join(',')},.58)`);
    gradient.addColorStop(.45, `rgba(${rgb.join(',')},.24)`); gradient.addColorStop(1, `rgba(${rgb.join(',')},0)`);
    g.fillStyle = gradient; g.fillRect(0, 0, 96, 96); return sprite;
  });
  let points = [], last = null, distance = 0, frame = 0, enabled = false, scale = 1;
  function resize() { scale = Math.min(window.devicePixelRatio || 1, 2); canvas.width = Math.round(window.innerWidth * scale); canvas.height = Math.round(window.innerHeight * scale); if (points.length && !frame) frame = requestAnimationFrame(draw); }
  function draw(now) {
    frame = 0; if (!enabled) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.save(); ctx.scale(scale, scale); ctx.globalCompositeOperation = 'lighter';
    points = points.filter(p => now - p.time < 900);
    for (const p of points) { const life = Math.max(0, 1 - (now - p.time) / 900), radius = 24 * (.72 + .28 * life); ctx.globalAlpha = .42 * life * life; ctx.drawImage(sprites[p.color], p.x - radius, p.y - radius, radius * 2, radius * 2); }
    ctx.restore(); if (points.length) frame = requestAnimationFrame(draw);
  }
  function move(event) {
    if (event.pointerType !== 'mouse') return;
    for (const sample of (event.getCoalescedEvents?.() || [event])) {
      const x = sample.clientX, y = sample.clientY, time = performance.now();
      if (last && time - last.time < 120) {
        const dx = x - last.x, dy = y - last.y, length = Math.hypot(dx, dy), steps = Math.min(80, Math.ceil(length / 7));
        for (let i = 1; i <= steps; i++) { distance += length / Math.max(steps, 1); points.push({ x: last.x + dx * i / steps, y: last.y + dy * i / steps, time, color: Math.floor(distance / 55) % colors.length }); }
      } else { points.push({ x, y, time, color: Math.floor(distance / 55) % colors.length }); }
      last = { x, y, time };
    }
    if (points.length > 350) points.splice(0, points.length - 350);
    if (points.length && !frame) frame = requestAnimationFrame(draw);
  }
  function syncMotion() {
    enabled = !motion.matches;
    if (enabled) { resize(); window.addEventListener('pointermove', move); window.addEventListener('pointerout', e => { if (!e.relatedTarget) last = null; }); }
    else { window.removeEventListener('pointermove', move); cancelAnimationFrame(frame); frame = 0; points = []; last = null; ctx.clearRect(0, 0, canvas.width, canvas.height); }
  }
  window.addEventListener('resize', resize); motion.addEventListener('change', syncMotion); syncMotion();
}
initPageCursorTrail();

function sizeSections() {
  const scale = Math.max(.5, document.documentElement.clientWidth / 1366);
  document.querySelectorAll('.travel-section').forEach(section => {
    section.style.height = (Number(section.dataset.height) * scale) + 'px';
    section.querySelector('.stage').style.setProperty('--scale', scale);
  });
}
sizeSections();
window.addEventListener('resize', sizeSections);

document.getElementById('wander').addEventListener('click', () => {
  document.getElementById('lake').scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
});

function applyMobileHeadings() {
  const headings = ['hero-title', 'hero-title-two', 'outro-title'].map(id => document.querySelector(`[data-template-id="${id}"]`)).filter(Boolean);
  const mobile = window.matchMedia('(max-width: 767px)').matches;
  headings.forEach(el => {
    if (el.dataset.desktopFontSize === undefined) el.dataset.desktopFontSize = el.style.fontSize;
    if (mobile) {
      const size = Math.round(Math.min(52, Math.max(34, window.innerWidth * 0.1)));
      el.style.setProperty('font-size', size + 'px', 'important');
      el.style.setProperty('line-height', '1', 'important');
      el.style.setProperty('white-space', 'normal', 'important');
      el.style.setProperty('text-wrap', 'balance', 'important');
    } else {
      el.style.fontSize = el.dataset.desktopFontSize;
      el.style.removeProperty('line-height');
      el.style.removeProperty('white-space');
      el.style.removeProperty('text-wrap');
    }
  });
}
applyMobileHeadings();
document.fonts.ready.then(applyMobileHeadings);
window.addEventListener('resize', applyMobileHeadings);
window.matchMedia('(max-width: 767px)').addEventListener('change', applyMobileHeadings);

// Salvamento local das notas editáveis
(() => {
  const entries = ['lisbon-entry', 'spain-entry', 'thailand-entry'].map(id => document.querySelector(`[data-template-id="${id}"]`)).filter(Boolean);
  entries.forEach(el => {
    const key = 'wonderstruck:note:' + el.dataset.templateId;
    try { const saved = localStorage.getItem(key); if (saved !== null) el.textContent = saved; } catch (_) {}
    el.addEventListener('input', () => { try { localStorage.setItem(key, el.textContent); } catch (_) {} });
  });
})();

// Salvamento local das posições dos postais
(() => {
  const ids = ['scrap-lisbon', 'scrap-flowers', 'scrap-tapas', 'scrap-temple', 'scrap-clouds', 'scrap-city', 'note-lisbon', 'note-spain', 'note-thailand'];
  const content = document.querySelector('[data-template-id="postcards-section"] .scrap-content');
  const cards = ids.map(id => [id, content.querySelector(`[data-template-id="${id}"]`)]);
  const query = window.matchMedia('(max-width: 767px)');
  const getKey = () => 'wonderstruck:pos:' + (query.matches ? 'mobile' : 'desktop');
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(getKey()) || 'null');
      if (!saved) return;
      for (const [id, el] of cards) {
        const pos = saved[id];
        if (!el || !pos) continue;
        el.style.left = pos.left; el.style.top = pos.top; el.style.zIndex = pos.z;
      }
    } catch (_) {}
  }
  function save() {
    const snapshot = Object.fromEntries(cards.map(([id, el]) => [id, { left: el.style.left, top: el.style.top, z: el.style.zIndex }]));
    try { localStorage.setItem(getKey(), JSON.stringify(snapshot)); } catch (_) {}
  }
  content.addEventListener('pointerup', () => setTimeout(save, 50));
  content.addEventListener('keyup', e => { if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) save(); });
  query.addEventListener('change', () => setTimeout(restore, 100));
  restore();
})();