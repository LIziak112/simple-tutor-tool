import { cn } from "cn";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface FilterSelectOption<TValue extends string = string> {
  readonly value: TValue;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface FilterSelectProps<TValue extends string = string> {
  readonly id?: string | undefined;
  readonly label: string;
  readonly hideLabel?: boolean | undefined;
  readonly value: TValue;
  readonly onValueChange: (next: TValue) => void;
  readonly options: readonly FilterSelectOption<TValue>[];
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly triggerClassName?: string | undefined;
}

export function FilterSelect<TValue extends string = string>({
  id,
  label,
  hideLabel = false,
  value,
  onValueChange,
  options,
  placeholder,
  disabled = false,
  className,
  triggerClassName,
}: FilterSelectProps<TValue>) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground", className)}>
      <label
        {...(id !== undefined ? { htmlFor: id } : {})}
        className={hideLabel ? "sr-only" : undefined}
      >
        {label}
      </label>
      <Select
        value={value}
        onValueChange={(next) => onValueChange(next as TValue)}
        disabled={disabled}
      >
        <SelectTrigger
          {...(id !== undefined ? { id } : {})}
          aria-label={label}
          className={cn("min-w-[140px]", triggerClassName)}
        >
          <SelectValue {...(placeholder !== undefined ? { placeholder } : {})} />
        </SelectTrigger>
        <SelectContent>
          {options.map((opt) => (
            <SelectItem
              key={opt.value === "" ? "__empty__" : opt.value}
              value={opt.value}
              {...(opt.disabled !== undefined ? { disabled: opt.disabled } : {})}
            >
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
