/** Builds an element. Strings become text nodes, so no value from the API is ever parsed as HTML. */
export function h(tagName, props = {}, ...children) {
  const element = document.createElement(tagName);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
    else element.setAttribute(name, value === true ? "" : value);
  }
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

/** The console is in English, so numbers and dates are too: the amount shown is the amount to type ("5.00"). */
const LOCALE = "en-GB";
const dateTime = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium", timeStyle: "short" });

export const when = (iso) => (iso ? h("time", { datetime: iso }, dateTime.format(new Date(iso))) : "Not yet");

export function money(amountMinor, currency) {
  const format = new Intl.NumberFormat(LOCALE, { style: "currency", currency, currencyDisplay: "narrowSymbol" });
  return format.format(amountMinor / 10 ** format.resolvedOptions().maximumFractionDigits);
}

export const words = (code) => {
  if (code.length < 4) return code;
  const text = code.replaceAll("_", " ").toLowerCase();
  return text[0].toUpperCase() + text.slice(1);
};

const TONES = {
  good: ["COMPLETED", "CAPTURED", "SUCCEEDED", "ELIGIBLE", "ACTIVE", "ACCEPTED", "ready"],
  bad: ["FAILED", "UNKNOWN", "UNKNOWN_RECONCILE", "REQUIRES_REVIEW", "REJECTED", "SUSPENDED", "DELETED", "not_ready", "unreachable"],
  wait: ["PENDING", "CAPTURE_PENDING", "CANCEL_PENDING", "REFUND_PENDING", "AUTHORIZATION_PENDING", "REQUIRES_ACTION", "AWAITING_PAYMENT", "REQUESTED"],
  live: ["SEARCHING", "OFFERED", "DRIVER_ASSIGNED", "DRIVER_ARRIVING", "DRIVER_ARRIVED", "IN_PROGRESS", "AUTHORIZED", "online"],
};

/** A state as a coloured word: the text alone carries the meaning. */
export function tag(code) {
  if (!code) return "None";
  const tone = Object.keys(TONES).find((name) => TONES[name].includes(code));
  return h("span", { class: tone ? `tag ${tone}` : "tag" }, words(code));
}

export const fullId = (value) => h("span", { class: "id" }, value);

/** Ids are time-ordered, so neighbours share their first characters: the end tells them apart. */
export const shortId = (value, href) => {
  const text = h("span", { class: "id", title: value }, value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value);
  return href ? h("a", { href }, text) : text;
};

/** [name, value] pairs; a pair with an undefined value is left out, null reads "None". */
export const facts = (entries) =>
  h("dl", {}, entries.filter(([, value]) => value !== undefined).flatMap(([name, value]) => [h("dt", {}, name), h("dd", {}, value ?? "None")]));

/** columns: [heading, cell(row), cellClass?]; `empty` explains why there may be no rows. */
export function table(caption, columns, rows, empty) {
  if (rows.length === 0) return h("p", { class: "empty" }, empty);
  return h(
    "div",
    { class: "table", tabindex: 0, role: "region", "aria-label": caption },
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, columns.map(([heading, , cellClass]) => h("th", { scope: "col", class: cellClass }, heading)))),
      h("tbody", {}, rows.map((row) => h("tr", {}, columns.map(([, cell, cellClass]) => h("td", { class: cellClass }, cell(row) ?? "None"))))),
    ),
  );
}

export const section = (title, ...content) => h("section", {}, h("h2", {}, title), ...content);

export const page = (title, intro, ...content) =>
  h("div", { class: "page" }, h("header", {}, h("h1", { tabindex: "-1" }, title), intro && h("p", { class: "muted" }, intro)), ...content);

export const notice = (text) => h("p", { class: "notice", role: "alert" }, text);

export const field = (label, control, grow) => h("label", { class: grow ? "grow" : undefined }, label, control);

export const select = (name, options, value, anyLabel) =>
  h(
    "select",
    { name },
    anyLabel && h("option", { value: "" }, anyLabel),
    options.map((option) => h("option", { value: option, selected: option === value }, words(option))),
  );

export const reasonField = (placeholder) =>
  field("Reason, kept in the audit log", h("input", { name: "reason", required: true, minlength: 3, maxlength: 200, placeholder, autocomplete: "off" }), true);

/**
 * A form that runs one command: disabled while it runs, the error appears next
 * to it, and the values stay so the operator can correct them and retry.
 */
export function commandForm(fields, buttonLabel, buttonClass, submit) {
  const message = h("div");
  const button = h("button", { class: buttonClass }, buttonLabel);
  const form = h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        const values = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]));
        button.disabled = true;
        message.replaceChildren();
        try {
          await submit(values);
        } catch (error) {
          message.replaceChildren(notice(error.message));
        } finally {
          button.disabled = false;
        }
      },
    },
    ...fields,
    button,
  );
  return h("div", {}, form, message);
}
