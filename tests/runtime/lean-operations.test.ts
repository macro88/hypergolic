import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {finalizeEvent, generateSecretKey} from 'nostr-tools/pure';
import {createKeysSession} from '../../runtime/src/keys-adapter.ts';
import {CvmEndpoint} from '../../src/cvm/cvm-session.ts';
import {NappletHashMismatchError, verifyArtifact, verifyManifest} from '../../src/napplets/verified-artifact.ts';
import {loadTrace, sends} from '../reference-shell/trace.mts';

test('Lean keys preserves registration and duplicate-action replies with an unbound shortcut', () => {
  const {steps} = loadTrace('keys');
  const messages: object[] = [];
  const host = createKeysSession(message => messages.push(message), () => true);
  try {
    const first = steps[3];
    host.receive(first.input.msg);
    const [ack, bindings] = sends(first).map(row => row.msg);
    // defaultKey is a suggestion. This shell leaves Ctrl+S unbound.
    const {binding, ...unbound} = ack;
    assert.equal(binding, first.input.msg.action.defaultKey);
    assert.deepEqual(messages.splice(0), [unbound, {type: bindings.type, bindings: []}]);
    host.receive(steps[4].input.msg);
    assert.deepEqual(messages, []);
    host.receive(steps[5].input.msg);
    assert.deepEqual(messages, sends(steps[5]).map(row => row.msg));
  } finally { host.close(); }
});

type KeyReply = {binding?: string; error?: string; actionId?: string; id?: string};

test('an occupied combo stays unbound for another napplet and the registration still succeeds', () => {
  const firstMessages: KeyReply[] = [];
  const secondMessages: KeyReply[] = [];
  const first = createKeysSession(message => firstMessages.push(message as KeyReply), () => true);
  const second = createKeysSession(message => secondMessages.push(message as KeyReply), () => true);
  try {
    first.receive({type:'keys.registerAction', id:'one', action:{id:'save', label:'Save', defaultKey:'s'}});
    second.receive({type:'keys.registerAction', id:'two', action:{id:'search', label:'Search', defaultKey:'s'}});
    assert.equal(firstMessages[0]?.binding, 'S');
    assert.equal(secondMessages[0]?.error, undefined);
    assert.equal(secondMessages[0]?.binding, undefined);
    assert.equal(secondMessages[0]?.actionId, 'search');
    first.close();
    second.receive({type:'keys.registerAction', id:'three', action:{id:'open', label:'Open', defaultKey:'s'}});
    assert.equal(secondMessages.find(message => message.id === 'three')?.binding, 'S');
  } finally {
    first.close();
    second.close();
  }
});

type GuestSession = {receive(event: object): void; close(): void};
type CreateGuestPort = (...args: [
  object, object, object, readonly string[], () => string | undefined, (receipt: unknown) => void,
  object, () => void, () => void,
]) => GuestSession;

async function loadGuestPort(): Promise<{createGuestPort: CreateGuestPort; close(): Promise<void>}> {
  const runtimeDir = path.resolve(process.cwd(), 'runtime');
  const vite = await import(pathToFileURL(createRequire(path.join(runtimeDir, 'package.json')).resolve('vite')).href);
  const server = await vite.createServer({root: runtimeDir, configFile: false, logLevel: 'error',
    server: {middlewareMode: true, hmr: false, watch: null}, optimizeDeps: {noDiscovery: true}});
  const loaded = await server.ssrLoadModule('/src/guest-port.ts');
  return {createGuestPort: loaded.createGuestPort as CreateGuestPort, close: () => server.close()};
}

test('a pre-handoff window message removes the frame and a later hello does not bind', async () => {
  const {createGuestPort, close} = await loadGuestPort();
  try {
    const source = {};
    const frame = {isConnected: true, contentWindow: source};
    let failed = 0;
    let ready = 0;
    const guest = createGuestPort(frame, source, {bindPort() { throw new Error('bound a fault'); }},
      [], () => undefined, () => {}, {enforcePrivateChannel: true, checkpoint: undefined, keys: null, cvm: null, mesh: undefined, media: () => false},
      () => { ready += 1; }, () => { failed += 1; });
    guest.receive({isTrusted: true, source, origin: 'null', data: {type: 'napplet.ping'}, ports: []});
    assert.equal(failed, 1);
    const channel = new MessageChannel();
    guest.receive({isTrusted: true, source, origin: 'null', data: {type: 'napplet.hello'}, ports: [channel.port1]});
    assert.equal(ready, 0);
    channel.port1.close();
    channel.port2.close();
  } finally { await close(); }
});

test('a hello that presents an already-bound port removes the presenter and leaves the port open', async () => {
  const {createGuestPort, close} = await loadGuestPort();
  try {
    Object.assign(globalThis, {
      document: {hidden: false, addEventListener() {}, removeEventListener() {}},
      window: {setInterval() { return 0; }, clearInterval() {}},
    });
    const channel = new MessageChannel();
    let closed = false;
    const closePort = channel.port1.close.bind(channel.port1);
    channel.port1.close = () => { closed = true; closePort(); };
    const source = {};
    const frame = {isConnected: true, contentWindow: source};
    let ready = 0;
    const holder = createGuestPort(frame, source, {bindPort: () => () => {}}, [], () => undefined, () => {},
      {enforcePrivateChannel: true, checkpoint: undefined, keys: null, cvm: null, mesh: undefined, media: () => false}, () => { ready += 1; }, () => {});
    holder.receive({isTrusted: true, source, origin: 'null', data: {type: 'napplet.hello'}, ports: [channel.port1]});
    assert.equal(ready, 1);
    const presenter = {};
    const other = {isConnected: true, contentWindow: presenter};
    let failed = 0;
    const intruder = createGuestPort(other, presenter, {bindPort() { throw new Error('bound an occupied port'); }},
      [], () => undefined, () => {}, {enforcePrivateChannel: true, checkpoint: undefined, keys: null, cvm: null, mesh: undefined, media: () => false},
      () => { ready += 1; }, () => { failed += 1; });
    intruder.receive({isTrusted: true, source: presenter, origin: 'null', data: {type: 'napplet.hello'}, ports: [channel.port1]});
    assert.equal(failed, 1);
    assert.equal(ready, 1);
    assert.equal(closed, false);
    holder.close();
    channel.port2.close();
  } finally { await close(); }
});

test('Lean cvm returns a correlated unsupported registry-list reply', async () => {
  const step = loadTrace('cvm').steps[6];
  const scope = {endpoint: 'guest', generation: 'one', sourceRevision: 'one', epoch: 1, identity: '1'.repeat(64),
    publisher: '2'.repeat(64), appId: 'fixture', version: '3'.repeat(64), instance: 'one'};
  const endpoint = new CvmEndpoint(scope, {now: () => 0, assertCurrent() {},
    async review() {return assert.fail('Unsupported operation requested review');},
    async open() {return assert.fail('Unsupported operation opened a session');}});
  try { assert.deepEqual([await endpoint.dispatch(step.input.msg)], sends(step).map(row => row.msg)); }
  finally { endpoint.revoke(); }
});

test('Lean sha256 rejects artifact bytes that differ from the signed hash', async () => {
  const step = loadTrace('sha256').steps[3];
  const {manifest, bytes, w} = step.input;
  assert.deepEqual(step.outputs, [{t: 'rejected', w, error: {t: 'hashMismatch'}}]);
  // The upstream manifest is unsigned. Authenticate the same tags locally before checking the bytes.
  const event = finalizeEvent({kind: manifest.kind, tags: manifest.tags, content: manifest.content, created_at: 1}, generateSecretKey());
  const identifier = manifest.tags.find(([key]: string[]) => key === 'd')[1];
  const verified = await verifyManifest({kind: 35129, pubkey: event.pubkey, identifier, relayHints: []}, JSON.parse(JSON.stringify(event)));
  await assert.rejects(verifyArtifact(verified, Buffer.from(bytes, 'base64')), NappletHashMismatchError);
});
