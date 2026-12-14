interface ContextRingBaseProps {
  /** Fill, 0..1. */
  value: number;
  /** Diameter in px (default 20, as in the mockup). */
  size?: number;
  /** Fill tone: normal (accent) | warn | bad | inherit (the parent's currentColor). */
  tone?: "normal" | "warn" | "bad" | "inherit";
  className?: string;
}

/**
 * A labelled ring is announced as an image; a decorative ring is hidden from
 * assistive tech because an adjacent text value carries the same datum.
 */
export type ContextRingProps = ContextRingBaseProps &
  ({ decorative: true; label?: string } | { decorative?: false; label: string });

/** Ring geometry: r=7 in a 16×16 viewBox, shared by every size. */
const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
export const CONTEXT_RING_CIRCUMFERENCE = CIRCUMFERENCE;

/** stroke-dashoffset for a 0..1 fill; clamped so out-of-range never wraps. */
export function contextRingDashOffset(value: number): number {
  const clamped = Math.min(1, Math.max(0, value));
  return CIRCUMFERENCE * (1 - clamped);
}

/**
 * ContextRing — a ring indicator of context fill.
 * A labelled ring's value must be duplicated as text (label), not carried by
 * the shape alone; a decorative ring sits next to that text instead.
 */
export function ContextRing(props: ContextRingProps): React.ReactElement {
  const { value, size = 20, tone = "normal", className } = props;
  const decorative = props.decorative === true;
  const offset = contextRingDashOffset(value);
  const classes = [
    "ak-ctxring",
    tone === "warn" ? "ak-ctxring--warn" : "",
    tone === "bad" ? "ak-ctxring--bad" : "",
    tone === "inherit" ? "ak-ctxring--inherit" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <svg
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : props.label}
      focusable={decorative ? "false" : undefined}
    >
      <circle className="ak-ctxring__track" cx="8" cy="8" r={RADIUS} />
      <circle
        className="ak-ctxring__fill"
        cx="8"
        cy="8"
        r={RADIUS}
        strokeDasharray={CIRCUMFERENCE}
        strokeDashoffset={offset}
      />
    </svg>
  );
}
