/**
 * What stands open over the page, oldest first: dialogs, and the menus and popovers opened over or from them. The
 * Escape key closes one thing, the last of these: a menu opened in a dialog closes before the dialog does.
 */
const layers: symbol[] = [];

export type OpenLayer = { isTop(): boolean; close(): void };

export function openLayer(): OpenLayer {
  const id = Symbol("layer");
  layers.push(id);
  return {
    isTop: () => layers.at(-1) === id,
    close: () => {
      const index = layers.indexOf(id);
      if (index >= 0) layers.splice(index, 1);
    },
  };
}
