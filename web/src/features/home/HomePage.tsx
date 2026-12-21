import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { attachGlobe } from "./globe";
import earthStill from "./earth-still.webp";
import "./home.css";
export function HomePage() {
  const closedPilot = import.meta.env.VITE_CLOSED_PILOT === "1";
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (el) return attachGlobe(el);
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
        <div className="home-globe" ref={host} aria-hidden="true" data-globe-fallback="true">
          <img src={earthStill} alt="" width="768" height="768" draggable={false} />
        </div>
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
