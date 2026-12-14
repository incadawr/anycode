import { useId, useImperativeHandle, useRef } from "react";
import type { InputHTMLAttributes, Ref } from "react";
import { IconButton } from "./IconButton.js";
import { IconClose, IconSearch } from "./icons.js";

export interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "value" | "onChange"> {
  ref?: Ref<HTMLInputElement>;
  clearLabel?: string;
  value: string;
  onValueChange: (value: string) => void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * SearchInput. Search icon on the left, clear button on the right (hit area 24px).
 */
export function SearchInput({
  ref,
  clearLabel = "Clear",
  className,
  value,
  onValueChange,
  label,
  placeholder = "Search…",
  disabled = false,
  ...rest
}: SearchInputProps): React.ReactElement {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => inputRef.current!, []);
  return (
    <div className="ak-search">
      <IconSearch size={14} className="ak-search__icon" />
      <input
        {...rest}
        id={id}
        type="search"
        ref={inputRef}
        className={["ak-control", className].filter(Boolean).join(" ")}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value)}
      />
      {value ? (
        <IconButton
          label={clearLabel}
          disabled={disabled}
          icon={<IconClose size={12} />}
          className="ak-search__clear"
          onClick={() => {
            onValueChange("");
            inputRef.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
