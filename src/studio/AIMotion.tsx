import "./ai-motion.css";

export function AIBusyArt() {
  return (
    <span className="aiBusyArt5" aria-hidden="true">
      <span className="aiBusyTile5">
        {Array.from({ length: 9 }, (_, index) => (
          <i key={index} />
        ))}
      </span>
      <span className="aiBusyOrbit5">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

export function AIStatusSpark() {
  return <span className="aiStatusSpark5" aria-hidden="true" />;
}
