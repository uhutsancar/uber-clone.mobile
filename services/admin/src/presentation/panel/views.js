import { commandForm, facts, field, fullId, h, money, notice, page, reasonField, section, select, shortId, table, tag, when, words } from "/ui.js";

const RIDE_STATES = [
  "AWAITING_PAYMENT",
  "SEARCHING",
  "OFFERED",
  "DRIVER_ASSIGNED",
  "DRIVER_ARRIVING",
  "DRIVER_ARRIVED",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
  "NO_DRIVER_FOUND",
];
const ELIGIBILITY = ["PENDING", "ELIGIBLE", "SUSPENDED", "REJECTED"];
const UUID = "[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const PAGE_SIZE = 50;

/** Filters live in the address, so a filtered list can be reloaded, shared and left with the back button. */
const filterForm = (view, ...fields) =>
  h(
    "form",
    {
      onsubmit: (event) => {
        event.preventDefault();
        const filled = [...new FormData(event.target)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value);
        location.hash = `#/${view}${filled.length > 0 ? `?${new URLSearchParams(filled)}` : ""}`;
      },
    },
    ...fields,
    h("button", {}, "Filter"),
  );

const idInput = (name, query) =>
  h("input", { name, value: query.get(name) ?? "", pattern: UUID, title: "A full id, 36 characters", autocomplete: "off", spellcheck: "false" });

const olderLink = (view, query, name, value) => {
  const next = new URLSearchParams(query);
  next.set(name, value);
  return h("p", {}, h("a", { class: "button", href: `#/${view}?${next}` }, "Older entries"));
};

async function overview({ api }) {
  const data = await api("/api/overview");
  const down = data.services.filter((service) => service.status !== "ready");
  const stateCounts = (counts, empty) =>
    Object.keys(counts).length === 0
      ? h("p", { class: "muted" }, empty)
      : facts(Object.entries(counts).map(([state, count]) => [words(state), String(count)]));
  return page(
    down.length === 0 ? "All services are ready" : `${down.length} of ${data.services.length} services not ready`,
    `Checked at ${new Date().toLocaleTimeString("en-GB")}. This page refreshes every 15 seconds.`,
    h(
      "div",
      { class: "split" },
      section(
        "Services",
        table(
          "Services",
          [
            ["Service", (row) => row.name],
            ["Status", (row) => tag(row.status)],
          ],
          data.services,
          "No service is configured.",
        ),
      ),
      h(
        "div",
        { class: "page" },
        section(
          "Payments to review",
          data.paymentsToReview === null && notice("The payment service did not answer."),
          data.paymentsToReview === 0 && h("p", { class: "muted" }, "The review queue is empty."),
          data.paymentsToReview > 0 && h("p", {}, h("a", { href: "#/payments" }, `${data.paymentsToReview} waiting for an operator`)),
        ),
        data.rides === null && section("Rides", notice("The ride service did not answer.")),
        data.rides && section("Rides under way", stateCounts(data.rides.live, "No ride is under way.")),
        data.rides && section("Ended in the last 24 hours", stateCounts(data.rides.endedLast24h, "No ride ended in the last 24 hours.")),
      ),
    ),
    section(
      "Service areas",
      data.zones === null
        ? notice("The marketplace did not answer.")
        : table(
            "Service areas",
            [
              ["Region", (row) => words(row.regionId)],
              ["Live index", (row) => tag(row.indexReady ? "ready" : "not_ready")],
              ["Free drivers", (row) => String(row.availableDrivers), "number"],
              ["Tracked drivers", (row) => String(row.trackedDrivers), "number"],
              ["Requests in the last minute", (row) => String(Object.values(row.demandLastMinute).reduce((sum, count) => sum + count, 0)), "number"],
            ],
            data.zones,
            "No service area is loaded.",
          ),
    ),
  );
}

async function rides(context) {
  if (context.params[0]) return ride(context);
  const { api, query } = context;
  const data = await api(`/api/rides?${query}`);
  return page(
    "Rides",
    "Newest first. Exact pickup and dropoff points are not shown here.",
    filterForm(
      "rides",
      field("State", select("state", RIDE_STATES, query.get("state"), "Any state")),
      field("Rider id", idInput("riderId", query), true),
      field("Driver id", idInput("driverId", query), true),
    ),
    table(
      "Rides",
      [
        ["Ride", (row) => shortId(row.rideId, `#/rides/${row.rideId}`)],
        ["State", (row) => tag(row.state)],
        ["Payment", (row) => tag(row.paymentState)],
        ["Category", (row) => words(row.category)],
        ["Region", (row) => words(row.regionId)],
        ["Fare", (row) => money(row.amountMinor, row.currency), "number"],
        ["Booked", (row) => when(row.createdAt)],
      ],
      data.items,
      "No ride matches this filter.",
    ),
    data.nextCursor && olderLink("rides", query, "cursor", data.nextCursor),
  );
}

async function ride(context) {
  const { ride: item, payment, paymentAvailable } = await context.api(`/api/rides/${context.params[0]}`);
  return page(
    "Ride",
    item.rideId,
    h(
      "div",
      { class: "split" },
      h(
        "div",
        { class: "page" },
        facts([
          ["State", tag(item.state)],
          ["Fare", money(item.amountMinor, item.currency)],
          ["Category", words(item.category)],
          ["Region", words(item.regionId)],
          ["Booked", when(item.createdAt)],
          ["Completed", item.completedAt ? when(item.completedAt) : undefined],
          ["Rider", h("a", { href: `#/rides?riderId=${item.riderId}` }, fullId(item.riderId))],
          ["Driver", item.driverId && h("a", { href: `#/drivers?driverId=${item.driverId}` }, fullId(item.driverId))],
          ["Location erased", item.locationErasedAt ? when(item.locationErasedAt) : undefined],
        ]),
        section(
          "Timeline",
          table(
            "Timeline",
            [
              ["State", (row) => tag(row.toState)],
              ["By", (row) => words(row.actorType)],
              ["Reason", (row) => row.reason && words(row.reason), "wrap"],
              ["At", (row) => when(row.occurredAt)],
            ],
            item.history,
            "No state change is recorded.",
          ),
        ),
        section(
          "Driver offers",
          table(
            "Driver offers",
            [
              ["Offer", (row) => String(row.attemptNo)],
              ["Driver", (row) => shortId(row.driverId, `#/drivers?driverId=${row.driverId}`)],
              ["Answer", (row) => tag(row.state)],
              ["Sent", (row) => when(row.createdAt)],
            ],
            item.offers,
            "No driver has been offered this ride.",
          ),
        ),
      ),
      section("Payment", ...(paymentAvailable ? paymentDetail(payment, context) : [notice("The payment service did not answer.")])),
    ),
  );
}

function paymentDetail(payment, context) {
  if (!payment) return [h("p", { class: "empty" }, "No payment was created for this ride.")];
  return [
    payment.reviewReason && notice(`Needs review: ${words(payment.reviewReason)}`),
    facts([
      ["State", tag(payment.state)],
      ["Authorized", money(payment.authorizedMinor, payment.currency)],
      ["Captured", money(payment.capturedMinor, payment.currency)],
      ["Refunded", money(payment.refundedMinor, payment.currency)],
      ["Stripe status", payment.providerStatus && words(payment.providerStatus)],
      ["Last error", payment.lastErrorCode ? words(payment.lastErrorCode) : undefined],
      ["Payment id", fullId(payment.paymentId)],
    ]),
    table(
      "Stripe operations",
      [
        ["Operation", (row) => words(row.operation)],
        ["State", (row) => tag(row.state)],
        ["Attempts", (row) => String(row.attempts), "number"],
        ["Last error", (row) => row.lastError, "wrap"],
      ],
      payment.operations,
      "No Stripe operation has run yet.",
    ),
    payment.refunds.length > 0 &&
      table(
        "Refunds",
        [
          ["Refund", (row) => money(row.amountMinor, row.currency)],
          ["State", (row) => tag(row.state)],
          ["Reason", (row) => row.reason, "wrap"],
          ["By", (row) => row.requestedBy, "wrap"],
        ],
        payment.refunds,
        "",
      ),
    context.can("finance") && paymentCommands(payment, context),
  ];
}

function paymentCommands(payment, { api, reload }) {
  const run = (command, extra) => async (values) => {
    await api(`/api/payments/${payment.paymentId}/${command}`, { method: "POST", body: { ...values, ...extra } });
    await reload();
  };
  const refunded = payment.refunds.filter((refund) => refund.state !== "FAILED").reduce((sum, refund) => sum + refund.amountMinor, 0);
  const refundable = payment.capturedMinor - refunded;
  // One id per rendered form: sending it again after a lost answer cannot refund twice.
  const refundId = crypto.randomUUID();
  return h(
    "div",
    { class: "commands" },
    commandForm([reasonField("Webhook was late")], "Read state from Stripe", undefined, run("reconcile")),
    payment.reviewReason && commandForm([reasonField("Settled in the Stripe dashboard")], "Clear the review flag", undefined, run("acknowledge")),
    refundable > 0 &&
      commandForm(
        [
          field(
            `Amount, up to ${money(refundable, payment.currency)}`,
            h("input", { name: "amount", required: true, inputmode: "decimal", pattern: "\\d+(\\.\\d{1,3})?", title: "For example 5.00", placeholder: "5.00", autocomplete: "off" }),
          ),
          reasonField("Late pickup"),
        ],
        "Refund the rider",
        "danger",
        run("refund", { refundId, currency: payment.currency }),
      ),
  );
}

async function payments({ api }) {
  const { items } = await api("/api/payments/review");
  const unsettled = (payment) => payment.operations.find((operation) => operation.state === "UNKNOWN" || operation.state === "REQUIRES_REVIEW");
  return page(
    "Payments to review",
    "Payments whose Stripe result is uncertain, or that the service could not settle on its own. Open the ride to act.",
    table(
      "Payments to review",
      [
        ["Ride", (row) => shortId(row.rideId, `#/rides/${row.rideId}`)],
        ["State", (row) => tag(row.state)],
        ["Why", (row) => words(row.reviewReason ?? `${unsettled(row)?.operation ?? "operation"} result unknown`), "wrap"],
        ["Amount", (row) => money(row.amountMinor, row.currency), "number"],
        ["Last change", (row) => when(row.updatedAt)],
      ],
      items,
      "The queue is empty: every payment is settled or still in its normal flow.",
    ),
  );
}

async function drivers({ api, can, query, reload }) {
  const { items } = await api(`/api/drivers?${query}`);
  const selected = query.get("driverId") ? items[0] : null;
  return page(
    "Drivers",
    "Only eligible drivers can go online. Open a driver to approve or suspend.",
    filterForm(
      "drivers",
      field("Eligibility", select("eligibility", ELIGIBILITY, query.get("eligibility"), "Any")),
      field("Driver id", idInput("driverId", query), true),
    ),
    table(
      "Drivers",
      [
        ["Driver", (row) => shortId(row.driverId, `#/drivers?driverId=${row.driverId}`)],
        ["Eligibility", (row) => tag(row.eligibility)],
        ["Online", (row) => (row.online ? tag("online") : "Offline")],
        ["Vehicle", (row) => row.vehicle && `${words(row.vehicle.category)}, ${row.vehicle.seats} seats`],
        ["Last change", (row) => when(row.updatedAt)],
      ],
      items,
      "No driver matches this filter.",
    ),
    selected &&
      section(
        "This driver",
        facts([
          ["Driver id", fullId(selected.driverId)],
          ["User id", fullId(selected.userId)],
          ["Trips", h("a", { href: `#/rides?driverId=${selected.driverId}` }, "Show this driver's rides")],
        ]),
        can("support") &&
          h(
            "div",
            { class: "commands" },
            commandForm(
              [field("New eligibility", select("eligibility", ELIGIBILITY.filter((state) => state !== selected.eligibility))), reasonField("Documents checked")],
              "Change eligibility",
              "primary",
              async (values) => {
                await api(`/api/drivers/${selected.driverId}/eligibility`, { method: "POST", body: { ...values, expectedVersion: selected.version } });
                await reload();
              },
            ),
          ),
      ),
  );
}

async function users({ api }) {
  const result = h("div", { class: "page" });
  const download = (user) => async (values) => {
    const data = await api(`/api/users/${user.userId}/export`, { method: "POST", body: values });
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    h("a", { href: url, download: `user-${user.userId}.json` }).click();
    URL.revokeObjectURL(url);
  };
  const account = (user) => [
    facts([
      ["Name", user.displayName],
      ["E-mail", user.email],
      ["State", tag(user.state)],
      ["Created", when(user.createdAt)],
      ["User id", fullId(user.userId)],
      ["Trips", h("a", { href: `#/rides?riderId=${user.userId}` }, "Show this rider's rides")],
    ]),
    section(
      "Export personal data",
      h("p", { class: "muted" }, "A JSON file with the account, rides, payments, quotes and driver records. Send it only to the verified owner of the account."),
      h("div", { class: "commands" }, commandForm([reasonField("Access request from the user")], "Download the export", "primary", download(user))),
    ),
  ];
  return page(
    "Users",
    "Every search and export is written to the audit log.",
    commandForm(
      [field("E-mail or user id", h("input", { name: "key", required: true, maxlength: 320, autocomplete: "off", spellcheck: "false" }), true)],
      "Find the account",
      "primary",
      async ({ key }) => {
        result.replaceChildren();
        const user = await api("/api/users/lookup", { method: "POST", body: key.includes("@") ? { email: key } : { userId: key } });
        result.replaceChildren(...account(user));
      },
    ),
    result,
  );
}

async function audit({ api, query }) {
  const [{ items }, operators] = await Promise.all([api(`/api/audit?${query}`), api("/api/operators")]);
  return page(
    "Audit log",
    "Append-only. A command is written before it runs and again with its outcome.",
    filterForm("audit", field("Payment, driver or user id", h("input", { name: "target", value: query.get("target") ?? "", autocomplete: "off", spellcheck: "false" }), true)),
    table(
      "Audit log",
      [
        ["At", (row) => when(row.occurredAt)],
        ["Operator", (row) => `${row.operator} (${row.role.toLowerCase()})`],
        ["Action", (row) => words(row.action.replace(".", " "))],
        ["Target", (row) => row.target && shortId(row.target, `#/audit?target=${encodeURIComponent(row.target)}`)],
        ["Outcome", (row) => tag(row.outcome)],
        ["Details", (row) => Object.entries(row.details).map(([name, value]) => `${name}: ${value}`).join(", ") || null, "wrap"],
      ],
      items,
      "Nothing is recorded for this filter.",
    ),
    items.length === PAGE_SIZE && olderLink("audit", query, "before", items.at(-1).id),
    section(
      "Operators",
      h("p", { class: "muted" }, "Access is granted and revoked from the command line with npm run admin:operators."),
      table(
        "Operators",
        [
          ["Name", (row) => row.name],
          ["Role", (row) => words(row.role)],
          ["Access", (row) => (row.active ? tag("ACTIVE") : "Revoked")],
          ["Clerk user", (row) => fullId(row.subject)],
        ],
        operators.items,
        "No operator has access yet.",
      ),
    ),
  );
}

export const VIEWS = {
  overview: { name: "overview", title: "Overview", permission: "read", render: overview, refreshMs: 15_000 },
  rides: { name: "rides", title: "Rides", permission: "read", render: rides },
  payments: { name: "payments", title: "Payments", permission: "read", render: payments },
  drivers: { name: "drivers", title: "Drivers", permission: "read", render: drivers },
  users: { name: "users", title: "Users", permission: "support", render: users },
  audit: { name: "audit", title: "Audit log", permission: "audit", render: audit },
};
