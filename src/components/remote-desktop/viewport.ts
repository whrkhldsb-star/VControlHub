import type * as Guacamole from "guacamole-common-js";

import type { RemoteDesktopResolution, RemoteDesktopTouchMode } from "@/components/ssh-terminal-chrome";
import type { KeyAction } from "@/lib/rdp/sticky-modifiers";
import { createTouchGestures, type GestureOutput, type TouchPoint } from "@/lib/rdp/touch-gestures";
import { clampView, panBy as panViewBy, revealPoint, viewTransform, zoomAround, type ViewState } from "@/lib/rdp/view-transform";
import type { attachDesktopKeyboard } from "./keyboard";

/** How far the pointer stays from the edge of a zoomed or half-covered picture, in pixels. */
const POINTER_MARGIN = 28;
/** Quiet time after the last layout change before the desktop is resized. */
const RESIZE_SETTLE_MS = 400;
/**
 * When the desktop size is asked for again after the session opened. guacd
 * replaces a size request that arrives before Windows' display channel is up
 * with the current size, so the first request can be lost; asking again only
 * resizes when the desktop still differs.
 */
const RESIZE_CONFIRM_MS = [2_500, 6_000];
/** Desktop sizes guacd and the bridge accept. */
const MIN_DESKTOP = 200, MAX_DESKTOP = 4096;
/**
 * The last desktop area a visible panel measured. A tab that connects while
 * hidden (a reconnect behind another tab) measures 0 × 0; it starts at this
 * size, which is the area it gets when shown, instead of the bridge default
 * that then needs a resize.
 */
let lastDesktopArea: { width: number; height: number } | null = null;

/**
 * The desktop size for an element's area, or null while it is hidden. The
 * width is a multiple of 4, as guacd rounds the starting width: a request for
 * any other width would resize the desktop by a few pixels right after it
 * opened, and every resize is a moment a session can be lost.
 */
function desktopArea(element: HTMLElement): { width: number; height: number } | null {
  const width = Math.floor(element.clientWidth), height = Math.floor(element.clientHeight);
  if (!width || !height) return null;
  const clamp = (n: number) => Math.max(MIN_DESKTOP, Math.min(MAX_DESKTOP, n));
  return { width: clamp(width) & ~3, height: clamp(height) };
}

/** The fixed desktop size a resolution names, or null for one that follows the panel. */
function fixedDesktop(resolution: RemoteDesktopResolution): { width: number; height: number } | null {
  if (resolution === "auto") return null;
  const [width, height] = resolution.split("x").map(Number);
  return { width: width!, height: height! };
}

export function initialDesktopArea(host: HTMLElement, resolution: RemoteDesktopResolution) {
  const measured = desktopArea(host);
  if (measured) lastDesktopArea = measured;
  return fixedDesktop(resolution) ?? measured ?? lastDesktopArea;
}

export type DesktopViewportOptions = {
  getResolution(): RemoteDesktopResolution;
  getTouchMode(): RemoteDesktopTouchMode;
  setCanPan(canPan: boolean): void;
  onHold(x: number, y: number): void;
};

type ViewportContext = {
  G: typeof Guacamole;
  client: Guacamole.Client;
  display: Guacamole.Display;
  host: HTMLDivElement;
  surface: HTMLDivElement;
  touch: boolean;
  keyboard: ReturnType<typeof attachDesktopKeyboard>;
};

function desktopSizing(
  { host, client, display, keyboard }: ViewportContext,
  getResolution: DesktopViewportOptions["getResolution"],
  applyView: () => void,
  revealPointer: () => void,
) {
  const { softKeyboard } = keyboard;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let confirmTimers: ReturnType<typeof setTimeout>[] = [];
  // Asks for the desktop to match the panel, or the chosen fixed size.
  // guacd only resizes when the size differs, so asking again costs nothing.
  const sendArea = () => {
    // The keyboard covers part of the panel: the desktop keeps the size it had and is asked again once it is gone.
    if (softKeyboard?.isOpen()) return;
    const fixed = fixedDesktop(getResolution());
    const area = fixed ?? desktopArea(host);
    if (!area) return;
    if (!fixed) lastDesktopArea = area;
    client.sendSize(area.width, area.height);
  };
  const applyScaleNow = () => {
    const width = display.getWidth(), height = display.getHeight();
    // A hidden tab measures 0 × 0: keep its scale rather than shrink it to nothing.
    if (!width || !height || !host.clientWidth || !host.clientHeight) return;
    if (softKeyboard?.isOpen()) { applyView(); return; }
    // Fitted both ways: capped at 1, a desktop smaller than the panel (on
    // entering full screen, until Windows takes the new size) stayed in
    // the top-left corner at its own size.
    const scale = Math.min(host.clientWidth / width, host.clientHeight / height);
    // Following the panel, the desktop is the panel's size once Windows has
    // resized it: a few pixels' difference stays pixel for pixel, unblurred.
    display.scale(!fixedDesktop(getResolution()) && scale > 1 && scale < 1.05 ? 1 : scale);
    applyView();
  };
  const resize = () => {
    // A hidden tab measures 0 × 0; it is fitted again when shown.
    if (!host.clientWidth || !host.clientHeight) return;
    applyScaleNow();
    if (softKeyboard?.isOpen()) {
      // What is left of the panel shows the part of the desktop the pointer is in.
      revealPointer();
      return;
    }
    clearTimeout(resizeTimer);
    // Each resize Windows performs is a moment guacd can lose the session
    // (see the bridge), so wait for the layout to settle.
    resizeTimer = setTimeout(sendArea, RESIZE_SETTLE_MS);
  };
  const applyResolution = () => { applyScaleNow(); sendArea(); };

  return {
    resize, applyScaleNow, applyResolution,
    confirmSize() {
      confirmTimers.forEach(clearTimeout);
      confirmTimers = RESIZE_CONFIRM_MS.map(delay => setTimeout(sendArea, delay));
    },
    dispose() {
      clearTimeout(resizeTimer);
      confirmTimers.forEach(clearTimeout);
    },
  };
}

function attachTouchGestures(
  { host, touch }: ViewportContext,
  getTouchMode: DesktopViewportOptions["getTouchMode"],
  gestureOutput: GestureOutput,
) {
  const gestures = createTouchGestures(gestureOutput, () => (getTouchMode() === "touch" ? "direct" : "pointer"));
  // Only fingers that came down on the desktop are its gestures; the keyboard buttons and the pan control are theirs.
  const fingers = (list: TouchList) => {
    const points: TouchPoint[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const finger = list[i]!;
      if (finger.target instanceof Node && host.contains(finger.target)) points.push({ id: finger.identifier, x: finger.clientX, y: finger.clientY });
    }
    return points;
  };
  // Every touch on the desktop is ours: no scrolling, page zoom, long-press menu, focus change (which would
  // lower the keyboard) or emulated mouse events under a finger.
  const touchStep = (step: (points: TouchPoint[]) => void) => (event: TouchEvent) => {
    if (event.cancelable) event.preventDefault();
    step(fingers(event.touches));
  };
  const onTouchStart = touchStep(points => gestures.start(points));
  const onTouchMove = touchStep(points => gestures.move(points));
  const onTouchEnd = touchStep(points => gestures.end(points));
  const onTouchCancel = () => gestures.cancel();
  const noDefault = (event: Event) => event.preventDefault();
  host.addEventListener("touchstart", onTouchStart, { passive: false });
  host.addEventListener("touchmove", onTouchMove, { passive: false });
  host.addEventListener("touchend", onTouchEnd, { passive: false });
  host.addEventListener("touchcancel", onTouchCancel);
  host.addEventListener("gesturestart", noDefault);
  if (touch) host.addEventListener("contextmenu", noDefault);

  return {
    cancel: onTouchCancel,
    dispose() {
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchCancel);
      host.removeEventListener("gesturestart", noDefault);
      host.removeEventListener("contextmenu", noDefault);
      gestures.dispose();
    },
  };
}

export function attachDesktopViewport(
  context: ViewportContext,
  { getResolution, getTouchMode, setCanPan, onHold }: DesktopViewportOptions,
) {
  const { G, client, display, host, surface, touch, keyboard } = context;
  const displayElement = display.getElement();
  const mouse = new G.Mouse(displayElement);
  const { flushShift, mods, applyActions, softKeyboard } = keyboard;

  // Where the picture sits in the panel: fitted, zoomed (pinch) or moved (the pan control, a pointer pushed
  // against the edge, the on-screen keyboard covering half of it). See lib/rdp/view-transform.
  let view: ViewState = { zoom: 1, x: 0, y: 0 };
  let transformed = false;
  let panning = false;
  const hostSize = () => ({ width: host.clientWidth, height: host.clientHeight });
  const pictureSize = () => ({ width: surface.offsetWidth, height: surface.offsetHeight });
  const applyView = () => {
    // A hidden tab measures 0 × 0: the view is kept until it is shown again.
    if (!host.clientWidth || !host.clientHeight || !surface.offsetWidth || !surface.offsetHeight) return;
    const viewport = hostSize(), picture = pictureSize();
    view = clampView(view, picture, viewport);
    // The centring margins already put an unzoomed picture that fits in the middle of the panel.
    const transform = viewTransform(view, Math.max(0, (viewport.width - picture.width) / 2), Math.max(0, (viewport.height - picture.height) / 2));
    surface.style.transformOrigin = "0 0";
    surface.style.transform = transform;
    transformed = transform !== "";
    panning = view.zoom > 1 || picture.width > viewport.width + 1 || picture.height > viewport.height + 1;
    setCanPan(panning);
  };

  // The remote pointer, in the desktop's own pixels, and which of its buttons are down.
  const pointer = { x: 0, y: 0, left: false, right: false };
  const sendPointer = (wheel?: "up" | "down") => {
    client.sendMouseState(new G.Mouse.State(pointer.x, pointer.y, pointer.left, false, pointer.right, wheel === "up", wheel === "down"), false);
  };
  const mouseEvents = ["mousedown", "mouseup", "mousemove"];
  // Where the mouse is on screen: Guacamole reports it against the element's layout box, which a
  // zoomed or moved picture no longer matches (see sendMouse). Seen before Guacamole sees it.
  const mouseAt = { x: 0, y: 0 };
  const recordMouse = (event: MouseEvent) => { mouseAt.x = event.clientX; mouseAt.y = event.clientY; };
  for (const type of mouseEvents) document.addEventListener(type, recordMouse as EventListener, true);
  const sendMouse = (event: Guacamole.Event) => {
    if (!(event instanceof G.Mouse.Event)) return;
    const { left, middle, right, up, down } = event.state;
    // Shift+click and Shift+wheel need the Shift press; a mere move does not.
    if (left || middle || right || up || down) flushShift();
    if (transformed) {
      // Guacamole measures from the element's layout offset, which the CSS transform of a zoomed or moved picture
      // does not follow: a mouse on a tablet whose picture was pinched wider would point somewhere else.
      const rect = displayElement.getBoundingClientRect();
      const factor = rect.width / (display.getWidth() || 1);
      if (!(factor > 0)) return;
      const zoomedState = Object.assign(Object.create(Object.getPrototypeOf(event.state)) as typeof event.state, event.state);
      zoomedState.x = Math.min(Math.max(0, (mouseAt.x - rect.left) / factor), Math.max(0, display.getWidth() - 1));
      zoomedState.y = Math.min(Math.max(0, (mouseAt.y - rect.top) / factor), Math.max(0, display.getHeight() - 1));
      pointer.x = zoomedState.x;
      pointer.y = zoomedState.y;
      pointer.left = zoomedState.left;
      pointer.right = zoomedState.right;
      client.sendMouseState(zoomedState, false);
      return;
    }
    // An off-pixel centred desktop reports -1 at its edge (Chromium, WebKit);
    // keep the pointer on the desktop instead of sending what the gateway refuses.
    const scale = display.getScale();
    if (!(scale > 0)) return;
    const clamp = (value: number, size: number) => Math.min(Math.max(0, value), Math.max(0, size * scale - 1));
    // A copy: event.state is the mouse's own running state.
    const state = Object.assign(Object.create(Object.getPrototypeOf(event.state)) as typeof event.state, event.state);
    state.x = clamp(state.x, display.getWidth());
    state.y = clamp(state.y, display.getHeight());
    // A finger that moves the pointer next starts from where the mouse left it.
    pointer.x = state.x / scale;
    pointer.y = state.y / scale;
    pointer.left = state.left;
    pointer.right = state.right;
    client.sendMouseState(state, true);
  };
  mouse.onEach(mouseEvents, sendMouse);
  // A touchpad needs a pointer to look at; a mouse or a finger already shows where it is.
  const applyTouchMode = () => display.showCursor(touch && getTouchMode() === "touchpad");
  applyTouchMode();

  // A finger drives the remote mouse as Microsoft's Remote Desktop app does (see lib/rdp/touch-gestures).
  const revealPointer = () => {
    if (!panning) return;
    const scale = display.getScale();
    const next = revealPoint(view, pointer.x * scale, pointer.y * scale, POINTER_MARGIN, pictureSize(), hostSize());
    if (next !== view) { view = next; applyView(); }
  };
  const sizing = desktopSizing(context, getResolution, applyView, revealPointer);
  const movePointer = (x: number, y: number, reveal: boolean) => {
    const width = display.getWidth(), height = display.getHeight();
    if (!width || !height) return;
    pointer.x = Math.min(Math.max(0, x), width - 1);
    pointer.y = Math.min(Math.max(0, y), height - 1);
    sendPointer();
    if (reveal) revealPointer();
  };
  /** Desktop pixels per screen pixel: the picture may be scaled down to the panel or zoomed in on. */
  const desktopPerScreen = () => {
    const width = displayElement.getBoundingClientRect().width;
    return width > 0 && display.getWidth() ? display.getWidth() / width : 0;
  };
  let afterClick: KeyAction[] = [];
  const gestureOutput: GestureOutput = {
    pointerMoveBy(dx, dy) {
      const k = desktopPerScreen();
      if (k) movePointer(pointer.x + dx * k, pointer.y + dy * k, true);
    },
    pointerMoveTo(x, y) {
      const k = desktopPerScreen();
      if (!k) return;
      const rect = displayElement.getBoundingClientRect();
      movePointer((x - rect.left) * k, (y - rect.top) * k, false);
    },
    button(which, pressed) {
      if (pressed) {
        flushShift();
        // Ctrl-click and the like: a modifier armed among the extra keys goes down with the click.
        const wrapped = mods.wrap();
        applyActions(wrapped.before);
        afterClick = wrapped.after;
        // A hardware keyboard types into the desktop, unless the on-screen keyboard has the focus.
        if (!softKeyboard?.isOpen() && document.activeElement !== surface) surface.focus({ preventScroll: true });
      }
      pointer[which] = pressed;
      sendPointer();
      if (!pressed && !pointer.left && !pointer.right && afterClick.length > 0) { applyActions(afterClick); afterClick = []; }
    },
    wheel(notches) {
      flushShift();
      for (let i = 0; i < Math.abs(notches); i += 1) { sendPointer(notches > 0 ? "down" : "up"); sendPointer(); }
    },
    zoomBy(factor, x, y) {
      const box = host.getBoundingClientRect();
      view = zoomAround(view, factor, x - box.left, y - box.top, pictureSize(), hostSize());
      applyView();
    },
    panBy(dx, dy) {
      view = panViewBy(view, dx, dy, pictureSize(), hostSize());
      applyView();
    },
    holdRegistered(x, y) {
      const box = host.getBoundingClientRect();
      onHold(x - box.left, y - box.top);
      navigator.vibrate?.(12);
    },
  };
  const gestures = attachTouchGestures(context, getTouchMode, gestureOutput);

  // The pointer starts in the middle of the desktop, where a thumb finds it — once the desktop has
  // a size (it arrives just after the session opens).
  let pointerCentered = false;
  const centerPointer = () => {
    if (pointerCentered || !touch || !display.getWidth() || !display.getHeight()) return;
    pointerCentered = true;
    pointer.x = display.getWidth() / 2;
    pointer.y = display.getHeight() / 2;
    if (getTouchMode() === "touchpad") sendPointer();
  };
  const observer = new ResizeObserver(sizing.resize);
  observer.observe(host);
  display.onresize = () => {
    sizing.applyScaleNow();
    centerPointer();
    // The desktop may have become smaller than where the pointer was.
    pointer.x = Math.min(pointer.x, Math.max(0, display.getWidth() - 1));
    pointer.y = Math.min(pointer.y, Math.max(0, display.getHeight() - 1));
  };

  return {
    applyResolution: sizing.applyResolution, applyTouchMode, resize: sizing.resize, centerPointer,
    panView: gestureOutput.panBy,
    cancelTouch: gestures.cancel,
    reset() {
      mouse.reset();
      gestures.cancel();
    },
    confirmSize: sizing.confirmSize,
    dispose() {
      mouse.offEach(mouseEvents, sendMouse);
      for (const type of mouseEvents) document.removeEventListener(type, recordMouse as EventListener, true);
      observer.disconnect();
      sizing.dispose();
      display.onresize = null;
      gestures.dispose();
      setCanPan(false);
    },
  };
}
