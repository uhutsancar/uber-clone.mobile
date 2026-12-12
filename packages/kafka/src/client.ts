import kafkaPackage from "@confluentinc/kafka-javascript";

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

export function kafkaBrokersFromEnv(env: Record<string, string | undefined>): string[] {
  const brokers = (env.KAFKA_BROKERS ?? "").split(",").map((broker) => broker.trim()).filter(Boolean);
  if (brokers.length === 0) throw new Error("KAFKA_BROKERS must list at least one broker (host:port)");
  return brokers;
}

export function createKafka(brokers: string[], clientId: string): KafkaClient {
  return new Kafka({ kafkaJS: { brokers, clientId, logLevel: logLevel.WARN } });
}

/**
 * acks=all with idempotence: the broker drops producer retries and keeps the
 * per-partition order (docs/spec/03 §9.1). A send gives up after 15 s by default,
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
