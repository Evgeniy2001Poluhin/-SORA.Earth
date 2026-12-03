import "./pilot-banner.css";

/** A reminder for the explicitly built closed demo, off in ordinary builds. */
export function PilotBanner() {
  if (import.meta.env.VITE_CLOSED_PILOT !== "1") return null;

  return (
    <aside className="pilot-banner" aria-label="Условия закрытого пилота">
      <strong>Закрытый пилот</strong>
      <span>Вводите вымышленные данные. Модельная вероятность экспериментальная.</span>
    </aside>
  );
}
