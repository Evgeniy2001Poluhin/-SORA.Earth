import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import * as THREE from "three";
import "./home.css";
export function HomePage() {
  const closedPilot = import.meta.env.VITE_CLOSED_PILOT === "1";
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const fallback = () => { el.dataset.globeFallback = "true"; };
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let renderer: THREE.WebGLRenderer;
    try {
      if (!window.WebGLRenderingContext) throw new Error("WebGL unavailable");
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch { fallback(); return; }
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
    camera.position.set(0, 0, 3.6);
    renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
    el.appendChild(renderer.domElement);
    const globe = new THREE.Mesh(new THREE.SphereGeometry(1,64,64),
      new THREE.MeshStandardMaterial({ color:0x0b1720, roughness:.95, metalness:.1 }));
    scene.add(globe);
    const grid = new THREE.LineBasicMaterial({ color:0x2FE0A6, transparent:true, opacity:.22 });
    for (let lat=-80; lat<=80; lat+=20) {
      const phi=(90-lat)*Math.PI/180, r=Math.sin(phi), y=Math.cos(phi);
      const pts:THREE.Vector3[]=[]; for(let i=0;i<=64;i++){const t=(i/64)*Math.PI*2;
        pts.push(new THREE.Vector3(r*Math.cos(t),y,r*Math.sin(t)));}
      globe.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), grid));
    }
    for (let lon=0; lon<360; lon+=20) {
      const th=lon*Math.PI/180; const pts:THREE.Vector3[]=[];
      for(let i=0;i<=64;i++){const phi=(i/64)*Math.PI;
        pts.push(new THREE.Vector3(Math.sin(phi)*Math.cos(th),Math.cos(phi),Math.sin(phi)*Math.sin(th)));}
      globe.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), grid));
    }
    const glow = new THREE.Mesh(new THREE.SphereGeometry(1.22,64,64),
      new THREE.ShaderMaterial({ transparent:true, side:THREE.BackSide, blending:THREE.AdditiveBlending,
        vertexShader:`varying vec3 vN; void main(){vN=normalize(normalMatrix*normal); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader:`varying vec3 vN; void main(){ float i=pow(.68 - dot(vN, vec3(0,0,1.)), 2.); gl_FragColor=vec4(.18,.88,.65, i);}`}));
    scene.add(glow);
    [{lat:59.3,lon:18.0,c:0x2FE0A6},{lat:52.5,lon:13.4,c:0x2FE0A6},{lat:48.8,lon:2.3,c:0x4FA7FF},
     {lat:40.4,lon:-3.7,c:0xF1C159},{lat:35.6,lon:139.6,c:0x4FA7FF},{lat:-33.8,lon:151.2,c:0x2FE0A6},
     {lat:40.7,lon:-74,c:0xFF8A6E}].forEach(p=>{
      const phi=(90-p.lat)*Math.PI/180, th=(p.lon+180)*Math.PI/180;
      const x=-Math.sin(phi)*Math.cos(th), z=Math.sin(phi)*Math.sin(th), y=Math.cos(phi);
      const pin=new THREE.Mesh(new THREE.SphereGeometry(.014,16,16),new THREE.MeshBasicMaterial({color:p.c}));
      pin.position.set(x*1.01,y*1.01,z*1.01); globe.add(pin);
    });
    scene.add(new THREE.AmbientLight(0xffffff,.35));
    const dir=new THREE.DirectionalLight(0x9fe4cd,1.1); dir.position.set(5,3,5); scene.add(dir);
    let raf = 0;
    let disposed = false;
    let contextLost = false;
    const stop = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };
    const tick = () => {
      raf = 0;
      if (disposed || contextLost || document.hidden || reducedMotion.matches) return;
      globe.rotation.y += 0.0018;
      renderer.render(scene, camera);
      raf = requestAnimationFrame(tick);
    };
    const start = () => { if (!disposed && !contextLost && !document.hidden && !reducedMotion.matches && !raf) raf = requestAnimationFrame(tick); };
    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      if (reducedMotion.matches && !contextLost) renderer.render(scene, camera);
    };
    const lost = (event: Event) => { event.preventDefault(); contextLost = true; stop(); fallback(); };
    const restored = () => { contextLost = false; el.removeAttribute("data-globe-fallback"); resize(); start(); };
    const visibility = () => document.hidden ? stop() : start();
    const motion = () => { if (reducedMotion.matches) { stop(); if (!contextLost) renderer.render(scene, camera); } else start(); };
    renderer.domElement.addEventListener("webglcontextlost", lost);
    renderer.domElement.addEventListener("webglcontextrestored", restored);
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", visibility);
    reducedMotion.addEventListener("change", motion);
    resize();
    start();
    return () => {
      disposed = true;
      stop();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", visibility);
      reducedMotion.removeEventListener("change", motion);
      renderer.domElement.removeEventListener("webglcontextlost", lost);
      renderer.domElement.removeEventListener("webglcontextrestored", restored);
      scene.traverse(object => {
        if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Points) object.geometry.dispose();
        if ("material" in object) {
          const material = object.material;
          (Array.isArray(material) ? material : material ? [material] : []).forEach(item => item.dispose());
        }
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);
  return (
    <div className="home">
      <section className="home-hero">
        <div>
          <motion.div className="eyebrow" initial={{opacity:0,y:10}} animate={{opacity:1,y:0}} style={{display:"inline-flex",alignItems:"center",gap:10,color:"var(--planet)",marginBottom:20}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:"var(--planet)",boxShadow:"0 0 0 4px rgba(47,224,166,.18)"}}/>
            ESG · CO₂ · ML · SHAP
          </motion.div>
          <motion.h1 className="display" initial={{opacity:0,y:14}} animate={{opacity:1,y:0}} transition={{delay:.05,duration:.6,ease:[.16,1,.3,1]}}
            style={{fontSize:"clamp(40px,5.6vw,76px)",lineHeight:.98}}>
            <em style={{fontStyle:"italic",color:"var(--planet)"}}>ESG</em> screening for<br/>sustainability projects.
          </motion.h1>
          <motion.p initial={{opacity:0,y:12}} animate={{opacity:1,y:0}} transition={{delay:.15,duration:.6,ease:[.16,1,.3,1]}}
            style={{color:"var(--muted)",maxWidth:"58ch",fontSize:16,lineHeight:1.6}}>
            {closedPilot
              ? "Compare project scenarios against country benchmarks. A fixed formula calculates the ESG score. The separate ML estimate uses an administrative proxy and has not been validated against actual project outcomes."
              : "A fixed formula scores the figures you enter against country benchmarks. Beside it sits an experimental ML success estimate with SHAP explanations. The model learned from an administrative proxy, not from verified project outcomes; it is checked daily for drift, and a retrained model replaces it only after passing a quality gate."}
          </motion.p>
          <motion.div initial={{opacity:0,y:12}} animate={{opacity:1,y:0}} transition={{delay:.25,duration:.6,ease:[.16,1,.3,1]}}
            className="home-actions" style={{marginTop:26}}>
            <Link to="/evaluate" className="btn-primary">Run evaluation</Link>
            {closedPilot
              ? <Link to="/history" className="btn-ghost">Saved evaluations →</Link>
              : <a href="/docs" target="_blank" rel="noreferrer" className="btn-ghost">API docs →</a>}
          </motion.div>
        </div>
        <div className="home-globe" ref={host}/>
      </section>
      <section className="home-how">
        <div className="eyebrow">HOW IT WORKS</div>
        <div className="how-grid">
          <div className="how-step"><span className="how-num">01</span><h3>Submit</h3><p>Project name, country, budget, CO₂, social score, duration. Six fields, no spreadsheets.</p></div>
          <div className="how-step"><span className="how-num">02</span><h3>Score</h3><p>A fixed formula returns the ESG total and its env/soc/eco breakdown. A RandomForest adds a success probability, unvalidated; the risk level combines the two.</p></div>
          <div className="how-step"><span className="how-num">03</span><h3>Compare</h3><p>Run two projects side by side and see the gap on every axis. The scores are screening indices, not measured outcomes.</p></div>
        </div>
      </section>
      <section className="home-cta">
        <div>
          <h2 className="display" style={{fontSize:"clamp(28px,3.6vw,44px)",margin:0}}>Ready to score your project?</h2>
        </div>
        <div className="home-actions">
          <Link to="/evaluate" className="btn-primary">Run evaluation</Link>
          <Link to="/compare" className="btn-ghost">Compare two →</Link>
        </div>
      </section>
    </div>
  );
}
