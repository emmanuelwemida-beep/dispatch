const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { PLACES, account, onlineRider, as } = require('./helpers');
const { startTestDB, clearTestDB, stopTestDB } = require('./testdb');
const { createServer } = require('../src/app');
const realtime = require('../src/realtime');

let server;
let url;
const sockets = [];

before(async () => {
  await startTestDB();
  ({ server } = createServer());
  globalThis.__app = server;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  sockets.forEach((s) => s.close());
  realtime.close();
  server.close();
  await stopTestDB();
});
beforeEach(clearTestDB);

function socketFor(user) {
  const s = connect(url, { auth: { token: user?.token }, transports: ['websocket'], reconnection: false });
  sockets.push(s);
  return s;
}
const once = (socket, event) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no ${event} within 3s`)), 3000);
  socket.once(event, (payload) => {
    clearTimeout(t);
    resolve(payload);
  });
});
const connected = (s) => new Promise((resolve, reject) => {
  s.once('connect', resolve);
  s.once('connect_error', reject);
});

test('sockets without a valid token are refused', async () => {
  const s = socketFor({ token: 'not-a-token' });
  await assert.rejects(connected(s), /unauthorized/);
});

test('the nearest rider gets the offer live', async () => {
  const customer = await account(server, 'customer', 'Live Customer');
  const rider = await onlineRider(server, 'Live Rider', PLACES.ebuteMetta);
  const riderSocket = socketFor(rider);
  await connected(riderSocket);

  const offer = once(riderSocket, 'offer:new');
  const { delivery } = (await as(customer).post('/api/deliveries', { pickup: PLACES.yaba, dropoff: PLACES.lekki })).body;
  const payload = await offer;
  assert.equal(payload.orderId, delivery.id);
  assert.ok(payload.pickupDistanceKm > 0 && payload.pickupDistanceKm < 5);
  assert.equal(payload.price, delivery.price);
});

test('the customer watches status changes and the rider moving on the map', async () => {
  const customer = await account(server, 'customer', 'Watcher');
  const rider = await onlineRider(server, 'Moving Rider', PLACES.ebuteMetta);
  const { delivery } = (await as(customer).post('/api/deliveries', { pickup: PLACES.yaba, dropoff: PLACES.lekki })).body;

  const watcher = socketFor(customer);
  await connected(watcher);
  const ack = await watcher.emitWithAck('order:watch', delivery.id);
  assert.deepEqual(ack, { ok: true, status: 'searching' });

  const assigned = once(watcher, 'order:status');
  await as(rider).post(`/api/deliveries/${delivery.id}/accept`);
  assert.equal((await assigned).status, 'assigned');

  const moved = once(watcher, 'rider:location');
  await as(rider).put('/api/riders/me/location', { lat: 6.5001, lng: 3.3802 });
  const position = await moved;
  assert.deepEqual([position.lat, position.lng], [6.5001, 3.3802]);
});

test('nobody else can watch a delivery', async () => {
  const customer = await account(server, 'customer', 'Owner');
  const { delivery } = (await as(customer).post('/api/deliveries', { pickup: PLACES.yaba, dropoff: PLACES.lekki })).body;
  const nosy = await account(server, 'customer', 'Nosy');
  const s = socketFor(nosy);
  await connected(s);
  assert.deepEqual(await s.emitWithAck('order:watch', delivery.id), { ok: false, error: 'not_found' });
});
