// Sandbox profile only: operator and SIMULATION commands for the device smoke,
// sent to the stack's loopback control port inside the container.
//   npm run sandbox:sim -- register-driver [identityUserId]   approve the device user as a driver
//   npm run sandbox:sim -- zone <lat> <lon> [km]              add a sandbox service zone around the device
//   npm run sandbox:sim -- sim-driver [lat lon]               start a SIMULATED driver (default: near the latest pickup)
//   npm run sandbox:sim -- advance arriving|arrived|start|complete [rideId|latest]
//   npm run sandbox:sim -- sim-offline                        stop the simulated drivers
//   npm run sandbox:sim -- status [rideId|latest]             ride, payment (intent id masked) and dispatch state
const CONTROL_PORT = 8181;
const [command = "status", ...args] = process.argv.slice(2);

function request(): { path: string; params: Record<string, string> } | null {
  switch (command) {
    case "register-driver":
      return { path: "/register-driver", params: args[0] ? { user: args[0] } : {} };
    case "zone":
      return args.length >= 2 ? { path: "/zone", params: { lat: args[0]!, lon: args[1]!, ...(args[2] ? { km: args[2] } : {}) } } : null;
    case "sim-driver":
      return { path: "/sim-driver", params: args.length >= 2 ? { lat: args[0]!, lon: args[1]! } : { ride: "latest" } };
    case "advance":
      return args[0] ? { path: "/advance", params: { step: args[0], ride: args[1] ?? "latest" } } : null;
    case "sim-offline":
      return { path: "/sim-offline", params: {} };
    case "status":
      return { path: "/status", params: { ride: args[0] ?? "latest" } };
    default:
      return null;
  }
}

const target = request();
if (!target) {
  console.error("usage: sim.ts register-driver [userId] | zone <lat> <lon> [km] | sim-driver [lat lon] | advance <step> [ride] | sim-offline | status [ride]");
  process.exit(2);
}
const query = new URLSearchParams(target.params).toString();
const response = await fetch(`http://127.0.0.1:${CONTROL_PORT}${target.path}${query ? `?${query}` : ""}`, { method: "POST" });
console.log(JSON.stringify(await response.json(), null, 2));
process.exit(response.ok ? 0 : 1);
