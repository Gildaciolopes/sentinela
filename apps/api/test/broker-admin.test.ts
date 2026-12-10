import { describe, expect, it } from 'vitest';
import {
  BrokerAdminError,
  BrokerAdminService,
  type AdminConnection,
  type BrokerConnect,
} from '../src/devices/broker-admin.service.js';

interface Sent {
  topic: string;
  body: { commands: { command: string; correlationData: string; [k: string]: unknown }[] };
}

/** A fake broker: answers every command through `answer`, like the dynamic security plugin. */
function fakeBroker(
  answer: (command: string, sent: Sent['body']['commands'][number]) => string | undefined,
  opts: { silent?: boolean; connectFails?: boolean } = {},
) {
  const sent: Sent[] = [];
  const subscriptions: string[] = [];
  const state = { connections: 0, ended: 0 };
  const connect: BrokerConnect = () => {
    if (opts.connectFails) return Promise.reject(new Error('Connection refused: Not authorized'));
    state.connections++;
    let listener: ((topic: string, payload: Uint8Array) => void) | undefined;
    const connection: AdminConnection = {
      subscribe: (topic) => {
        subscriptions.push(topic);
        return Promise.resolve();
      },
      publish: (topic, payload) => {
        const body = JSON.parse(payload) as Sent['body'];
        sent.push({ topic, body });
        if (!opts.silent) {
          const responses = body.commands.map((c) => {
            const error = answer(c.command, c);
            return {
              command: c.command,
              correlationData: c.correlationData,
              ...(error ? { error } : {}),
            };
          });
          queueMicrotask(() =>
            listener?.(
              '$CONTROL/dynamic-security/v1/response',
              new TextEncoder().encode(JSON.stringify({ responses })),
            ),
          );
        }
        return Promise.resolve();
      },
      onMessage: (l) => {
        listener = l;
      },
      end: () => {
        state.ended++;
        return Promise.resolve();
      },
    };
    return Promise.resolve(connection);
  };
  const service = new BrokerAdminService({
    url: 'mqtt://broker',
    username: 'admin',
    password: 'pw',
    timeoutMs: 80,
    connect,
  });
  return { service, sent, subscriptions, state };
}

describe('BrokerAdminService command shapes', () => {
  it('createDeviceClient sends createClient with the device role to the control topic', async () => {
    const { service, sent, subscriptions } = fakeBroker(() => undefined);
    await service.createDeviceClient('dev-abc', 's3cret');
    expect(subscriptions).toEqual(['$CONTROL/dynamic-security/v1/response']);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.topic).toBe('$CONTROL/dynamic-security/v1');
    expect(sent[0]?.body.commands).toEqual([
      {
        command: 'createClient',
        username: 'dev-abc',
        password: 's3cret',
        roles: [{ rolename: 'device' }],
        correlationData: expect.any(String),
      },
    ]);
  });

  it.each([
    ['setPassword', 'setClientPassword', { username: 'dev-abc', password: 'new' }],
    ['enableClient', 'enableClient', { username: 'dev-abc' }],
    ['disableClient', 'disableClient', { username: 'dev-abc' }],
    ['deleteClient', 'deleteClient', { username: 'dev-abc' }],
  ] as const)('%s sends %s', async (method, command, fields) => {
    const { service, sent } = fakeBroker(() => undefined);
    if (method === 'setPassword') await service.setPassword('dev-abc', 'new');
    else await service[method]('dev-abc');
    expect(sent[0]?.body.commands[0]).toMatchObject({ command, ...fields });
  });

  it('closes the connection after every command, including failures', async () => {
    const ok = fakeBroker(() => undefined);
    await ok.service.disableClient('a');
    const bad = fakeBroker(() => 'Client not found');
    await expect(bad.service.disableClient('a')).rejects.toThrow(BrokerAdminError);
    expect([ok.state.ended, bad.state.ended]).toEqual([1, 1]);
  });
});

describe('BrokerAdminService errors', () => {
  it('turns a refused command into BrokerAdminError carrying the broker message', async () => {
    const { service } = fakeBroker(() => 'Client already exists');
    const error = await service.createDeviceClient('dev-abc', 'pw').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrokerAdminError);
    expect((error as BrokerAdminError).alreadyExists).toBe(true);
    expect((error as BrokerAdminError).notFound).toBe(false);
  });

  it('never puts the device password in an error message', async () => {
    const { service } = fakeBroker(() => 'Client already exists');
    const error = (await service
      .createDeviceClient('dev-abc', 'topsecret')
      .catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain('topsecret');
  });

  it('times out when the broker never answers', async () => {
    const { service } = fakeBroker(() => undefined, { silent: true });
    await expect(service.disableClient('dev-abc')).rejects.toThrow(/timed out/);
  });

  it('reports a connection failure (wrong admin credentials) as BrokerAdminError', async () => {
    const { service } = fakeBroker(() => undefined, { connectFails: true });
    await expect(service.disableClient('dev-abc')).rejects.toThrow(/connection failed/);
  });

  it('ignores responses that carry another correlation id', async () => {
    const sent: string[] = [];
    let listener: ((t: string, p: Uint8Array) => void) | undefined;
    const connect: BrokerConnect = () =>
      Promise.resolve({
        subscribe: () => Promise.resolve(),
        publish: (_t, p) => {
          sent.push(p);
          queueMicrotask(() =>
            listener?.(
              '$CONTROL/dynamic-security/v1/response',
              new TextEncoder().encode(
                JSON.stringify({ responses: [{ command: 'x', correlationData: 'someone-else' }] }),
              ),
            ),
          );
          return Promise.resolve();
        },
        onMessage: (l) => {
          listener = l;
        },
        end: () => Promise.resolve(),
      });
    const service = new BrokerAdminService({
      url: 'mqtt://b',
      username: 'a',
      password: 'p',
      timeoutMs: 50,
      connect,
    });
    await expect(service.disableClient('dev-abc')).rejects.toThrow(/timed out/);
  });
});

describe('BrokerAdminService.ensureDeviceClient (seed)', () => {
  it('creates a missing client', async () => {
    const { service, sent } = fakeBroker(() => undefined);
    expect(await service.ensureDeviceClient('sim-door-01', 'pw')).toBe('created');
    expect(sent.map((s) => s.body.commands[0]?.command)).toEqual(['createClient']);
  });

  it('resets the password and re-enables a client that already exists', async () => {
    const { service, sent } = fakeBroker((command) =>
      command === 'createClient' ? 'Client already exists' : undefined,
    );
    expect(await service.ensureDeviceClient('sim-door-01', 'pw')).toBe('updated');
    expect(sent.map((s) => s.body.commands[0]?.command)).toEqual([
      'createClient',
      'setClientPassword',
      'enableClient',
    ]);
  });

  it('does not swallow other failures', async () => {
    const { service } = fakeBroker(() => 'Invalid role');
    await expect(service.ensureDeviceClient('sim-door-01', 'pw')).rejects.toThrow(/Invalid role/);
  });
});

describe('BrokerAdminService concurrency (one connection per username)', () => {
  it('serializes commands so two never hold the admin login at once', async () => {
    let live = 0;
    let maxLive = 0;
    const connect: BrokerConnect = () => {
      live++;
      maxLive = Math.max(maxLive, live);
      let listener: ((topic: string, payload: Uint8Array) => void) | undefined;
      const connection: AdminConnection = {
        subscribe: () => Promise.resolve(),
        publish: (_t, payload) => {
          const body = JSON.parse(payload) as Sent['body'];
          const correlationData = body.commands[0]!.correlationData;
          setTimeout(
            () =>
              listener?.(
                '$CONTROL/dynamic-security/v1/response',
                new TextEncoder().encode(JSON.stringify({ responses: [{ correlationData }] })),
              ),
            5,
          );
          return Promise.resolve();
        },
        onMessage: (l) => {
          listener = l;
        },
        end: () => {
          live--;
          return Promise.resolve();
        },
      };
      return Promise.resolve(connection);
    };
    const service = new BrokerAdminService({
      url: 'mqtt://broker',
      username: 'admin',
      password: 'pw',
      timeoutMs: 500,
      connect,
    });
    await Promise.all([
      service.enableClient('a'),
      service.enableClient('b'),
      service.enableClient('c'),
    ]);
    expect(maxLive).toBe(1);
  });

  it('retries on a fresh connection when the first one is dropped by another login', async () => {
    let attempts = 0;
    const connect: BrokerConnect = () => {
      attempts++;
      const first = attempts === 1;
      let listener: ((topic: string, payload: Uint8Array) => void) | undefined;
      let close: (() => void) | undefined;
      const connection: AdminConnection = {
        subscribe: () => Promise.resolve(),
        publish: (_t, payload) => {
          if (first) {
            queueMicrotask(() => close?.()); // kicked by a concurrent login (e.g. the seed)
          } else {
            const body = JSON.parse(payload) as Sent['body'];
            const correlationData = body.commands[0]!.correlationData;
            queueMicrotask(() =>
              listener?.(
                '$CONTROL/dynamic-security/v1/response',
                new TextEncoder().encode(JSON.stringify({ responses: [{ correlationData }] })),
              ),
            );
          }
          return Promise.resolve();
        },
        onMessage: (l) => {
          listener = l;
        },
        onClose: (l) => {
          close = l;
        },
        end: () => Promise.resolve(),
      };
      return Promise.resolve(connection);
    };
    const service = new BrokerAdminService({
      url: 'mqtt://broker',
      username: 'admin',
      password: 'pw',
      timeoutMs: 500,
      connect,
    });
    await service.enableClient('a');
    expect(attempts).toBe(2);
  });

  it('gives up after a few connection failures', async () => {
    const { service } = fakeBroker(() => undefined, { connectFails: true });
    await expect(service.enableClient('a')).rejects.toThrow(BrokerAdminError);
  });
});
