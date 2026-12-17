import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";

import kafkaPackage from "@confluentinc/kafka-javascript";
import { readSecret } from "@uber-clone/db";

const { Kafka, logLevel } = kafkaPackage.KafkaJS;

export type KafkaClient = InstanceType<typeof Kafka>;
export type Producer = ReturnType<KafkaClient["producer"]>;
export type Consumer = ReturnType<KafkaClient["consumer"]>;

/** The pino/Fastify logger shape used here. */
export interface Logger {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

interface KafkaSecurity {
  /** PEM certificates the brokers are verified against. */
  ca: string;
  sasl?: { mechanism: "scram-sha-256" | "scram-sha-512" | "plain"; username: string; password: string };
}
/**
 * A consumer that subscribes before the broker knows a new topic gets no partition until the
 * next metadata refresh. The client's default of 5 minutes would leave it silent that long.
 */
const METADATA_REFRESH = { "topic.metadata.refresh.interval.ms": 30_000 };
const SASL_MECHANISMS = ["scram-sha-256", "scram-sha-512", "plain"] as const;

export function createKafka(brokers: string[], clientId: string, security?: KafkaSecurity): KafkaClient {
  const common = { brokers, clientId, logLevel: logLevel.WARN };
  if (!security) return new Kafka({ kafkaJS: common, ...METADATA_REFRESH });
  // The client fails on a sasl key that is present but undefined.
  const sasl = security.sasl ? { sasl: security.sasl } : {};
  return new Kafka({ kafkaJS: { ...common, ssl: true, ...sasl }, "ssl.ca.pem": security.ca, ...METADATA_REFRESH });
}

/**
 * KAFKA_BROKERS, plus KAFKA_TLS=true and KAFKA_SASL_USERNAME/PASSWORD (optional
 * KAFKA_SASL_MECHANISM) for a managed cluster. Credentials are refused without TLS.
 * Brokers are verified against Node's bundled public CAs (the slim image has no
 * system store) or, for a private CA, the file in KAFKA_CA_FILE.
 */
export function createKafkaFromEnv(env: Record<string, string | undefined>, clientId: string): KafkaClient {
  const brokers = (env.KAFKA_BROKERS ?? "").split(",").map((broker) => broker.trim()).filter(Boolean);
  if (brokers.length === 0) throw new Error("KAFKA_BROKERS must list at least one broker (host:port)");
  const username = env.KAFKA_SASL_USERNAME?.trim();
  if (env.KAFKA_TLS?.trim() !== "true") {
    if (username) throw new Error("KAFKA_SASL_USERNAME needs KAFKA_TLS=true");
    return createKafka(brokers, clientId);
  }
  const caFile = env.KAFKA_CA_FILE?.trim();
  const ca = caFile ? readFileSync(caFile, "utf8") : rootCertificates.join("\n");
  if (!username) return createKafka(brokers, clientId, { ca });
  const password = readSecret(env, "KAFKA_SASL_PASSWORD");
  if (!password) throw new Error("KAFKA_SASL_PASSWORD (or KAFKA_SASL_PASSWORD_FILE) is not set");
  const requested = env.KAFKA_SASL_MECHANISM?.trim().toLowerCase() || "scram-sha-512";
  const mechanism = SASL_MECHANISMS.find((name) => name === requested);
  if (!mechanism) throw new Error(`KAFKA_SASL_MECHANISM must be one of ${SASL_MECHANISMS.join(", ")}`);
  return createKafka(brokers, clientId, { ca, sasl: { mechanism, username, password } });
}

/**
 * acks=all with idempotence: the broker drops producer retries and keeps the
 * per-partition order. A send gives up after 15 s by default,
 * well inside the outbox lease, so a relay never waits on a dead broker for
 * minutes; a request path that answers its caller passes a shorter budget.
 */
export function createProducer(kafka: KafkaClient, options: { messageTimeoutMs?: number } = {}): Producer {
  return kafka.producer({ kafkaJS: { idempotent: true, acks: -1 }, "message.timeout.ms": options.messageTimeoutMs ?? 15_000 });
}

/** Retry delay with exponential growth, a cap and +-20% jitter. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const delay = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(delay * (0.8 + Math.random() * 0.4));
}

export function describeError(error: unknown): string {
  const value = error as { name?: string; message?: string; type?: string; code?: unknown };
  return `${value?.name ?? "Error"}${value?.type ? `/${value.type}` : ""}: ${value?.message ?? String(error)}`.slice(0, 300);
}

/** A sleep that `cancel()` ends early (used to stop loops promptly). */
export function createSleeper() {
  let cancel: (() => void) | null = null;
  return {
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          cancel = null;
          resolve();
        }
        cancel = () => {
          clearTimeout(timer);
          done();
        };
      }),
    cancel: () => cancel?.(),
  };
}
