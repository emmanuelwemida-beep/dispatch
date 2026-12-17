const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { PLACES, account, onlineRider, as, freshApp } = require('./helpers');
const { startTestDB, clearTestDB, stopTestDB, atomicUpdates } = require('./testdb');
const { sweep, quote } = require('../src/services/dispatch');
const mongoose = require('mongoose');
const { Delivery, Rider } = require('../src/models');

let app;
let customer;
before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  app = freshApp();
  customer = await account(app, 'customer', 'Amaka Obi');
});

const order = (from = PLACES.yaba, to = PLACES.lekki) => as(customer).post('/api/deliveries', { pickup: from, dropoff: to, note: 'Fragile: laptop' });
const offeredTo = async (id) => (await Delivery.findById(id)).offer?.rider?.toString() ?? null;

test('quotes are priced by distance, with a minimum fare', async () => {
  const far = quote(PLACES.yaba, PLACES.lekki);
  assert.ok(far.distanceKm > 12 && far.distanceKm < 14, `Yaba to Lekki is about 13 km (got ${far.distanceKm})`);
  assert.equal(far.price % 1000, 0, 'rounded to ₦10');
  assert.equal(far.currency, 'NGN');
  const tiny = quote(PLACES.yaba, { lat: 6.5096, lng: 3.3712 });
  assert.equal(tiny.price, 80000, 'minimum fare of ₦800');

  const res = await as(customer).post('/api/quotes', { pickup: PLACES.yaba, dropoff: PLACES.lekki });
  assert.deepEqual(res.body.quote, far);
});

test('a new delivery is offered to the nearest available rider', async () => {
  const near = await onlineRider(app, 'Near Rider', PLACES.ebuteMetta); // ~2.5 km from Yaba
  await onlineRider(app, 'Further Rider', PLACES.surulere); // ~2.6 km
  await onlineRider(app, 'Far Rider', PLACES.ikeja); // ~10 km, outside the 8 km radius
  const res = await order();
  assert.equal(res.status, 201);
  assert.equal(res.body.delivery.status, 'searching');
  assert.match(res.body.delivery.deliveryCode, /^\d{4}$/);
  assert.equal(await offeredTo(res.body.delivery.id), near.id);
  assert.equal((await Rider.findOne({ user: near.id })).status, 'offered');
});

test('offline riders and riders with a stale location are skipped', async () => {
  const offline = await onlineRider(app, 'Offline Rider', PLACES.yaba);
  await as(offline).patch('/api/riders/me/status', { status: 'offline' });
  const stale = await onlineRider(app, 'Stale Rider', PLACES.yaba);
  await Rider.updateOne({ user: stale.id }, { $set: { locationUpdatedAt: new Date(Date.now() - 10 * 60 * 1000) } });
  const good = await onlineRider(app, 'Good Rider', PLACES.surulere);

  const res = await order();
  assert.equal(await offeredTo(res.body.delivery.id), good.id);
});

test('when a rider declines, the next nearest gets the offer; when all decline, it waits', async () => {
  const first = await onlineRider(app, 'First', PLACES.ebuteMetta);
  const second = await onlineRider(app, 'Second', PLACES.surulere);
  const { delivery } = (await order()).body;

  assert.equal((await as(first).post(`/api/deliveries/${delivery.id}/decline`)).status, 200);
  assert.equal(await offeredTo(delivery.id), second.id);
  assert.equal((await Rider.findOne({ user: first.id })).status, 'available', 'declining frees the rider');

  await as(second).post(`/api/deliveries/${delivery.id}/decline`);
  const d = await Delivery.findById(delivery.id);
  assert.equal(d.status, 'searching');
  assert.equal(d.offer, null);
  assert.equal(d.declinedBy.length, 2);
});

test('an offer that times out moves on to the next rider', async () => {
  const slow = await onlineRider(app, 'Slow', PLACES.ebuteMetta);
  const next = await onlineRider(app, 'Next', PLACES.surulere);
  const { delivery } = (await order()).body;
  await Delivery.updateOne({ _id: delivery.id }, { $set: { 'offer.expiresAt': new Date(Date.now() - 1000) } });

  const accepted = await as(slow).post(`/api/deliveries/${delivery.id}/accept`);
  assert.equal(accepted.status, 409, 'too late');

  await sweep();
  assert.equal(await offeredTo(delivery.id), next.id);
});

test('only the rider with the offer can accept it, and a busy rider gets no new offers', async () => {
  const rider = await onlineRider(app, 'Rider', PLACES.ebuteMetta);
  const other = await onlineRider(app, 'Other', PLACES.ikeja);
  const { delivery } = (await order()).body;

  assert.equal((await as(other).post(`/api/deliveries/${delivery.id}/accept`)).status, 409);
  const ok = await as(rider).post(`/api/deliveries/${delivery.id}/accept`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.delivery.status, 'assigned');
  assert.equal(ok.body.delivery.deliveryCode, undefined, 'riders never see the code');

  const second = (await order(PLACES.ebuteMetta, PLACES.lekki)).body.delivery;
  assert.equal(await offeredTo(second.id), null, 'the only nearby rider is busy');
});

test('two deliveries created at the same moment never get the same rider', async (t) => {
  if (!(await atomicUpdates())) return t.skip('needs a real MongoDB (atomic updates); runs in CI and with npm test');
  const solo = await onlineRider(app, 'Solo', PLACES.ebuteMetta);
  const [a, b] = await Promise.all([order(), order()]);
  const offers = [await offeredTo(a.body.delivery.id), await offeredTo(b.body.delivery.id)].filter(Boolean);
  assert.deepEqual(offers, [solo.id]);
});

test('a delivery moves assigned → picked up → delivered, with the customer code', async () => {
  const rider = await onlineRider(app, 'Rider', PLACES.ebuteMetta);
  const { delivery } = (await order()).body;
  await as(rider).post(`/api/deliveries/${delivery.id}/accept`);

  const early = await as(rider).post(`/api/deliveries/${delivery.id}/deliver`, { code: delivery.deliveryCode });
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'invalid_transition');

  assert.equal((await as(rider).post(`/api/deliveries/${delivery.id}/pickup`)).body.delivery.status, 'picked_up');

  const wrong = delivery.deliveryCode === '0000' ? '1111' : '0000';
  const bad = await as(rider).post(`/api/deliveries/${delivery.id}/deliver`, { code: wrong });
  assert.equal(bad.status, 422);

  const done = await as(rider).post(`/api/deliveries/${delivery.id}/deliver`, { code: delivery.deliveryCode });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.delivery.timeline.map((t) => t.status), ['searching', 'assigned', 'picked_up', 'delivered']);
  assert.equal((await Rider.findOne({ user: rider.id })).status, 'available', 'free for the next job');
});

/** A delivery that has been picked up, and a way to try codes on it. */
async function pickedUp() {
  const rider = await onlineRider(app, 'Rider', PLACES.ebuteMetta);
  const { delivery } = (await order()).body;
  await as(rider).post(`/api/deliveries/${delivery.id}/accept`);
  await as(rider).post(`/api/deliveries/${delivery.id}/pickup`);
  const deliver = (code) => as(rider).post(`/api/deliveries/${delivery.id}/deliver`, { code });
  return { delivery, deliver, wrong: delivery.deliveryCode === '0000' ? '1111' : '0000' };
}

test('too many wrong delivery codes lock the delivery for a while, even for the right code', async () => {
  const { delivery, deliver, wrong } = await pickedUp();
  for (let i = 0; i < 5; i += 1) assert.equal((await deliver(wrong)).status, 422);

  const locked = await deliver(delivery.deliveryCode);
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'too_many_attempts');
  assert.equal((await Delivery.findById(delivery.id)).status, 'picked_up');

  // Once the wait is over, the right code works again.
  await Delivery.updateOne({ _id: delivery.id }, { $set: { codeRetryAt: new Date(Date.now() - 1000) } });
  assert.equal((await deliver(delivery.deliveryCode)).status, 200);
});

test('wrong codes sent at the same moment share one limit', async (t) => {
  if (!(await atomicUpdates())) return t.skip('needs a real MongoDB (atomic updates); runs with npm test');
  const { deliver, wrong } = await pickedUp();
  const statuses = (await Promise.all(Array.from({ length: 12 }, () => deliver(wrong)))).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 422).length, 5);
  assert.equal(statuses.filter((s) => s === 429).length, 7);
});

test('customers can cancel before pickup, which frees the rider', async () => {
  const rider = await onlineRider(app, 'Rider', PLACES.ebuteMetta);
  const { delivery } = (await order()).body;
  await as(rider).post(`/api/deliveries/${delivery.id}/accept`);

  const res = await as(customer).post(`/api/deliveries/${delivery.id}/cancel`, { reason: 'Changed my mind' });
  assert.equal(res.body.delivery.status, 'cancelled');
  assert.equal((await Rider.findOne({ user: rider.id })).status, 'available');

  const again = await as(customer).post(`/api/deliveries/${delivery.id}/cancel`, {});
  assert.equal(again.status, 409);
});

test('a search with no riders for too long is cancelled', async () => {
  const { delivery } = (await order()).body;
  // createdAt is immutable through Mongoose, so age the record with the raw driver.
  await Delivery.collection.updateOne({ _id: new mongoose.Types.ObjectId(delivery.id) }, { $set: { createdAt: new Date(Date.now() - 11 * 60 * 1000) } });
  await sweep();
  const d = await Delivery.findById(delivery.id);
  assert.equal(d.status, 'cancelled');
  assert.equal(d.cancelReason, 'no_rider_available');
});

test('a rider who comes online later picks up a waiting delivery on the next sweep', async () => {
  const { delivery } = (await order()).body;
  assert.equal(await offeredTo(delivery.id), null);
  const late = await onlineRider(app, 'Late', PLACES.yaba);
  await sweep();
  assert.equal(await offeredTo(delivery.id), late.id);
});

test('people can only see their own deliveries, and roles are enforced', async () => {
  const rider = await onlineRider(app, 'Rider', PLACES.ebuteMetta);
  const { delivery } = (await order()).body;
  const stranger = await account(app, 'customer', 'Stranger');
  assert.equal((await as(stranger).get(`/api/deliveries/${delivery.id}`)).status, 404);
  assert.equal((await as(rider).get(`/api/deliveries/${delivery.id}`)).status, 200, 'the offered rider can see it');
  assert.equal((await as(rider).post('/api/deliveries', { pickup: PLACES.yaba, dropoff: PLACES.lekki })).status, 403);
  assert.equal((await as(customer).post(`/api/deliveries/${delivery.id}/accept`)).status, 403);

  const nearby = await as(customer).get(`/api/riders/nearby?lat=${PLACES.yaba.lat}&lng=${PLACES.yaba.lng}`);
  assert.equal(nearby.status, 200);
  assert.equal(nearby.body.available, 0, 'the only rider is busy with an offer');
});
