// Small shared UI parts, following Kinet's SelectControl and HoverTooltip.

const CHECK = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>';
const CHEVRON = '<svg class="ui-icon select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>';

/**
 * Dropdown. `options` is [{ value, label }]; `format(value)` gives the
 * trigger text (defaults to the option's label). `disabledReason(value)`
 * returns why an option can't be picked right now (it shows greyed out with
 * that reason), or nothing. Returns { set(value), refresh() }.
 */
export function createSelect(root, { label, options, value, onChange, format, disabledReason = () => "" }) {
  let current = value;
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "select-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  if (label) trigger.setAttribute("aria-labelledby", label);
  trigger.innerHTML = `<span class="select-value"></span>${CHEVRON}`;

  const menu = document.createElement("div");
  menu.className = "select-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  root.append(trigger);
  document.body.append(menu);

  let active = 0;
  const render = () => {
    const opt = options.find((o) => o.value === current);
    trigger.firstElementChild.textContent = format ? format(current) : opt?.label ?? String(current);
  };
  const buildMenu = () => {
    menu.replaceChildren(
      ...options.map((o, i) => {
        const el = document.createElement("div");
        el.className = "select-option";
        el.setAttribute("role", "option");
        el.setAttribute("aria-selected", String(o.value === current));
        el.classList.toggle("is-active", i === active);
        const reason = disabledReason(o.value);
        el.innerHTML = `<span></span>${o.value === current ? CHECK : reason ? '<small class="select-option-note"></small>' : ""}`;
        el.firstChild.textContent = o.label;
        if (reason) {
          el.setAttribute("aria-disabled", "true");
          el.classList.add("is-disabled");
          if (o.value !== current) el.lastChild.textContent = reason;
          return el;
        }
        el.addEventListener("pointerenter", () => setActive(i));
        el.addEventListener("click", () => choose(o.value));
        return el;
      }),
    );
  };
  // Moves the highlight, stepping over options that can't be picked.
  const setActive = (i, step = 1) => {
    const n = options.length;
    let k = (i + n) % n;
    for (let tries = 0; tries < n && disabledReason(options[k].value); tries++) k = (k + step + n) % n;
    active = k;
    [...menu.children].forEach((el, j) => el.classList.toggle("is-active", j === active));
    menu.children[active]?.scrollIntoView({ block: "nearest" });
  };
  const place = () => {
    const r = trigger.getBoundingClientRect();
    menu.style.minWidth = `${r.width}px`;
    menu.style.left = `${r.left}px`;
    const below = window.innerHeight - r.bottom;
    const h = Math.min(menu.scrollHeight, 320);
    menu.style.maxHeight = "320px";
    menu.style.top = below > h + 8 || below > r.top ? `${r.bottom + 4}px` : `${r.top - h - 4}px`;
  };
  const open = () => {
    active = Math.max(0, options.findIndex((o) => o.value === current));
    buildMenu();
    menu.hidden = false;
    place();
    trigger.setAttribute("aria-expanded", "true");
    menu.children[active]?.scrollIntoView({ block: "nearest" });
  };
  const close = () => {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  };
  const choose = (v) => {
    if (disabledReason(v)) return;
    close();
    trigger.focus();
    if (v === current) return;
    current = v;
    render();
    onChange(v);
  };

  trigger.addEventListener("click", () => (menu.hidden ? open() : close()));
  trigger.addEventListener("keydown", (e) => {
    if (menu.hidden) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); open(); }
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(active + 1, 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1, -1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(options[active].value); }
    else if (e.key === "Escape" || e.key === "Tab") close();
  });
  document.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) close();
  });
  window.addEventListener("resize", close);
  root.closest(".panel")?.addEventListener("scroll", close, { passive: true });

  render();
  return {
    set(v) { current = v; render(); },
    refresh: render,
  };
}

/* Info tooltips: any [data-tip] element shows its text on hover or focus. */
export function initTooltips() {
  const tip = document.createElement("div");
  tip.className = "hover-tooltip";
  tip.setAttribute("role", "tooltip");
  tip.id = "hover-tooltip";
  tip.hidden = true;
  document.body.append(tip);

  let owner = null;
  const show = (el) => {
    owner = el;
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    el.setAttribute("aria-describedby", tip.id);
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const left = Math.min(window.innerWidth - t.width - 8, Math.max(8, r.left + r.width / 2 - t.width / 2));
    const top = r.top - t.height - 6 > 8 ? r.top - t.height - 6 : r.bottom + 6;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const hide = () => {
    owner?.removeAttribute("aria-describedby");
    owner = null;
    tip.hidden = true;
  };
  // On touch only the info buttons: a tap on anything else does the thing, and
  // its name would be left lying over the result.
  const touch = matchMedia("(pointer: coarse)");
  const tipOf = (e) => e.target.closest?.(touch.matches ? ".info[data-tip]" : "[data-tip]");
  document.addEventListener("pointerover", (e) => {
    const el = tipOf(e);
    if (el) show(el);
    else if (owner) hide();
  });
  document.addEventListener("focusin", (e) => {
    const el = tipOf(e);
    if (el) show(el);
  });
  document.addEventListener("focusout", hide);
  // Pressed: what it opens shows there.
  document.addEventListener("pointerdown", () => { if (owner && !owner.matches(".info")) hide(); });
  document.addEventListener("scroll", hide, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
}

// Inline info button for a label. Use in HTML as <button class="info" data-tip="…">.
export const INFO_ICON =
  '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M8 7.25v3.5M8 5.1v.1" /></svg>';
