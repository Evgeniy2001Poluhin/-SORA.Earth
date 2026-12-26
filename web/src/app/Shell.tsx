import { isMock } from "@/api/mock";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import OnboardingTour from "./OnboardingTour";
import { PilotBanner } from "./PilotBanner";
import { useTheme } from "./theme-context";
import { ModelBadge } from "../components/ModelBadge";
import { HealthPill } from "../features/evaluate/HealthPill";
import { useServiceSnapshot } from "../features/evaluate/useServiceHealth";
import { navFor, signInTarget } from "./access";
import { useAuth } from "@/store/auth";
import "./shell.css";

export function Shell() {
  const { theme, toggle } = useTheme();
  const [tour, setTour] = useState(0);
  const [edges, setEdges] = useState({ left: false, right: false });
  const navRef = useRef<HTMLElement>(null);
  const { pathname, search } = useLocation();
  // The header pill reads the service's own answer, the same shared query the
  // Evaluate hero uses (one request, not one per page).
  const { status } = useServiceSnapshot();
  const user = useAuth((s) => s.user);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  // The menu and the route guard read the same rule (./access.ts).
  const nav = navFor(user);
  const login = signInTarget(pathname, search);

  // Bring the active link inside the nav's own scroll box, on load and on each
  // route change. scrollLeft is set directly: scrollIntoView would also scroll
  // ancestors such as .shell, which is overflow-x: hidden. Nothing moves when
  // the link is already visible.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const update = () => {
      const left = nav.scrollLeft > 1;
      const right = nav.scrollWidth - nav.clientWidth - nav.scrollLeft > 1;
      setEdges(prev => prev.left === left && prev.right === right ? prev : {left,right});
    };
    const reveal = () => {
      const active = nav.querySelector<HTMLElement>("a.active");
      if (active) {
        const left = active.offsetLeft;
        const right = left + active.offsetWidth;
        if (left < nav.scrollLeft) nav.scrollLeft = left;
        else if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth;
      }
      update();
    };
    reveal();
    nav.addEventListener("scroll", update, {passive:true});
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reveal) : null;
    observer?.observe(nav);
    nav.querySelectorAll("a").forEach(a => observer?.observe(a));
    return () => { observer?.disconnect(); nav.removeEventListener("scroll", update); };
  }, [pathname, user?.role]);

  const move = (direction: 1 | -1) => {
    const nav = navRef.current;
    if (nav) nav.scrollLeft += direction * Math.max(100, nav.clientWidth * 0.75);
  };

  return (
    <div className="shell">
      <header className="shell-top">
        <div className="shell-brand">
          <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden>
            <defs><radialGradient id="b" cx="35%" cy="35%" r="70%">
              <stop offset="0%" stopColor="#2FE0A6"/><stop offset="60%" stopColor="#15B887"/><stop offset="100%" stopColor="#062a20"/>
            </radialGradient></defs>
            <circle cx="16" cy="16" r="14" fill="url(#b)"/>
          </svg>
          <span className="display" style={{fontSize:20}}>SORA<span style={{color:"var(--planet)"}}>.</span>earth</span>
        </div>
        <div className="shell-sections">
          <button type="button" className="shell-step" disabled={!edges.left} onClick={() => move(-1)} aria-label="Previous sections">‹</button>
          <nav className="shell-nav" ref={navRef} aria-label="Sections">
            {nav.map(n => <NavLink key={n.to} to={n.to} end={n.to !== "/forecast" && n.to !== "/compare"} data-tour={n.to.replace("/","")||"home"} className={({isActive})=>isActive?"active":""}>{n.label}</NavLink>)}
          </nav>
          <button type="button" className="shell-step" disabled={!edges.right} onClick={() => move(1)} aria-label="More sections">›</button>
        </div>
        <div className="shell-right">
          <div className="shell-tools">
            <button type="button" onClick={toggle} className="theme-toggle" aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`} title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
              {theme === "dark" ? "☀️" : "🌙"}
            </button>
            <button type="button" onClick={()=>setTour(t=>t+1)} className="theme-toggle" title="Take the tour" aria-label="Take the tour">?</button>
          </div>
          <div className="shell-signals">
            <ModelBadge />
            <HealthPill status={status} />
          </div>
          {user ? (
            <div className="shell-account">
              <span className="shell-user" title={"Signed in as " + user.username + " · " + user.role}>{user.username} · {user.role}</span>
              {login && <button type="button" className="theme-toggle"
                onClick={() => navigate(login.to, {replace: login.replace})}>Switch account</button>}
              <button type="button" className="theme-toggle" onClick={() => void logout()}>Sign out</button>
            </div>
          ) : (
            login && <Link to={login.to} replace={login.replace} className="shell-signin" style={{fontSize:12,color:"var(--planet)"}}>Sign in</Link>
          )}
        </div>
      </header>
      <main className="shell-main">
        {isMock && <p className="shell-demo" role="note">Demo mode · Some values are simulated. Do not use these results for project decisions.</p>}
        <PilotBanner /><Outlet/>
      </main>
      <OnboardingTour runSignal={tour} showHistory={!nav.some(n => n.to === "/copilot")} />
    </div>
  );
}
