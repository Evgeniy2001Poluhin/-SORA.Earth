import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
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
          <div className="eyebrow" style={{display:"inline-flex",alignItems:"center",gap:10,color:"var(--planet)",marginBottom:20}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:"var(--planet)",boxShadow:"0 0 0 4px rgba(47,224,166,.18)"}}/>
            ESG · CO₂ · ML · SHAP
          </div>
          <h1 className="display" style={{fontSize:"clamp(40px,5.6vw,76px)",lineHeight:.98}}>
            <em style={{fontStyle:"italic",color:"var(--planet)"}}>ESG</em> screening for{" "}<br/>sustainability projects.
          </h1>
          <p style={{color:"var(--muted)",maxWidth:"58ch",fontSize:16,lineHeight:1.6}}>
            A fixed formula scores your project against country benchmarks. The separate experimental ML estimate uses an administrative proxy and has not been validated against actual project outcomes.
          </p>
          <div className="home-actions" style={{marginTop:26}}>
            <Link to="/evaluate" className="btn-primary">Run evaluation</Link>
            {closedPilot
              ? <Link to="/history" className="btn-ghost">Saved evaluations →</Link>
              : <a href="/docs" target="_blank" rel="noreferrer" className="btn-ghost">API docs →</a>}
          </div>
        </div>
        <div className="home-globe" ref={host} aria-hidden="true" data-globe-fallback="true">
          <img src={earthStill} alt="" width="768" height="768" draggable={false} />
        </div>
      </section>
      <section className="home-how">
        <h2 className="eyebrow">How it works</h2>
        <div className="how-grid">
          <div className="how-step">
            <span className="how-num">01</span><h3>Describe the project</h3>
            <p>Choose a country and enter the project name and category. Add the budget in USD, annual CO₂ reduction (t/yr), social impact (1–10) and duration in months.</p>
          </div>
          <div className="how-step">
            <span className="how-num">02</span><h3>Read the score</h3>
            <p>The formula scores environmental, social and economic factors. Risk combines that score with an unvalidated RandomForest estimate. When available, SHAP explains which inputs influenced the model.</p>
          </div>
          <div className="how-step">
            <span className="how-num">03</span><h3>Save and compare</h3>
            <p>Calculate leaves history unchanged. If your account allows saving, choose Calculate and save to keep a result. Compare two projects side by side. The scores are screening indices, not measured outcomes.</p>
          </div>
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
