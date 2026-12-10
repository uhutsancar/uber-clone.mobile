// Sandbox profile only: plays the (not yet existing, Faz 5) driver side for the
// device smoke through the stack's loopback control port.
//   npm run sandbox:drive -- status   [rideId|latest]
//   npm run sandbox:drive -- start    [rideId|latest]   SEARCHING -> IN_PROGRESS
//   npm run sandbox:drive -- complete [rideId|latest]   -> COMPLETED (the payment service captures)
// The PaymentIntent id is printed masked.
const CONTROL_PORT = 8181;
const [action = "status", ride = "latest"] = process.argv.slice(2);
if (!["status", "start", "complete"].includes(action)) {
  console.error("usage: drive.ts status|start|complete [rideId|latest]");
  process.exit(2);
}

const response = await fetch(`http://127.0.0.1:${CONTROL_PORT}/${action}?ride=${encodeURIComponent(ride)}`, { method: "POST" });
console.log(JSON.stringify(await response.json(), null, 2));
process.exit(response.ok ? 0 : 1);
