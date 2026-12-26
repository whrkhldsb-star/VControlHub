import { cn } from "@/lib/ui/cn";
import { X } from "@/components/icons";
import { UI_INPUT, UI_LABEL, type Tone } from "@/lib/ui/classes";
import { browserT, pageLocale } from "@/lib/i18n/browser-translations";
import { Children, cloneElement, isValidElement, Fragment } from "react";
import type {
  ButtonHTMLAttributes,
  Ref,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
} from "react";

export { SegmentedControl, SegmentedTabs, TabNav, tabItemClass, type SegmentedOption, type SegmentedTabItem } from "./ui/segmented-controls";

/** A tag's border and text; its tint is the [data-tone] background of globals.css. */
const TONE_STYLES: Record<Tone, string> = {
  accent: "border-[var(--accent-border)] text-[var(--accent)]",
  info: "border-[var(--info-border)] text-[var(--info)]",
  success: "border-[var(--success-border)] text-[var(--success)]",
  warning: "border-[var(--warning-border)] text-[var(--warning)]",
  danger: "border-[var(--danger-border)] text-[var(--danger)]",
  neutral: "border-[var(--border)] text-[var(--text-muted)]",
};

export function Badge({
  tone = "neutral",
  children,
  className,
  ...rest
}: {
  tone?: Tone;
  children: ReactNode;
} & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs font-medium leading-4",
        TONE_STYLES[tone],
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

export function Spinner({
  size = "md",
  className,
  label,
}: {
  size?: "sm" | "md" | "lg";
  className?: string;
  /**
   * Accessible name — required so no English default can leak into the zh
   * locale; call sites pass their localized loading string.
   */
  label: string;
}) {
  const sizeClass = { sm: "h-4 w-4 border-2", md: "h-6 w-6 border-2", lg: "h-8 w-8 border-3" }[size];
  return (
    <span
      className={`inline-block animate-spin rounded-full border-current border-t-transparent text-[var(--accent)] ${sizeClass} ${className ?? ""}`}
      role="status"
      aria-label={label}
    />
  );
}

/**
 * Inline loading indicator — Spinner + localized label in a centered row.
 * Use for client-side secondary loads (filter/refresh/dialog refetch) so
 * inline loading reads consistently instead of bare text / animate-pulse /
 * an EmptyState standing in for a spinner.
 */
export function InlineLoading({
  label,
  size = "sm",
  className,
}: {
  label: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-center gap-2 text-sm text-[var(--text-muted)]", className)}>
      <Spinner size={size} label={label} />
      <span aria-hidden>{label}</span>
    </div>
  );
}

export function ProgressBar({
  value,
  label,
  max = 100,
  tone = "accent",
  height = "md",
  className,
}: {
  value: number;
  label?: string;
  max?: number;
  tone?: Tone;
  height?: "sm" | "md";
  className?: string;
}) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeValue = Number.isFinite(value) ? Math.min(safeMax, Math.max(0, value)) : 0;
  const percentage = (safeValue / safeMax) * 100;
  const color = {
    accent: "var(--accent)",
    info: "var(--info)",
    success: "var(--success)",
    warning: "var(--warning)",
    danger: "var(--danger)",
    neutral: "var(--text-muted)",
  }[tone];
  return (
    <div
      className={`${height === "sm" ? "h-1" : "h-1.5"} w-full overflow-hidden rounded-full bg-[var(--surface-elevated)] ${className ?? ""}`}
      role="progressbar"
      aria-label={label}
      aria-valuenow={safeValue}
      aria-valuemin={0}
      aria-valuemax={safeMax}
    >
      <div
        className="h-full rounded-full transition-[width] duration-300 ease-out"
        style={{ width: `${percentage}%`, backgroundColor: color }}
      />
    </div>
  );
}

export function Input({
  className,
  hasError,
  ...rest
}: {
  hasError?: boolean;
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      data-input
      data-error={hasError ? "true" : undefined}
      className={`${UI_INPUT} ${hasError ? "border-[var(--danger)]" : ""} ${className ?? ""}`}
      {...rest}
    />
  );
}



export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
  className,
  ...rest
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "role" | "onClick" | "aria-checked" | "aria-label" | "children">) {
  return (
    <button
      {...rest}
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? "bg-[var(--color-action)]" : "bg-[var(--border-strong)]"
      } ${className ?? ""}`}
    >
      <span
        aria-hidden
        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-[0_1px_2px_#0000004d] transition-transform duration-150 ${
          checked ? "translate-x-4" : ""
        }`}
      />
    </button>
  );
}

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  lead,
  mark,
  actions,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  /** Beside the label but not part of its name: a small risk or state icon with an accessible name of its own. */
  mark?: ReactNode;
  /** Before the label: the field itself when it is a switch, which then needs no children. */
  lead?: ReactNode;
  /** At the end of the label row: a reset, a link to where the value comes from. */
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const descriptionId = htmlFor && (error ? `${htmlFor}-error` : hint ? `${htmlFor}-hint` : undefined);
  const associate = (nodes: ReactNode): ReactNode => Children.map(nodes, (child) => {
    if (!isValidElement<{ id?: string; children?: ReactNode; "aria-describedby"?: string; "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling" }>(child)) return child;
    if (htmlFor && child.props.id === htmlFor) {
      return cloneElement(child, {
        "aria-describedby": [child.props["aria-describedby"], descriptionId].filter(Boolean).join(" ") || undefined,
        "aria-invalid": error ? true : child.props["aria-invalid"],
      });
    }
    if ((typeof child.type === "string" || child.type === Fragment) && child.props.children) {
      return cloneElement(child, { children: associate(child.props.children) });
    }
    return child;
  });
  return (
    <div
      data-form-field
      className={`min-w-0 space-y-1.5 ${className ?? ""}`}
    >
      <div className="flex items-center gap-2">
        {lead}
        <label htmlFor={htmlFor} className={UI_LABEL}>
          {label}
        </label>
        {mark}
        {actions ? <div className="ml-auto flex shrink-0 items-center gap-1.5">{actions}</div> : null}
      </div>
      {associate(children)}
      {error ? <p id={htmlFor ? `${htmlFor}-error` : undefined} role="alert" className="text-xs text-[var(--danger)]">{error}</p> : null}
      {!error && hint ? <p id={htmlFor ? `${htmlFor}-hint` : undefined} className="text-xs leading-5 text-[var(--text-muted)]">{hint}</p> : null}
    </div>
  );
}

/** A notice is never in the accent: that is the colour of commands and links. */
type NoticeTone = Exclude<Tone, "accent">;

const NOTICE_STYLES: Record<NoticeTone, string> = {
  info: "border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info)]",
  success: "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]",
  warning: "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)]",
  danger: "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]",
  neutral: "border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
};

export function Notice({
  tone = "info", title, children, action, onDismiss, dismissLabel, compact = false, className, ...rest
}: {
  tone?: NoticeTone;
  title?: ReactNode;
  children?: ReactNode;
  action?: { label: ReactNode; onClick: () => void; disabled?: boolean };
  onDismiss?: () => void;
  /** Accessible name of the dismiss button — required when onDismiss is set. */
  dismissLabel?: string;
  compact?: boolean;
  className?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "title" | "children" | "className">) {
  return (
    <div role={tone === "danger" ? "alert" : "status"} data-notice-tone={tone} className={cn("flex items-start justify-between gap-3 rounded-lg border", compact ? "px-3 py-2 text-xs" : "px-3.5 py-2.5 text-[13.5px]", NOTICE_STYLES[tone], className)} {...rest}>
      <div className="min-w-0 flex-1">
        {title ? <div className="font-semibold text-current">{title}</div> : null}
        {children ? <div className={cn("leading-5", title ? "mt-0.5 text-[var(--text-secondary)]" : undefined)}>{children}</div> : null}
      </div>
      {action || onDismiss ? <div className="flex shrink-0 items-center gap-2">
        {action ? <button type="button" onClick={action.onClick} disabled={action.disabled} className="font-semibold underline underline-offset-2 disabled:opacity-50">{action.label}</button> : null}
        {onDismiss ? <IconButton label={dismissLabel ?? browserT("common.close", pageLocale())} onClick={onDismiss} className="h-7 w-7"><X size={14} aria-hidden /></IconButton> : null}
      </div> : null}
    </div>
  );
}

export function FormGrid({ children, columns = 2, className }: { children: ReactNode; columns?: 1 | 2 | 3; className?: string }) {
  const columnsClass = columns === 1 ? "grid-cols-1" : columns === 3 ? "md:grid-cols-3" : "md:grid-cols-2";
  return <div data-form-grid className={cn("grid gap-4", columnsClass, className)}>{children}</div>;
}

export function CheckboxField({ label, hint, className, variant = "plain", ...inputProps }: { label: ReactNode; hint?: ReactNode; className?: string; /** "tile" draws a selectable tile that highlights while checked. */ variant?: "plain" | "tile" } & Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const accessibleLabel = inputProps["aria-label"] ?? (typeof label === "string" ? label : undefined);
  const tile = variant === "tile";
  return <label
    data-tile={tile ? "" : undefined}
    data-selected={tile && inputProps.checked ? "" : undefined}
    className={cn("flex items-start gap-3 text-sm text-[var(--text-secondary)]", tile && "cursor-pointer px-3 py-2 transition", className)}
  >
    <input type="checkbox" aria-label={accessibleLabel} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]" {...inputProps} />
    <span className="min-w-0"><span className="block font-medium text-[var(--text-primary)]">{label}</span>{hint ? <span className="mt-0.5 block text-xs leading-5 text-[var(--text-muted)]">{hint}</span> : null}</span>
  </label>;
}

export function IconButton({ label, tone = "neutral", children, className, ...rest }: { label: string; tone?: "neutral" | "danger" | "accent"; children: ReactNode; ref?: Ref<HTMLButtonElement> } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label">) {
  const toneClass = tone === "danger" ? "text-[var(--danger)] hover:bg-[var(--danger-bg)]" : tone === "accent" ? "text-[var(--accent)] hover:bg-[var(--accent-bg)]" : "text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]";
  return <button type="button" aria-label={label} title={label} className={cn("inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50", toneClass, className)} {...rest}>{children}</button>;
}

export type ChipTone = "accent" | "warning" | "danger" | "success";

/**
 * Chip — a filter pill, a multi-select toggle or a suggestion. Pass
 * `selected` to make it a toggle (aria-pressed); leave it out for a plain
 * chip. The look is the [data-chip] rule in globals.css.
 *
 *   <Chip selected={tag === active} onClick={() => setActive(tag)}>{tag}</Chip>
 */
export function Chip({
  selected,
  tone = "accent",
  size = "sm",
  dashed = false,
  icon,
  children,
  className,
  type = "button",
  ...rest
}: {
  selected?: boolean;
  tone?: ChipTone;
  size?: "sm" | "md";
  /** Dashed outline for "add" chips. */
  dashed?: boolean;
  icon?: ReactNode;
  children?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-pressed">) {
  return (
    <button
      type={type}
      data-chip=""
      data-size={size === "sm" ? undefined : size}
      data-chip-tone={tone === "accent" ? undefined : tone}
      data-dashed={dashed ? "" : undefined}
      aria-pressed={selected}
      className={cn(className)}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
}
