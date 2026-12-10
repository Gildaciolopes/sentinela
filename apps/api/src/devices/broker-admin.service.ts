import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';

const CONTROL_TOPIC = '$CONTROL/dynamic-security/v1';
const RESPONSE_TOPIC = '$CONTROL/dynamic-security/v1/response';

/** Role every device client gets: its own up/status/down topics and nothing else. */
export const DEVICE_ROLE = 'device';

export interface BrokerAdminOptions {
  url: string;
  username: string;
  password: string;
  /** Covers connecting and the answer to one request. */
  timeoutMs?: number;
  /** Test seam: how to reach the broker. */
  connect?: BrokerConnect;
}

/** The little the admin needs from an MQTT connection; tests provide a fake. */
export interface AdminConnection {
  subscribe(topic: string): Promise<void>;
  publish(topic: string, payload: string): Promise<void>;
  onMessage(listener: (topic: string, payload: Uint8Array) => void): void;
  /** The broker dropped the connection (e.g. another login with the same username took over). */
  onClose?(listener: () => void): void;
  end(): Promise<void>;
}
export type BrokerConnect = (
  options: Pick<BrokerAdminOptions, 'url' | 'username' | 'password'> & { timeoutMs: number },
) => Promise<AdminConnection>;

/** A failure of the connection itself (not a refusal by the broker): safe to try again. */
class TransientError extends Error {}

const ATTEMPTS = 3;

export class BrokerAdminError extends Error {
  constructor(
    message: string,
    /** The broker's own error text for a refused command, when there was one. */
    readonly brokerMessage?: string,
  ) {
    super(message);
    this.name = 'BrokerAdminError';
  }

  get alreadyExists(): boolean {
    return /already exists/i.test(this.brokerMessage ?? '');
  }
  get notFound(): boolean {
    return /not found/i.test(this.brokerMessage ?? '');
  }
}

const defaultConnect: BrokerConnect = async ({ url, username, password, timeoutMs }) => {
  const client = await mqtt.connectAsync(url, {
    clientId: `sentinela-admin-${randomUUID()}`,
    username,
    password,
    clean: true,
    reconnectPeriod: 0, // one attempt: a wrong password must fail, not retry forever
    connectTimeout: timeoutMs,
  });
  return {
    subscribe: async (topic) => void (await client.subscribeAsync(topic, { qos: 1 })),
    publish: async (topic, payload) => void (await client.publishAsync(topic, payload, { qos: 1 })),
    onMessage: (listener) =>
      void client.on('message', (topic, payload) => listener(topic, payload)),
    onClose: (listener) => void client.on('close', listener),
    end: async () => void (await client.endAsync(true)),
  };
};

interface DynsecResponse {
  command?: string;
  error?: string;
  correlationData?: string;
}

/**
 * Manages device credentials in Mosquitto through its dynamic security plugin
 * (`$CONTROL/dynamic-security/v1`), authenticated as the broker admin. Each operation opens a
 * short-lived connection, so the admin credentials are not held by a long-running client.
 * Passwords are only ever sent to the broker (which stores a PBKDF2 hash); they are never logged
 * and never part of an error message.
 *
 * The broker uses the username as client id (`use_username_as_clientid`), so two connections with
 * the admin account disconnect each other. Commands of one process are therefore serialized, and
 * a command that loses the connection to a concurrent login (the seed running next to the API) is
 * retried on a fresh connection.
 */
export class BrokerAdminService {
  private readonly timeoutMs: number;
  private readonly connect: BrokerConnect;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: BrokerAdminOptions) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.connect = options.connect ?? defaultConnect;
  }

  /** Creates the client with the `device` role (ACL `%u`: only its own topics). */
  async createDeviceClient(username: string, password: string): Promise<void> {
    await this.command({
      command: 'createClient',
      username,
      password,
      roles: [{ rolename: DEVICE_ROLE }],
    });
  }

  async setPassword(username: string, password: string): Promise<void> {
    await this.command({ command: 'setClientPassword', username, password });
  }

  async enableClient(username: string): Promise<void> {
    await this.command({ command: 'enableClient', username });
  }

  async disableClient(username: string): Promise<void> {
    await this.command({ command: 'disableClient', username });
  }

  async deleteClient(username: string): Promise<void> {
    await this.command({ command: 'deleteClient', username });
  }

  /** Idempotent for the seed: creates the client, or resets the password of an existing one. */
  async ensureDeviceClient(username: string, password: string): Promise<'created' | 'updated'> {
    try {
      await this.createDeviceClient(username, password);
      return 'created';
    } catch (error) {
      if (!(error instanceof BrokerAdminError) || !error.alreadyExists) throw error;
    }
    await this.setPassword(username, password);
    await this.enableClient(username);
    return 'updated';
  }

  /** One command at a time per process, retried when the connection (not the command) fails. */
  private command(command: Record<string, unknown>): Promise<void> {
    const run = async (): Promise<void> => {
      const name = String(command['command']);
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.commandOnce(command);
        } catch (error) {
          if (!(error instanceof TransientError)) throw error;
          if (attempt >= ATTEMPTS) {
            throw new BrokerAdminError(`broker admin ${name} failed: ${error.message}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 40 * attempt + Math.random() * 40));
        }
      }
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Sends one command and resolves when the broker answers it, or throws BrokerAdminError. */
  private async commandOnce(command: Record<string, unknown>): Promise<void> {
    const name = String(command['command']);
    const correlationData = randomUUID();
    let connection: AdminConnection;
    try {
      connection = await withTimeout(
        this.connect({
          url: this.options.url,
          username: this.options.username,
          password: this.options.password,
          timeoutMs: this.timeoutMs,
        }),
        this.timeoutMs,
        `connecting to the broker for ${name}`,
      );
    } catch (error) {
      throw new TransientError(
        `connection failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
    try {
      let closed: (() => void) | undefined;
      const lost = new Promise<never>((_, reject) => {
        closed = () => reject(new TransientError('connection lost'));
      });
      lost.catch(() => undefined);
      connection.onClose?.(() => closed?.());
      const answer = new Promise<DynsecResponse>((resolve) => {
        connection.onMessage((topic, payload) => {
          if (topic !== RESPONSE_TOPIC) return;
          for (const response of parseResponses(payload)) {
            if (response.correlationData === correlationData) resolve(response);
          }
        });
      });
      await connection.subscribe(RESPONSE_TOPIC);
      await connection.publish(
        CONTROL_TOPIC,
        JSON.stringify({ commands: [{ ...command, correlationData }] }),
      );
      const response = await withTimeout(
        Promise.race([answer, lost]),
        this.timeoutMs,
        `${name} answer`,
      );
      if (response.error) {
        throw new BrokerAdminError(`broker refused ${name}: ${response.error}`, response.error);
      }
    } catch (error) {
      if (error instanceof BrokerAdminError || error instanceof TransientError) throw error;
      throw new BrokerAdminError(
        `broker admin ${name} failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    } finally {
      await connection.end().catch(() => undefined);
    }
  }
}

function parseResponses(payload: Uint8Array): DynsecResponse[] {
  try {
    const body: unknown = JSON.parse(Buffer.from(payload).toString('utf8'));
    const responses = (body as { responses?: unknown } | null)?.responses;
    return Array.isArray(responses) ? (responses as DynsecResponse[]) : [];
  } catch {
    return [];
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('error'));
      },
    );
  });
}
