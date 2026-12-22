"use client";

/**
 * Menu — a button that opens a short list of actions or links.
 *
 *   <Menu label="更多" trigger="更多" align="end">
 *     <MenuItem href="/files/search" description="跨节点搜索文件">搜索</MenuItem>
 *     <MenuItem icon={<IconPencil />} onSelect={rename}>重命名</MenuItem>
 *     <MenuSeparator />
 *     <MenuItem danger onSelect={remove}>删除</MenuItem>
 *   </Menu>
 *
 * Outside click and Escape close it (focus returns to the trigger), arrow
 * keys / Home / End move between items, and choosing an item closes it.
 * The look lives in globals.css (`[data-popover]`, `[data-menu-item]`), so
 * menus, the account menu and the notification panel stay identical.
 */
import Link from "next/link";
import { createPortal } from "react-dom";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type RefObject,
} from "react";

import { openLayer } from "@/lib/a11y/layers";
import { cn } from "@/lib/ui/cn";
import { ActionButton, type ActionButtonVariant, type ButtonSize } from "../action-button";
import { Check } from "../icons";
import { IconChevronDown } from "../nav-icons";

/**
 * Close a floating panel on outside pointer-down or Escape. Clicks inside a
 * modal opened from the panel (rendered in a body portal) do not count as
 * outside, and Escape is left to that modal. A modal the panel was opened in
 * lies beneath it: a click elsewhere in it closes the panel, and Escape closes
 * the panel first.
 */
export function useDismiss({
	open,
	onDismiss,
	refs,
}: {
	open: boolean;
	onDismiss: (reason: "outside" | "escape") => void;
	refs: Array<RefObject<HTMLElement | null>>;
}) {
	const latest = useRef({ onDismiss, refs });
	useEffect(() => {
		latest.current = { onDismiss, refs };
	});

	useEffect(() => {
		if (!open) return;
		const layer = openLayer();
		const beneath = new Set(document.querySelectorAll("[data-modal-overlay]"));
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			const modal = target instanceof Element ? target.closest("[data-modal-overlay]") : null;
			if (modal && !beneath.has(modal)) return;
			if (latest.current.refs.some((ref) => ref.current?.contains(target))) return;
			latest.current.onDismiss("outside");
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !layer.isTop()) return;
			// Handled: the page's own Escape (leave full screen, drop a selection) waits for the next press.
			event.preventDefault();
			latest.current.onDismiss("escape");
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
			layer.close();
		};
	}, [open]);
}

const MenuContext = createContext<{ close: () => void } | null>(null);

function menuItems(panel: HTMLElement | null) {
	return panel
		? Array.from(panel.querySelectorAll<HTMLElement>('[data-menu-item]:not([aria-disabled="true"])'))
		: [];
}

export function Menu({
	label,
	trigger,
	children,
	align = "start",
	variant = "secondary",
	size = "sm",
	caret = true,
	square = false,
	className,
	panelClassName,
}: {
	/** Accessible name of the menu (and of an icon-only trigger). */
	label: string;
	/** Trigger content: text and/or an icon. */
	trigger: ReactNode;
	children: ReactNode;
	/** Which edge of the trigger the panel lines up with. */
	align?: "start" | "end";
	variant?: ActionButtonVariant;
	size?: ButtonSize;
	caret?: boolean;
	/** An icon-only trigger of the control's height (the label names it). */
	square?: boolean;
	className?: string;
	/** Width and other layout overrides for the panel. */
	panelClassName?: string;
}) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const menuId = useId();

	const close = useCallback((restoreFocus = false) => {
		setOpen(false);
		if (restoreFocus) triggerRef.current?.focus();
	}, []);

	useDismiss({ open, refs: [rootRef], onDismiss: (reason) => close(reason === "escape") });

	useEffect(() => {
		if (open) menuItems(panelRef.current)[0]?.focus();
	}, [open]);

	const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const items = menuItems(panelRef.current);
		if (items.length === 0) return;
		const index = items.indexOf(document.activeElement as HTMLElement);
		const focusAt = (next: number) => items[(next + items.length) % items.length]?.focus();
		if (event.key === "ArrowDown") focusAt(index + 1);
		else if (event.key === "ArrowUp") focusAt(index - 1);
		else if (event.key === "Home") focusAt(0);
		else if (event.key === "End") focusAt(items.length - 1);
		else if (event.key === "Tab") {
			setOpen(false);
			return;
		} else return;
		event.preventDefault();
	};

	return (
		<div ref={rootRef} className={cn("relative inline-flex", className)}>
			<ActionButton
				ref={triggerRef}
				variant={variant}
				size={size}
				square={square}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-controls={open ? menuId : undefined}
				aria-label={typeof trigger === "string" ? undefined : label}
				onClick={() => setOpen((value) => !value)}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown" && !open) {
						event.preventDefault();
						setOpen(true);
					}
				}}
				iconRight={caret ? <IconChevronDown size={14} className={cn("transition-transform", open && "rotate-180")} /> : undefined}
			>
				{trigger}
			</ActionButton>
			{open ? (
				<div
					ref={panelRef}
					id={menuId}
					role="menu"
					aria-label={label}
					data-popover
					onKeyDown={onPanelKeyDown}
					className={cn("absolute top-full mt-1.5", align === "end" ? "right-0" : "left-0", panelClassName)}
				>
					<MenuContext.Provider value={{ close: () => close(true) }}>{children}</MenuContext.Provider>
				</div>
			) : null}
		</div>
	);
}

/** Where an anchored menu opens: under an element, or at a pointer position. */
export type MenuAnchor = HTMLElement | { x: number; y: number };

const VIEWPORT_MARGIN = 8;

/** The lowest point a menu may reach: the phone's tab bar covers the foot of the screen, so its top counts as the edge. */
function usableBottom() {
	const tabBar = document.querySelector("[data-mobile-nav]")?.getBoundingClientRect();
	// A hidden bar (wide screens) measures zero.
	return tabBar && tabBar.height > 0 ? Math.min(window.innerHeight, tabBar.top) : window.innerHeight;
}

/**
 * A menu opened by code rather than by its own trigger: a context menu at the
 * pointer, or the actions of a row's "more" button. It renders in a body
 * portal with fixed positioning, so a scrolling or clipped container never
 * cuts it off, and it flips above or left when the viewport (above the
 * phone's tab bar) is short. Items
 * are the same `MenuItem`s as `Menu`; choosing one, Escape, an outside
 * click, scrolling the anchor away or resizing closes it.
 */
export function AnchoredMenu({
	anchor,
	onClose,
	label,
	children,
	panelClassName,
}: {
	/** The menu is open while an anchor is set. */
	anchor: MenuAnchor | null;
	/** `restoreFocus` is true when focus should return to the trigger. */
	onClose: (restoreFocus: boolean) => void;
	label: string;
	children: ReactNode;
	panelClassName?: string;
}) {
	const panelRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLElement | null>(null);
	const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
	const open = anchor !== null;
	useLayoutEffect(() => {
		triggerRef.current = anchor instanceof HTMLElement ? anchor : null;
	}, [anchor]);

	const close = useCallback((restoreFocus: boolean) => {
		onClose(restoreFocus);
		if (restoreFocus) triggerRef.current?.focus();
	}, [onClose]);

	useDismiss({ open, refs: [panelRef, triggerRef], onDismiss: (reason) => close(reason === "escape") });

	useLayoutEffect(() => {
		if (!anchor || !panelRef.current) {
			setPosition(null);
			return;
		}
		const panel = panelRef.current.getBoundingClientRect();
		const box = anchor instanceof HTMLElement
			? anchor.getBoundingClientRect()
			: { top: anchor.y, bottom: anchor.y, left: anchor.x, right: anchor.x };
		const fitsBelow = box.bottom + 4 + panel.height <= usableBottom() - VIEWPORT_MARGIN;
		const top = fitsBelow
			? box.bottom + 4
			: Math.max(VIEWPORT_MARGIN, box.top - 4 - panel.height);
		// Buttons line the menu up with their right edge; a pointer opens to its right.
		const preferredLeft = anchor instanceof HTMLElement ? box.right - panel.width : box.left;
		const left = Math.min(
			Math.max(VIEWPORT_MARGIN, preferredLeft),
			window.innerWidth - VIEWPORT_MARGIN - panel.width,
		);
		setPosition({ top, left: Math.max(VIEWPORT_MARGIN, left) });
	}, [anchor]);

	// The panel stays hidden until it is placed, and a hidden element cannot take focus: the first item gets it
	// once the panel shows, so the arrow keys work as soon as the menu opens.
	const placed = position !== null;
	useEffect(() => {
		if (placed) menuItems(panelRef.current)[0]?.focus({ preventScroll: true });
	}, [placed]);

	useEffect(() => {
		if (!anchor) return;
		const button = anchor instanceof HTMLElement ? anchor : null;
		const origin = button?.getBoundingClientRect();
		const dismiss = () => close(false);
		window.addEventListener("resize", dismiss);
		const onScroll = (event: Event) => {
			if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
			// A scroll queued before the click can arrive after the menu opens.
			// Keep it if the button is still where we positioned the panel.
			if (button?.isConnected && origin) {
				const current = button.getBoundingClientRect();
				if (current.top === origin.top && current.left === origin.left) return;
			}
			dismiss();
		};
		window.addEventListener("scroll", onScroll, true);
		return () => {
			window.removeEventListener("resize", dismiss);
			window.removeEventListener("scroll", onScroll, true);
		};
	}, [anchor, close]);

	if (!open || typeof document === "undefined") return null;
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const items = menuItems(panelRef.current);
		if (items.length === 0) return;
		const index = items.indexOf(document.activeElement as HTMLElement);
		const focusAt = (next: number) => items[(next + items.length) % items.length]?.focus();
		if (event.key === "ArrowDown") focusAt(index + 1);
		else if (event.key === "ArrowUp") focusAt(index - 1);
		else if (event.key === "Home") focusAt(0);
		else if (event.key === "End") focusAt(items.length - 1);
		else if (event.key === "Tab") {
			close(false);
			return;
		} else return;
		event.preventDefault();
	};
	return createPortal(
		<div
			ref={panelRef}
			role="menu"
			aria-label={label}
			data-popover
			onKeyDown={onKeyDown}
			onContextMenu={(event) => event.preventDefault()}
			style={{
				position: "fixed",
				top: position?.top ?? 0,
				left: position?.left ?? 0,
				visibility: position ? "visible" : "hidden",
				maxHeight: `calc(100dvh - ${VIEWPORT_MARGIN * 2}px)`,
				// A menu opened from inside a dialog (a server's details) must stand above that dialog, not behind it.
				zIndex: anchor instanceof HTMLElement && anchor.closest("[data-modal-panel]") ? "calc(var(--z-modal) + 1)" : undefined,
			}}
			className={cn("overflow-y-auto", panelClassName)}
		>
			<MenuContext.Provider value={{ close: () => close(true) }}>{children}</MenuContext.Provider>
		</div>,
		document.body,
	);
}

type MenuItemProps = {
	children: ReactNode;
	icon?: ReactNode;
	/** Second line of muted helper text. */
	description?: ReactNode;
	/** Right-aligned hint such as a keyboard shortcut. */
	hint?: ReactNode;
	/** One of several choices (a sort key, a direction): announced as checked or not, and marked when it is. */
	checked?: boolean;
	danger?: boolean;
	disabled?: boolean;
	className?: string;
} & ({ href: string; download?: boolean; onSelect?: () => void } | { href?: undefined; download?: never; onSelect: () => void });

export function MenuItem({ children, icon, description, hint, checked, danger, disabled, className, href, download, onSelect }: MenuItemProps) {
	const menu = useContext(MenuContext);
	const content = (
		<>
			{icon}
			<span className="min-w-0 flex-1">
				<span className={cn("block truncate", description ? "font-medium text-[var(--text-primary)]" : undefined)}>{children}</span>
				{description ? <span data-menu-description className="block">{description}</span> : null}
			</span>
			{hint ? <span className="ml-auto shrink-0 text-xs text-[var(--text-muted)]">{hint}</span> : null}
			{checked ? <Check size={14} className="ml-auto shrink-0 text-[var(--accent)]" aria-hidden /> : null}
		</>
	);
	const shared = {
		role: checked === undefined ? ("menuitem" as const) : ("menuitemradio" as const),
		"aria-checked": checked,
		"data-menu-item": "",
		"data-danger": danger ? "" : undefined,
		"aria-disabled": disabled || undefined,
		tabIndex: -1,
		className,
	};
	if (href !== undefined) {
		if (download) return <a href={href} download {...shared} onClick={() => { onSelect?.(); menu?.close(); }}>{content}</a>;
		return (
			<Link
				href={href}
				{...shared}
				onClick={() => {
					onSelect?.();
					menu?.close();
				}}
			>
				{content}
			</Link>
		);
	}
	return (
		<button
			type="button"
			{...shared}
			disabled={disabled}
			onClick={() => {
				onSelect?.();
				menu?.close();
			}}
		>
			{content}
		</button>
	);
}

export function MenuSeparator() {
	return <div role="separator" data-menu-separator />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
	return <div data-menu-label>{children}</div>;
}
