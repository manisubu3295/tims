import brand from "../../../config/brand.json";

/** Name, colours and logo live in config/brand.json, because the name may change. */
export const BRAND = brand;

export function applyBrand() {
  const c = brand.colors;
  const root = document.documentElement.style;
  root.setProperty("--ink", c.ink);
  root.setProperty("--accent", c.accent);
  root.setProperty("--bg", c.background);
  root.setProperty("--surface", c.surface);
  root.setProperty("--border", c.border);
  root.setProperty("--muted", c.muted);
  root.setProperty("--danger", c.danger);
  root.setProperty("--success", c.success);
  root.setProperty("--warning", c.warning);
  document.title = brand.productName;
}
