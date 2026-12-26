import {
  Component,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ImageGeneration } from "img-fx";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import {
  BorderBeam,
  type BorderBeamColorVariant,
  type BorderBeamSize,
} from "border-beam";
import "./fx.css";

function queryMatches(mediaQuery: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return Boolean(window.matchMedia(mediaQuery)?.matches);
  } catch {
    return false;
  }
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    queryMatches("(prefers-reduced-motion: reduce)"),
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!mq || typeof mq.addEventListener !== "function") return;
    setReduced(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

export function usePrefersHighContrast(): boolean {
  const [high, setHigh] = useState(
    () =>
      queryMatches("(prefers-contrast: more)") ||
      queryMatches("(forced-colors: active)"),
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mqContrast = window.matchMedia("(prefers-contrast: more)");
    const mqForced = window.matchMedia("(forced-colors: active)");
    const sync = () =>
      setHigh(Boolean(mqContrast?.matches || mqForced?.matches));
    sync();
    mqContrast?.addEventListener?.("change", sync);
    mqForced?.addEventListener?.("change", sync);
    return () => {
      mqContrast?.removeEventListener?.("change", sync);
      mqForced?.removeEventListener?.("change", sync);
    };
  }, []);
  return high;
}

function canUseDomFx(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    typeof window.matchMedia === "function" &&
    typeof MutationObserver !== "undefined"
  );
}

export function probeWebGLAvailable(): boolean {
  if (!canUseDomFx() || typeof ResizeObserver === "undefined") {
    return false;
  }
  try {
    const c2d = document.createElement("canvas");
    if (!c2d.getContext("2d")) return false;
    const cgl = document.createElement("canvas");
    const gl =
      (cgl.getContext("webgl2") as WebGL2RenderingContext | null) ||
      (cgl.getContext("webgl") as WebGLRenderingContext | null);
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

class FxErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function AiOrbBadge({
  state = "working",
  size = 20,
  paused,
  className,
}: {
  state?: OrbState;
  size?: 20 | 64;
  paused?: boolean;
  className?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const domOk = canUseDomFx();
  return (
    <span
      className={["fxOrbWrap5", className].filter(Boolean).join(" ")}
      aria-hidden="true"
    >
      {domOk ? (
        <FxErrorBoundary fallback={<i className="fxOrbFallbackDot5" />}>
          <ThinkingOrb
            state={state}
            size={size}
            theme="light"
            paused={paused ?? reducedMotion}
            aria-hidden="true"
          />
        </FxErrorBoundary>
      ) : (
        <i className="fxOrbFallbackDot5" />
      )}
    </span>
  );
}

export function PixelMosaicStageLoader({
  active,
  label,
  orbState = "shaping",
  className,
}: {
  active: boolean;
  label?: string;
  orbState?: OrbState;
  className?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const highContrast = usePrefersHighContrast();
  const webglOk = useMemo(
    () => (active ? probeWebGLAvailable() : false),
    [active],
  );

  if (!active) return null;

  const fallbackNode = (
    <div className="fxMosaicFallback5" data-fx-fallback="true" />
  );

  return (
    <div
      className={["fxStageLoader5", className].filter(Boolean).join(" ")}
      data-fx-loader="active"
      data-fx-reduced={reducedMotion ? "true" : undefined}
    >
      {webglOk && !highContrast ? (
        <FxErrorBoundary fallback={fallbackNode}>
          <ImageGeneration
            preset="pixels-mechanic"
            theme="light"
            strength={0.82}
            cardBg="rgba(232, 237, 245, 0.72)"
            paused={reducedMotion}
            className="fxMosaicRoot5"
            style={{ width: "100%", height: "100%", display: "block" }}
          >
            <div className="fxMosaicSizer5" />
          </ImageGeneration>
        </FxErrorBoundary>
      ) : (
        fallbackNode
      )}
      {label && (
        <div className="fxStagePill5" aria-live="polite">
          <AiOrbBadge state={orbState} paused={reducedMotion} />
          <span className="fxStageLabel5">{label}</span>
        </div>
      )}
    </div>
  );
}

export function BeamPanel({
  active,
  size = "md",
  colorVariant = "ocean",
  strength = 0.85,
  borderRadius,
  className,
  style,
  children,
}: {
  active: boolean;
  size?: Extract<BorderBeamSize, "md" | "sm" | "line">;
  colorVariant?: BorderBeamColorVariant;
  strength?: number;
  borderRadius?: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const highContrast = usePrefersHighContrast();
  const domOk = canUseDomFx();
  const isActive = Boolean(active && !reducedMotion && !highContrast);

  return (
    <div
      className={["fxBeamPanel5", className].filter(Boolean).join(" ")}
      data-fx-beam-panel={isActive ? "active" : "idle"}
      style={style}
    >
      {domOk && !highContrast ? (
        <FxErrorBoundary fallback={children}>
          <BorderBeam
            size={size}
            theme="light"
            colorVariant={colorVariant}
            strength={strength}
            borderRadius={borderRadius}
            active={isActive}
            className="fxBeamInnerPanel5"
          >
            {children}
          </BorderBeam>
        </FxErrorBoundary>
      ) : (
        children
      )}
    </div>
  );
}

export function BeamAction({
  active,
  size = "pulse-inner",
  colorVariant = "ocean",
  strength = 0.68,
  borderRadius,
  fullWidth = false,
  className,
  style,
  children,
}: {
  active: boolean;
  size?: Extract<BorderBeamSize, "pulse-inner" | "sm">;
  colorVariant?: BorderBeamColorVariant;
  strength?: number;
  borderRadius?: number;
  fullWidth?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const highContrast = usePrefersHighContrast();
  const domOk = canUseDomFx();
  const isActive = Boolean(active && !reducedMotion && !highContrast);

  return (
    <div
      className={[
        "fxBeamAction5",
        fullWidth ? "is-full" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-fx-beam-action={isActive ? "active" : "idle"}
      style={style}
    >
      {domOk && !highContrast ? (
        <FxErrorBoundary fallback={children}>
          <BorderBeam
            size={size}
            theme="light"
            colorVariant={colorVariant}
            strength={strength}
            borderRadius={borderRadius}
            active={isActive}
            className="fxBeamInnerAction5"
          >
            {children}
          </BorderBeam>
        </FxErrorBoundary>
      ) : (
        children
      )}
    </div>
  );
}
