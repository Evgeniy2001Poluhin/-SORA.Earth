import mapUrl from "./earth-map.webp";

// Orthographic projection. Each pixel intersects the front of a unit sphere.
// Sample Natural Earth at the corresponding longitude and latitude. The final
// orientation matches the static globe in generate-earth.mjs.
const vertex = `#version 300 es
out vec2 point;
void main() {
  point = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.);
  gl_Position = vec4(point, 0., 1.);
}`;
const fragment = `#version 300 es
precision highp float;
uniform sampler2D earth;
uniform float longitude;
in vec2 point;
out vec4 color;
void main() {
  float depth = 1. - dot(point, point);
  if (depth < 0.) discard;
  float z = sqrt(depth);
  float tilt = radians(26.);
  float y = point.y * cos(tilt) + z * sin(tilt);
  float xz = z * cos(tilt) - point.y * sin(tilt);
  float lon = atan(point.x, xz) + radians(longitude);
  float lat = asin(clamp(y, -1., 1.));
  color = texture(earth, vec2(.5 + lon / 6.28318530718, .5 - lat / 3.14159265359));
}`;

// A single draw per frame. The globe is decorative, so every failure keeps
// the local still in place and leaves the project actions alone.
function createScene(gl: WebGL2RenderingContext, image: HTMLImageElement) {
  const program = gl.createProgram();
  const texture = gl.createTexture();
  const dispose = () => {
    gl.useProgram(null);
    gl.deleteProgram(program);
    gl.deleteTexture(texture);
  };
  if (!program || !texture) { dispose(); return; }
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) { dispose(); return; }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { dispose(); return; }
  gl.useProgram(program);
  const longitude = gl.getUniformLocation(program, "longitude");
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  if (gl.getError() !== gl.NO_ERROR) { dispose(); return; }
  return {
    draw(progress: number) {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform1f(longitude, 25 - 34 * (1 - progress) ** 2);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose,
  };
}

export function attachGlobe(host: HTMLElement) {
  if (!window.WebGLRenderingContext) return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const canvas = document.createElement("canvas");
  const image = new Image();
  let gl: WebGL2RenderingContext | null = null;
  let scene: ReturnType<typeof createScene>;
  let inView = typeof IntersectionObserver === "undefined";
  let stopped = false;
  let lost = false;
  let raf = 0;
  let previous = 0;
  let elapsed = 0;
  const duration = 3600;

  const pause = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = previous = 0;
  };
  const still = () => {
    pause();
    host.dataset.globeFallback = "true";
  };
  const visible = () => !stopped && !lost && inView && !document.hidden && !motion.matches;
  const frame = (time: number) => {
    raf = 0;
    if (!visible() || !scene) return;
    if (previous && time - previous < 1000 / 30 - 1) {
      raf = requestAnimationFrame(frame);
      return;
    }
    if (previous) elapsed += time - previous;
    previous = time;
    scene.draw(Math.min(1, elapsed / duration));
    delete host.dataset.globeFallback;
    if (elapsed < duration) raf = requestAnimationFrame(frame);
  };
  const refresh = () => {
    pause();
    if (motion.matches) { still(); return; }
    if (!visible()) return;
    try {
      if (!gl) {
        gl = canvas.getContext("webgl2", { antialias: false, depth: false, powerPreference: "low-power" });
        if (!gl) return dispose();
        host.append(canvas);
        image.src = mapUrl;
        return;
      }
      if (!image.naturalWidth) return;
      scene ??= createScene(gl, image);
      if (!scene) return dispose();
      const size = Math.round(host.clientWidth * Math.min(1.5, window.devicePixelRatio || 1));
      if (!size) return;
      if (canvas.width !== size) canvas.width = canvas.height = size;
      raf = requestAnimationFrame(frame);
    } catch { dispose(); }
  };
  const onLoss = (event: Event) => {
    event.preventDefault();
    lost = true;
    scene = undefined; // Context loss invalidates all program and texture handles.
    still();
  };
  const onRestore = () => { lost = false; refresh(); };
  const observer = typeof IntersectionObserver === "undefined" ? null :
    new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; refresh(); });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(refresh);
  function dispose() {
    if (stopped) return;
    stopped = true;
    still();
    observer?.disconnect();
    resize?.disconnect();
    motion.removeEventListener("change", refresh);
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("resize", refresh);
    canvas.removeEventListener("webglcontextlost", onLoss);
    canvas.removeEventListener("webglcontextrestored", onRestore);
    image.onload = image.onerror = null;
    scene?.dispose();
    canvas.remove();
  }
  image.onload = refresh;
  image.onerror = dispose;
  canvas.addEventListener("webglcontextlost", onLoss);
  canvas.addEventListener("webglcontextrestored", onRestore);
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  window.addEventListener("resize", refresh);
  observer?.observe(host);
  resize?.observe(host);
  refresh();
  return dispose;
}
