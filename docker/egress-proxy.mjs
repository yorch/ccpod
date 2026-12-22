// The only way out of a container with `network.filter: hostname`: a forward
// proxy (CONNECT and plain HTTP) that lets listed host names through. The
// entrypoint runs it under its own uid and the firewall gives only that uid DNS
// and outbound access. Plain JavaScript for the image's Node.js, no dependencies.
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

const DEFAULT_PORTS = [80, 443];
const CONNECT_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 60_000;
const HALF_CLOSED_TIMEOUT_MS = 600_000;
const MAX_HELLO_BYTES = 65_536;
const MAX_LOGGED = 500;
// Meaningful to one hop only (RFC 9110, 7.6.1). `expect` was answered here.
const HOP_BY_HOP = new Set([
  'connection',
  'expect',
  'host',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function blockList(ranges) {
  const list = new net.BlockList();
  for (const range of ranges) {
    addRange(list, range);
  }
  return list;
}

function addRange(list, range) {
  const [address, bits] = range.split('/');
  const type = net.isIPv6(address) ? 'ipv6' : 'ipv4';
  if (bits === undefined) {
    list.addAddress(address, type);
  } else {
    list.addSubnet(address, Number(bits), type);
  }
}

function inList(list, address) {
  return list.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

const PRIVATE_V4 = blockList([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16', // Azure's host endpoint, on a public-looking address
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/3',
]);
const GLOBAL_V6 = blockList(['2000::/3']);
// Teredo and 6to4 carry an IPv4 address inside.
const TUNNEL_V6 = blockList(['2001::/32', '2002::/16']);

export function isPublicAddress(address) {
  return net.isIPv4(address)
    ? !inList(PRIVATE_V4, address)
    : inList(GLOBAL_V6, address) && !inList(TUNNEL_V6, address);
}

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const NAME_RE = new RegExp(`^(?:${LABEL}\\.)*${LABEL}$`);

function isHostName(name) {
  return (
    name.length <= 253 &&
    NAME_RE.test(name) &&
    // "127.1" and "0x7f.1" are addresses to the resolver.
    !/(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(name)
  );
}

function normalizeHost(host) {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
}

/** One `network.allow` entry as a rule, or null when it is not valid. */
export function parseAllowEntry(entry) {
  let host = entry.trim().toLowerCase();
  let port;
  const withPort = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(host);
  if (withPort) {
    host = withPort[1];
    port = Number(withPort[2]);
    if (port < 1 || port > 65_535) {
      return null;
    }
  }
  host = normalizeHost(host);
  const [address, bits, extra] = host.split('/');
  const family = net.isIP(address);
  if (family) {
    if (
      extra !== undefined ||
      (bits !== undefined &&
        (!/^\d{1,3}$/.test(bits) || Number(bits) > (family === 4 ? 32 : 128)))
    ) {
      return null;
    }
    return { addresses: blockList([host]), port };
  }
  const wildcard = host.startsWith('*.');
  const name = wildcard ? host.slice(2) : host;
  return isHostName(name) ? { name, port, wildcard } : null;
}

function permits(rules, host, port) {
  const isAddress = net.isIP(host) !== 0;
  if (!isAddress && !isHostName(host)) {
    return false;
  }
  return rules.some((rule) => {
    if (rule.port ? rule.port !== port : !DEFAULT_PORTS.includes(port)) {
      return false;
    }
    if (rule.addresses) {
      return isAddress && inList(rule.addresses, host);
    }
    return (
      !isAddress &&
      (rule.wildcard ? host.endsWith(`.${rule.name}`) : host === rule.name)
    );
  });
}

/**
 * What a TLS ClientHello asks for: undefined while `data` is incomplete, throws
 * when it is not a well-formed ClientHello.
 */
export function readClientHello(data) {
  let hello = Buffer.alloc(0);
  for (let at = 0; ; ) {
    if (hello.length >= 4) {
      if (hello[0] !== 1) {
        throw new Error('not a ClientHello');
      }
      const end = 4 + hello.readUIntBE(1, 3);
      if (hello.length >= end) {
        return parseClientHello(hello.subarray(4, end));
      }
    }
    if (data.length > at && data[at] !== 22) {
      throw new Error('not a TLS handshake');
    }
    if (data.length < at + 5) {
      return undefined;
    }
    const next = at + 5 + data.readUInt16BE(at + 3);
    if (next === at + 5) {
      throw new Error('empty TLS record');
    }
    if (data.length < next) {
      return undefined;
    }
    hello = Buffer.concat([hello, data.subarray(at + 5, next)]);
    at = next;
  }
}

function parseClientHello(body) {
  const read = reader(body);
  read.bytes(34); // version, random
  read.vector(1); // session id
  read.vector(2); // cipher suites
  read.vector(1); // compression methods
  let name;
  let encrypted = false;
  const extensions = reader(read.done() ? Buffer.alloc(0) : read.vector(2));
  while (!extensions.done()) {
    const type = extensions.number(2);
    const content = extensions.vector(2);
    if (type === 0) {
      const list = reader(reader(content).vector(2));
      const nameType = list.number(1);
      const value = list.vector(2).toString('latin1');
      // More than one name could be read differently by the server.
      if (name !== undefined || nameType !== 0 || !list.done()) {
        throw new Error('ambiguous server name');
      }
      name = normalizeHost(value);
    } else if (type === 0xfe0d || type === 0xffce) {
      encrypted = true;
    }
  }
  if (!read.done()) {
    throw new Error('trailing data');
  }
  return { encrypted, name };
}

function reader(data) {
  let at = 0;
  const bytes = (length) => {
    if (at + length > data.length) {
      throw new Error('truncated ClientHello');
    }
    at += length;
    return data.subarray(at - length, at);
  };
  const number = (size) => bytes(size).readUIntBE(0, size);
  return {
    bytes,
    done: () => at === data.length,
    number,
    vector: (size) => bytes(number(size)),
  };
}

class Refusal extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

export function createEgressProxy({
  allow,
  log = console.log,
  lookup = dnsLookup,
}) {
  const rules = [];
  for (const entry of allow) {
    const rule = parseAllowEntry(entry);
    if (rule) {
      rules.push(rule);
    } else {
      log(`ignoring invalid network.allow entry ${printable(entry)}`);
    }
  }

  // Each refusal once, and not without end: the container's user picks the
  // names, and the log is a file.
  const logged = new Set();
  const refused = (message) => {
    if (logged.size < MAX_LOGGED && !logged.has(message)) {
      logged.add(message);
      log(`${new Date().toISOString()} refused: ${message}`);
      if (logged.size === MAX_LOGGED) {
        log('too many different refusals; not logging any more');
      }
    }
  };

  /** The addresses to connect to; throws a Refusal when there are none. */
  async function resolve(host, port) {
    const target = `${printable(host)}:${port}`;
    if (!permits(rules, host, port)) {
      throw new Refusal(`${target} is not in network.allow`);
    }
    if (net.isIP(host)) {
      return [{ address: host, family: net.isIP(host) }];
    }
    let found;
    try {
      found = await lookup(host, { all: true });
    } catch {
      throw new Refusal(`cannot resolve ${host}`, 502);
    }
    // An allowed name must not become a way to the local network (or, by DNS
    // rebinding, to the container and cloud metadata services).
    const usable = found.filter(
      ({ address }) =>
        isPublicAddress(address) ||
        rules.some((r) => r.addresses && inList(r.addresses, address)) ||
        // Docker's name for the host; not from public DNS.
        (host === 'host.docker.internal' && !/^(?:127\.|::1$)/.test(address)),
    );
    if (usable.length === 0) {
      throw new Refusal(
        `${target} resolves to the non-public address ${found[0]?.address}, which is not in network.allow`,
      );
    }
    return usable;
  }

  async function dial(host, port) {
    const addresses = await resolve(host, port);
    return new Promise((done, fail) => {
      const socket = net.connect({
        allowHalfOpen: true,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 1000,
        host,
        keepAlive: true,
        // Connect to what was checked, not to a second DNS answer.
        lookup: (_host, options, callback) =>
          options.all
            ? callback(null, addresses)
            : callback(null, addresses[0].address, addresses[0].family),
        port,
      });
      const failed = () => {
        socket.destroy();
        fail(new Refusal(`cannot connect to ${host}:${port}`, 502));
      };
      const timer = setTimeout(failed, CONNECT_TIMEOUT_MS);
      socket.once('error', failed);
      socket.once('close', () => clearTimeout(timer));
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', failed);
        socket.on('error', () => socket.destroy());
        done(socket);
      });
    });
  }

  function report(err) {
    const refusal =
      err instanceof Refusal ? err : new Refusal('bad request', 400);
    refused(refusal.message);
    return { status: refusal.status, text: `ccpod: ${refusal.message}\n` };
  }

  async function onConnect(req, client, head) {
    client.on('error', () => client.destroy());
    let upstream;
    let host;
    let port;
    try {
      const target = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? '');
      if (!target) {
        throw new Refusal('malformed CONNECT target', 400);
      }
      host = normalizeHost(target[1]);
      port = Number(target[2]);
      // Requests inside a tunnel to port 80 could name any host. Clients can
      // send them to the proxy directly; `host:80` allows the tunnel.
      if (
        port === 80 &&
        permits(rules, host, port) &&
        !permits(
          rules.filter((rule) => rule.port),
          host,
          port,
        )
      ) {
        throw new Refusal(
          `CONNECT to ${printable(host)}:80; use a plain HTTP proxy request, or allow '${printable(host)}:80'`,
        );
      }
      upstream = await dial(host, port);
    } catch (err) {
      const { status, text } = report(err);
      client.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`,
      );
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    link(client, upstream);
    upstream.pipe(client);
    if (net.isIP(host)) {
      upstream.write(head);
      client.pipe(upstream);
    } else {
      checkTls(client, upstream, head, host, port);
    }
  }

  // Pass the client's side on once its ClientHello names the host it asked for:
  // on a CDN the same address serves other sites too. Always on 443; on other
  // ports, which are only open when listed, when the client speaks TLS.
  function checkTls(client, upstream, head, host, port) {
    let data = head;
    const required = port === 443;
    // Elsewhere the server may be the one to speak first.
    const timer = required
      ? setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS)
      : undefined;
    client.once('close', () => clearTimeout(timer));
    const settle = () => {
      clearTimeout(timer);
      client.removeListener('data', onData);
      client.removeListener('end', check);
    };
    const refuse = (reason) => {
      settle();
      refused(`${host}:${port}: ${reason}`);
      upstream.destroy();
      // TLS alert: fatal, unrecognized_name.
      client.end(Buffer.from([0x15, 3, 1, 0, 2, 2, 112]));
    };
    const check = () => {
      if (data.length === 0 && (required || !client.readableEnded)) {
        if (client.readableEnded) {
          client.destroy(); // an unused connection
        }
        return;
      }
      if (required || data[0] === 22) {
        let hello;
        try {
          hello = readClientHello(data);
        } catch (err) {
          refuse(`not a valid TLS connection (${err.message})`);
          return;
        }
        if (!hello) {
          if (client.readableEnded || data.length > MAX_HELLO_BYTES) {
            refuse('not a valid TLS connection (no ClientHello)');
          }
          return;
        }
        if (hello.name !== host) {
          refuse(
            `the TLS server name is ${hello.name ? printable(hello.name) : 'missing'}`,
          );
          return;
        }
        if (hello.encrypted) {
          refuse('encrypted ClientHello (ECH) hides the real server name');
          return;
        }
      }
      settle();
      client.pause();
      upstream.write(data);
      if (client.readableEnded) {
        upstream.end();
      } else {
        client.pipe(upstream);
      }
    };
    const onData = (chunk) => {
      data = Buffer.concat([data, chunk]);
      check();
    };
    client.on('data', onData);
    client.on('end', check);
    check();
  }

  async function onRequest(req, res) {
    let upstream;
    try {
      const url = URL.parse(req.url ?? '');
      if (url?.protocol !== 'http:') {
        throw new Refusal(
          'this is an HTTP proxy; it takes http:// URLs and CONNECT',
          400,
        );
      }
      const port = Number(url.port || 80);
      const socket = await dial(normalizeHost(url.hostname), port);
      if (res.destroyed) {
        socket.destroy();
        return;
      }
      const headers = forwardable(req);
      headers.Host = url.host;
      if (req.headers['transfer-encoding']) {
        headers['Transfer-Encoding'] = 'chunked';
      }
      upstream = http.request({
        createConnection: () => socket,
        headers,
        method: req.method,
        path: url.pathname + url.search,
      });
    } catch (err) {
      const { status, text } = report(err);
      res.writeHead(status, {
        Connection: 'close',
        'Content-Type': 'text/plain',
      });
      res.end(text);
      return;
    }
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502, { Connection: 'close' });
        res.end('ccpod: the server closed the connection\n');
      }
    });
    upstream.on('response', (reply) => {
      res.writeHead(reply.statusCode, reply.statusMessage, forwardable(reply));
      res.flushHeaders();
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    req.pipe(upstream);
  }

  // No 'upgrade' listener: Node then treats such a request as a plain one.
  const server = http.createServer({ requestTimeout: 0 });
  server.on('connect', onConnect);
  server.on('request', onRequest);
  return server;
}

function forwardable(message) {
  const listed = (message.headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  const headers = {};
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i];
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP.has(lower) && !listed.includes(lower)) {
      headers[lower] = [...(headers[lower] ?? []), message.rawHeaders[i + 1]];
    }
  }
  return headers;
}

/** Close each side with the other. */
function link(a, b) {
  for (const [one, other] of [
    [a, b],
    [b, a],
  ]) {
    // After what was already written to it, that is.
    one.on('close', () => other.destroySoon());
    one.on('end', () => {
      other.setTimeout(HALF_CLOSED_TIMEOUT_MS, () => other.destroy());
    });
  }
}

/** Names come from the container's user and end up in a terminal. */
function printable(text) {
  return text.replace(/[^\x21-\x7e]/g, '?').slice(0, 260);
}

if (import.meta.main) {
  const server = createEgressProxy({
    allow: (process.env.CCPOD_ALLOWED_HOSTNAMES ?? '')
      .split(',')
      .filter(Boolean),
  });
  server.on('error', (err) => {
    console.log(err.message);
    process.exit(1);
  });
  // The entrypoint waits for this line.
  server.listen(Number(process.env.CCPOD_EGRESS_PORT), '127.0.0.1', () =>
    console.log('ready'),
  );
}
