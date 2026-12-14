import { useEffect, useId, useRef, useState } from "react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { useRovingTabindex } from "./useRovingTabindex.js";

export interface ChoiceControlProps extends Omit<ComponentPropsWithRef<"input">, "type"> {
  /** Choice kind; the control owns the checkbox/radio marking. */
  type: "checkbox" | "radio";
}

/**
 * Native checkbox or radio for a choice whose label lives elsewhere (a
 * wrapping label element or htmlFor): no wrapper, label or description markup.
 * Accepts and forwards the native ref and all input attributes.
 */
export function ChoiceControl({ type, className, ...rest }: ChoiceControlProps): React.ReactElement {
  return (
    <input
      {...rest}
      type={type}
      className={[
        "ak-choice__control",
        type === "radio" ? "ak-choice__control--radio" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

export interface CheckboxProps {
  /** Text label; linked to the control via label htmlFor. */
  label: ReactNode;
  /** Controlled state. */
  checked?: boolean;
  /** Initial state for the uncontrolled mode. */
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Third "partially selected" state (aria-checked="mixed"). */
  indeterminate?: boolean;
  disabled?: boolean;
  /** Helper text under the label (id for aria-describedby). */
  description?: string;
  className?: string;
  id?: string;
}

/**
 * Checkbox. Role `checkbox`, states checked / indeterminate (mixed) / disabled.
 * The label is linked to the control via id (useId), the description via aria-describedby.
 * Native <input type="checkbox">: mouse click and Space work without scripts.
 */
export function Checkbox({
  label,
  checked,
  defaultChecked,
  onCheckedChange,
  indeterminate = false,
  disabled = false,
  description,
  className,
  id: idProp,
}: CheckboxProps): React.ReactElement {
  const generatedId = useId();
  const id = idProp ?? generatedId;
  const descriptionId = description ? `${id}-description` : undefined;
  const inputRef = useRef<HTMLInputElement>(null);
  const [uncontrolled, setUncontrolled] = useState(defaultChecked ?? false);
  const isChecked = checked ?? uncontrolled;

  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  const classes = ["ak-choice", className ?? ""].filter(Boolean).join(" ");

  return (
    <div className={classes}>
      <ChoiceControl
        ref={inputRef}
        id={id}
        type="checkbox"
        checked={isChecked}
        disabled={disabled}
        aria-describedby={descriptionId}
        aria-checked={indeterminate ? "mixed" : isChecked}
        onChange={event => {
          const next = event.target.checked;
          event.target.indeterminate = indeterminate;
          if (checked === undefined) setUncontrolled(next);
          onCheckedChange?.(next);
        }}
      />
      <label className="ak-choice__label" htmlFor={id}>
        {label}
      </label>
      {description ? (
        <p className="ak-choice__description" id={descriptionId}>
          {description}
        </p>
      ) : null}
    </div>
  );
}

export interface RadioOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
  /** Helper text under the label. */
  description?: string;
}

export interface RadioGroupProps {
  /** Group label (legend). */
  label: string;
  options: RadioOption[];
  /** Selected value. */
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Arrow-key navigation direction. */
  orientation?: "vertical" | "horizontal" | "both";
  disabled?: boolean;
  className?: string;
}

/**
 * RadioGroup. Role `radiogroup` inside fieldset/legend, roving tabindex:
 * only the selected (or first) item is in the tab order; arrows move the selection.
 * Shared mechanism: useRovingTabindex (reused by the accent picker and RolePickerDialog).
 */
export function RadioGroup({
  label,
  options,
  value,
  defaultValue,
  onValueChange,
  orientation = "vertical",
  disabled = false,
  className,
}: RadioGroupProps): React.ReactElement {
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? options.find(option => !option.disabled)?.value ?? "");
  const current = value ?? uncontrolled;
  const selectedIndex = options.findIndex(option => option.value === current && !option.disabled);
  const select = (next: string) => {
    if (value === undefined) setUncontrolled(next);
    onValueChange?.(next);
  };
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const pendingFocus = useRef<number | null>(null);
  const roving = useRovingTabindex({
    count: options.length,
    orientation,
    isDisabled: index => Boolean(options[index]?.disabled) || disabled,
    onActiveIndexChange: index => {
      pendingFocus.current = index;
    },
  });
  // An external selection change (e.g. from props) moves the roving focus along with it.
  useEffect(() => {
    if (selectedIndex >= 0) roving.setActiveIndex(selectedIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIndex]);
  const groupId = useId();

  const classes = ["ak-choice-group", `ak-choice-group--${orientation}`, className ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <fieldset className={classes} disabled={disabled}>
      <legend className="ak-choice-group__legend" id={`${groupId}-legend`}>
        {label}
      </legend>
      <div className="ak-choice-group__items" role="radiogroup" aria-labelledby={`${groupId}-legend`}>
        {options.map((option, index) => {
          const checked = option.value === current;
          const optionId = `${groupId}-${option.value}`;
          return (
            <div className="ak-choice" key={option.value}>
              <ChoiceControl
                id={optionId}
                type="radio"
                name={groupId}
                value={option.value}
                checked={checked}
                disabled={disabled || option.disabled}
                role="radio"
                aria-checked={checked}
                tabIndex={roving.tabIndexFor(index)}
                onChange={() => select(option.value)}
                ref={element => { inputs.current[index] = element; }}
                onFocus={() => roving.setActiveIndex(index)}
                onKeyDown={event => {
                  pendingFocus.current = null;
                  roving.onKeyDown(index)(event);
                  const next = pendingFocus.current;
                  pendingFocus.current = null;
                  if (next !== null) {
                    const option = options[next];
                    if (option && option.value !== current) select(option.value);
                    if (next !== index) inputs.current[next]?.focus();
                  }
                }}
              />
              <label className="ak-choice__label" htmlFor={optionId}>
                {option.label}
              </label>
              {option.description ? (
                <p className="ak-choice__description">{option.description}</p>
              ) : null}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

export interface RadioProps {
  label: ReactNode;
  value: string;
  checked: boolean;
  onChange: (value: string) => void;
  name?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
}

/**
 * Radio. A single toggle (role `radio`, aria-checked).
 * Usually used inside a RadioGroup, which owns the roving tabindex.
 */
export function Radio({
  label,
  value,
  checked,
  onChange,
  name,
  disabled = false,
  className,
  id: idProp,
}: RadioProps): React.ReactElement {
  const generatedId = useId();
  const id = idProp ?? generatedId;
  const classes = ["ak-choice", className ?? ""].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <ChoiceControl
        id={id}
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        role="radio"
        aria-checked={checked}
        onChange={() => onChange(value)}
      />
      <label className="ak-choice__label" htmlFor={id}>
        {label}
      </label>
    </div>
  );
}
