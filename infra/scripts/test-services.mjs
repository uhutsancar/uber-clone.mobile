// `npm run test:services`: typecheck + unit + integration tests of every backend
// service in the services-test container, against the disposable PostGIS, Redis
// and Kafka of the test profile. The test containers (and the broker's
// anonymous data volume) are removed afterwards, also when a test fails, so no
// run ever sees data from an earlier one.
import { spawnSync } from "node:child_process";

const compose = (...args) => spawnSync("docker", ["compose", "--profile", "test", ...args], { stdio: "inherit" }).status ?? 1;

const status = compose("run", "--rm", "--build", "services-test");
compose("rm", "-sfv", "test-postgres", "test-redis", "test-kafka");
process.exit(status);
