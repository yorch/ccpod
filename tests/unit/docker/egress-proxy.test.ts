import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import net, { type AddressInfo, type Server } from 'node:net';
import tls from 'node:tls';
import {
  createEgressProxy,
  isPublicAddress,
  parseAllowEntry,
  readClientHello,
} from '../../../docker/egress-proxy.mjs';
import { isHostnameAllowEntry } from '../../../src/config/schema.ts';

const closers: Array<() => unknown> = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** Everything a real TLS client sends first when asked for `servername`. */
async function clientHello(servername: string): Promise<Buffer> {
  const { promise, resolve } = Promise.withResolvers<Buffer>();
  const port = await listen(
    net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', (data) => {
        resolve(data);
        socket.destroy();
      });
    }),
  );
  const client = tls.connect({ host: '127.0.0.1', port, servername });
  client.on('error', () => {});
  return promise;
}

function vector(size: number, data: Buffer): Buffer {
  const length = Buffer.alloc(size);
  length.writeUIntBE(data.length, 0, size);
  return Buffer.concat([length, data]);
}

function buildHello(extensions: Array<[number, Buffer]>): Buffer {
  const body = Buffer.concat([
    Buffer.alloc(34, 3),
    vector(1, Buffer.alloc(0)),
    vector(2, Buffer.from([0x13, 0x01])),
    vector(1, Buffer.from([0])),
    vector(
      2,
      Buffer.concat(
        extensions.flatMap(([type, data]) => [
          Buffer.from([type >> 8, type & 255]),
          vector(2, data),
        ]),
      ),
    ),
  ]);
  const handshake = Buffer.concat([Buffer.from([1]), vector(3, body)]);
  return Buffer.concat([Buffer.from([22, 3, 1]), vector(2, handshake)]);
}

const sni = (...names: string[]) =>
  vector(
    2,
    Buffer.concat(
      names.flatMap((n) => [Buffer.from([0]), vector(2, Buffer.from(n))]),
    ),
  );

describe('allow-list entries', () => {
  // The CLI validates with its own copy of these rules.
  const valid = [
    'example.com',
    'Example.COM',
    'a_b.example.com',
    '*.example.com',
    '*.example.com:8443',
    'example.com:22',
    'localhost',
    '10.0.0.5',
    '10.0.0.0/8',
    '10.0.0.5:5432',
    '2001:db8::1',
    '2001:db8::/32',
    '[2001:db8::1]:443',
  ];
  const invalid = [
    '',
    '*',
    '*.*.com',
    'a.*.com',
    'https://example.com',
    'example.com/path',
    'example.com:0',
    'example.com:99999',
    'a,b',
    'a b',
    '-a.com',
    '127.1',
    '0x7f.1',
    '10.0.0.0/33',
    '10.0.0.0/8/8',
    '[2001:db8::1]:x',
  ];

  it.each(valid)('accepts %s', (entry) => {
    expect(parseAllowEntry(entry)).not.toBeNull();
    expect(isHostnameAllowEntry(entry)).toBe(true);
  });

  it.each(invalid)('rejects %p', (entry) => {
    expect(parseAllowEntry(entry)).toBeNull();
    expect(isHostnameAllowEntry(entry)).toBe(false);
  });
});

describe('isPublicAddress', () => {
  it.each(['1.1.1.1', '172.32.0.1', '2606:4700::1111'])('%s: yes', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.100.100.200',
    '127.0.0.11',
    '168.63.129.16',
    '169.254.169.254',
    '172.17.0.1',
    '192.168.1.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'fd00:ec2::254',
    'fe80::1',
  ])('%s: no', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe('readClientHello', () => {
  it('reads the name a real client sends, however it is cut up', async () => {
    const hello = await clientHello('good.test');
    expect(readClientHello(hello).name).toBe('good.test');
    for (let length = 0; length < hello.length; length += 7) {
      expect(readClientHello(hello.subarray(0, length))).toBeUndefined();
    }
    // The same handshake message in many small records.
    const message = hello.subarray(5);
    const records: Buffer[] = [];
    for (let at = 0; at < message.length; at += 50) {
      records.push(
        Buffer.from([22, 3, 1]),
        vector(2, message.subarray(at, at + 50)),
      );
    }
    expect(readClientHello(Buffer.concat(records)).name).toBe('good.test');
  });

  it('reports a missing name and an encrypted ClientHello', () => {
    expect(readClientHello(buildHello([]))).toEqual({
      encrypted: false,
      name: undefined,
    });
    expect(
      readClientHello(
        buildHello([
          [0, sni('good.test')],
          [0xfe0d, Buffer.alloc(8)],
        ]),
      ),
    ).toEqual({ encrypted: true, name: 'good.test' });
  });

  it('rejects anything a server could read differently', () => {
    const twice: Array<[number, Buffer]> = [
      [0, sni('good.test')],
      [0, sni('bad.test')],
    ];
    expect(() => readClientHello(buildHello(twice))).toThrow('ambiguous');
    expect(() =>
      readClientHello(buildHello([[0, sni('good.test', 'bad.test')]])),
    ).toThrow('ambiguous');
    expect(() => readClientHello(Buffer.from('GET / HTTP/1.1\r\n'))).toThrow();
    const cut = buildHello([[0, sni('good.test')]]);
    cut.writeUInt16BE(0xffff, 5 + 4 + 34 + 1);
    expect(() => readClientHello(cut)).toThrow('truncated');
  });
});

describe('proxy', () => {
  let logs: string[];
  let lookups: string[];
  let received: Buffer[];
  let echo: number;
  let web: number;

  beforeEach(async () => {
    logs = [];
    lookups = [];
    received = [];
    echo = await listen(
      net.createServer({ allowHalfOpen: true }, (socket) => {
        socket.on('error', () => {});
        socket.on('data', (data) => {
          received.push(data);
          socket.write(data);
        });
        socket.on('end', () => socket.end('bye'));
      }),
    );
    web = await listen(
      http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          res.setHeader('Connection', 'close');
          res.end(
            JSON.stringify({
              auth: req.headers['proxy-authorization'],
              body,
              host: req.headers.host,
              url: req.url,
            }),
          );
        });
      }),
    );
  });

  async function start(allow: string[], address = '127.0.0.1') {
    return listen(
      createEgressProxy({
        allow,
        log: (line: string) => logs.push(line),
        lookup: async (host: string) => {
          lookups.push(host);
          return [{ address, family: 4 }];
        },
      }),
    );
  }

  /** Send `parts` one after the other's answer; resolves with all output. */
  async function talk(port: number, parts: Array<Buffer | string>) {
    const socket = net.connect({
      allowHalfOpen: true,
      host: '127.0.0.1',
      port,
    });
    socket.on('error', () => {});
    let out = '';
    const { promise, resolve } = Promise.withResolvers<string>();
    const next = () => {
      const part = parts.shift();
      if (part === undefined) {
        socket.end();
      } else {
        socket.write(part);
      }
    };
    socket.on('data', (data) => {
      out += data.toString('latin1');
      next();
    });
    socket.on('close', () => resolve(out));
    socket.on('end', () => socket.end());
    next();
    return promise;
  }

  const connect = (target: string) =>
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;

  it('tunnels to a listed host and port, and passes on a half-close', async () => {
    const proxy = await start([`good.test:${echo}`, '127.0.0.1']);
    const out = await talk(proxy, [connect(`good.test:${echo}`), 'ping']);
    expect(out).toStartWith('HTTP/1.1 200');
    expect(out).toEndWith('pingbye');
    expect(logs).toEqual([]);
  });

  it('refuses other hosts and ports without looking them up', async () => {
    const proxy = await start([`good.test:${echo}`, '*.wild.test']);
    for (const target of [
      `bad.test:${echo}`,
      'good.test:443',
      'wild.test:443',
      'notwild.test:443',
      `127.0.0.1:${echo}`,
      `[::1]:${echo}`,
      'secret.bad.test:443',
    ]) {
      expect(await talk(proxy, [connect(target)])).toStartWith('HTTP/1.1 403');
    }
    expect(lookups).toEqual([]);
    expect(logs).toHaveLength(7);
    expect(logs[0]).toContain(`bad.test:${echo} is not in network.allow`);
  });

  it('refuses a listed name with a private address, unless that is listed', async () => {
    const proxy = await start([`good.test:${echo}`]);
    const out = await talk(proxy, [connect(`good.test:${echo}`)]);
    expect(out).toStartWith('HTTP/1.1 403');
    expect(out).toContain('non-public address 127.0.0.1');
    expect(received).toEqual([]);
  });

  it('checks the TLS server name before anything reaches the server', async () => {
    const proxy = await start([`good.test:${echo}`, '127.0.0.1']);
    const target = connect(`good.test:${echo}`);
    const bad = await talk(proxy, [target, await clientHello('bad.test')]);
    // An unrecognized_name alert.
    expect(bad).toEndWith('\x15\x03\x01\x00\x02\x02\x70');
    expect(received).toEqual([]);
    expect(logs.join()).toContain('the TLS server name is bad.test');

    const hello = await clientHello('good.test');
    await talk(proxy, [target, hello]);
    expect(Buffer.concat(received)).toEqual(hello);
  });

  it('allows a tunnel to port 80 only when it is listed for that host', async () => {
    const proxy = await start(['good.test', 'other.test:80']);
    expect(await talk(proxy, [connect('good.test:80')])).toContain(
      "allow 'good.test:80'",
    );
    expect(lookups).toEqual([]);
  });

  it('forwards plain requests under the name in the URL', async () => {
    const proxy = await start([`good.test:${web}`, '127.0.0.1']);
    const send = (url: string) =>
      talk(proxy, [
        `POST ${url} HTTP/1.1\r\nHost: bad.test\r\nProxy-Authorization: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n`,
      ]);
    const out = await send(`http://good.test:${web}/a?b=c`);
    expect(out).toStartWith('HTTP/1.1 200');
    expect(out).toContain(`"host":"good.test:${web}"`);
    expect(out).toContain('"url":"/a?b=c"');
    expect(out).toContain('"body":"hi"');
    expect(out).not.toContain('"auth"');

    expect(await send(`http://good.test@bad.test:${web}/`)).toStartWith(
      'HTTP/1.1 403',
    );
    expect(await send('/')).toStartWith('HTTP/1.1 400');
  });

  it('logs each refusal once, and only so many', async () => {
    const proxy = await start(['good.test']);
    await talk(proxy, [connect('a.test:443')]);
    await talk(proxy, [connect('a.test:443')]);
    expect(logs).toHaveLength(1);
    await Promise.all(
      Array.from({ length: 520 }, (_, i) =>
        talk(proxy, [connect(`x${i}.test:443`)]),
      ),
    );
    expect(logs).toHaveLength(501);
  });
});
