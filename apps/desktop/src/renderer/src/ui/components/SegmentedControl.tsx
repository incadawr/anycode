import { useRef, type ComponentPropsWithRef } from "react";
import { useRovingTabindex } from "./useRovingTabindex.js";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

interface BaseProps<T extends string> {
  options: SegmentedOption<T>[];
  /** Group label. */
  label: string;
  className?: string;
}

export interface SingleSegmentedControlProps<T extends string> extends BaseProps<T> {
  value: T;
  onChange: (value: T) => void;
  multiple?: false;
}

export interface MultiSegmentedControlProps<T extends string> extends BaseProps<T> {
  /** Selected values. */
  value: T[];
  onChange: (value: T[]) => void;
  multiple: true;
}

export type SegmentedControlProps<T extends string> =
  | SingleSegmentedControlProps<T>
  | MultiSegmentedControlProps<T>;

/**
 * SegmentedControl.
 *  - single: role `radiogroup`, each item has aria-checked;
 *  - multi:  button group with aria-pressed (multi-select — "effort", model, etc.).
 */
export function SegmentedControl<T extends string>(
  props: SegmentedControlProps<T>,
): React.ReactElement {
  const { options, label, className } = props;
  const isMulti = props.multiple === true;
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = isMulti ? -1 : options.findIndex(option => option.value === props.value && !option.disabled);
  const roving = useRovingTabindex({
    count: options.length, orientation: "both", activeIndex: selectedIndex,
    isDisabled: index => Boolean(options[index]?.disabled),
    onActiveIndexChange: index => {
      if (!isMulti && options[index]) {
        props.onChange(options[index].value);
        buttons.current[index]?.focus();
      }
    },
  });


  return (
    <SegmentGroup
      className={className}
      role={isMulti ? "group" : "radiogroup"}
      aria-label={label}
    >
      {options.map((option, index) => {
        if (isMulti) {
          const selected = props.value.includes(option.value);
          return (
            <SegmentButton
              key={option.value}
              aria-pressed={selected}
              disabled={option.disabled}
              onClick={() => {
                const next = selected
                  ? props.value.filter((v) => v !== option.value)
                  : [...props.value, option.value];
                props.onChange(next);
              }}
            >
              {option.label}
            </SegmentButton>
          );
        }
        const selected = props.value === option.value;
        return (
          <SegmentButton
            key={option.value}
            role="radio"
            aria-checked={selected}
            ref={element => { buttons.current[index] = element; }}
            tabIndex={roving.tabIndexFor(index)}
            onKeyDown={roving.onKeyDown(index)}
            disabled={option.disabled}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </SegmentButton>
        );
      })}
    </SegmentGroup>
  );
}

/** Controlled segments for actions with individual handlers and tooltips. */
export function SegmentGroup({ className, ...props }: ComponentPropsWithRef<"div">) {
  return <div role="group" {...props} className={["ak-seg", className].filter(Boolean).join(" ")} />;
}

export function SegmentButton({ className, ...props }: ComponentPropsWithRef<"button">) {
  return <button {...props} type="button" className={["ak-seg__item", className].filter(Boolean).join(" ")} />;
}
