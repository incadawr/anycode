import { useId } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "value"> {
  /** Current state — reflected in aria-checked. */
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Text label next to the toggle. */
  label?: string;
  /** Supporting text below the labelled switch. */
  description?: ReactNode;
  /** Optional external description id. */
  describedBy?: string;
  /**
   * Extra element id(s) appended to the accessible name, after the visible
   * `label` — the name of the thing a row's switch belongs to, so the control
   * keeps its context once the label alone no longer carries it.
   */
  labelledBy?: string;
  disabled?: boolean;
  children?: ReactNode;
}

/**
 * Switch. Role `switch`, state — aria-checked.
 * Keyboard-controlled (Space/Enter) via a native <button>.
 * Name: `label` → aria-labelledby on a separate label node (same pattern
 * as Checkbox/Radio), plus any `labelledBy` id after it; without both —
 * aria-label.
 * Geometry matches the legacy settings toggle: 32×18, thumb 12px.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  describedBy,
  labelledBy,
  description,
  disabled = false,
  className,
  children,
  type = "button",
  ...rest
}: SwitchProps): React.ReactElement {
  const labelId = useId();
  const descriptionId = useId();
  const controlId = useId();
  const classes = ["ak-switch", className ?? ""].filter(Boolean).join(" ");

  const control = (
    <button
      type={type}
      id={rest.id ?? (label ? controlId : undefined)}
      role="switch"
      aria-labelledby={[label ? labelId : undefined, labelledBy].filter(Boolean).join(" ") || undefined}
      aria-label={label ? undefined : rest["aria-label"]}
      className={classes}
      aria-checked={checked}
      aria-describedby={[describedBy, description ? descriptionId : undefined].filter(Boolean).join(" ") || undefined}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      {...rest}
    />
  );

  if (!label && !children && !description) return control;

  const row = (
    <span className="ak-switch__row">
      {control}
      {label ? (
        <label className="ak-switch__label" htmlFor={rest.id ?? controlId} id={labelId}>
          {label}
        </label>
      ) : null}
      {children}
    </span>
  );
  return description ? (
    <span className="ak-switch__field">
      {row}
      <span className="ak-switch__description" id={descriptionId}>{description}</span>
    </span>
  ) : row;
}
