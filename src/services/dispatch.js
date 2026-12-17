const crypto = require('crypto');
const config = require('../config');
const { Rider, Delivery } = require('../models');
const { distanceKm, boundingBox } = require('../geo');
const realtime = require('../realtime');
const { conflict, notFound, forbidden, HttpError } = require('../errors');

/** Price and time for a trip, in minor units. */
function quote(pickup, dropoff) {
  const { baseFare, perKm, minimumFare, averageSpeedKmh, currency } = config.pricing;
  const km = Math.round(distanceKm(pickup, dropoff) * 10) / 10;
  const price = Math.max(minimumFare, Math.round((baseFare + km * perKm) / 1000) * 1000);
  return { distanceKm: km, price, currency, etaMinutes: Math.max(5, Math.round((km / averageSpeedKmh) * 60)) };
}

/**
 * Available riders near a point, nearest first. The database narrows the search to a box
 * around the point; exact distances are worked out here.
 */
async function nearbyRiders(point, { exclude = [], radiusKm = config.dispatch.radiusKm } = {}) {
  const box = boundingBox(point, radiusKm);
  const freshSince = new Date(Date.now() - config.dispatch.locationFreshSeconds * 1000);
  const riders = await Rider.find({
    status: 'available',
    user: { $nin: exclude },
    'location.lat': { $gte: box.minLat, $lte: box.maxLat },
    'location.lng': { $gte: box.minLng, $lte: box.maxLng },
    locationUpdatedAt: { $gte: freshSince },
  }).lean();
  return riders
    .map((r) => ({ ...r, distanceKm: distanceKm(point, r.location) }))
    .filter((r) => r.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

const statusPayload = (d) => ({ orderId: d.id, status: d.status, rider: d.rider, at: new Date().toISOString() });

/**
 * Offers a delivery to the nearest available rider who hasn't declined it. Claiming the rider
 * (available -> offered) is a conditional update, so two deliveries can't grab the same rider.
 */
async function offerNext(delivery) {
  const candidates = await nearbyRiders(delivery.pickup, { exclude: delivery.declinedBy });
  for (const candidate of candidates) {
    const claimed = await Rider.findOneAndUpdate({ _id: candidate._id, status: 'available' }, { $set: { status: 'offered' } }, { new: true });
    if (!claimed) continue;
    const expiresAt = new Date(Date.now() + config.dispatch.offerSeconds * 1000);
    const updated = await Delivery.findOneAndUpdate(
      { _id: delivery._id, status: 'searching', offer: null },
      { $set: { offer: { rider: claimed.user, expiresAt } } },
      { new: true }
    );
    if (!updated) {
      await Rider.updateOne({ _id: claimed._id, status: 'offered' }, { $set: { status: 'available' } });
      return Delivery.findById(delivery._id);
    }
    realtime.toUser(claimed.user, 'offer:new', {
      orderId: updated.id,
      pickup: updated.pickup,
      dropoff: updated.dropoff,
      distanceKm: updated.distanceKm,
      price: updated.price,
      currency: updated.currency,
      pickupDistanceKm: Math.round(candidate.distanceKm * 10) / 10,
      expiresAt,
    });
    return updated;
  }
  return Delivery.findById(delivery._id); // nobody free right now; the sweeper tries again
}

async function createDelivery(customer, { pickup, dropoff, note }) {
  const q = quote(pickup, dropoff);
  const delivery = await Delivery.create({
    customer: customer._id,
    pickup,
    dropoff,
    note: note || '',
    distanceKm: q.distanceKm,
    price: q.price,
    currency: q.currency,
    deliveryCode: String(crypto.randomInt(0, 10000)).padStart(4, '0'),
    timeline: [{ status: 'searching' }],
  });
  return offerNext(delivery);
}

async function releaseOffer(delivery, riderUserId, { declined }) {
  const update = { $set: { offer: null } };
  if (declined) update.$addToSet = { declinedBy: riderUserId };
  const updated = await Delivery.findOneAndUpdate({ _id: delivery._id, status: 'searching', 'offer.rider': riderUserId }, update, { new: true });
  await Rider.updateOne({ user: riderUserId, status: 'offered' }, { $set: { status: 'available' } });
  return updated;
}

async function accept(deliveryId, rider) {
  const now = new Date();
  const delivery = await Delivery.findOneAndUpdate(
    { _id: deliveryId, status: 'searching', 'offer.rider': rider._id, 'offer.expiresAt': { $gt: now } },
    { $set: { status: 'assigned', rider: rider._id, offer: null }, $push: { timeline: { status: 'assigned', at: now } } },
    { new: true }
  );
  if (!delivery) throw conflict('offer_unavailable', 'This offer has expired or was not for you.');
  await Rider.updateOne({ user: rider._id }, { $set: { status: 'busy' } });
  realtime.toOrder(delivery.id, 'order:status', statusPayload(delivery));
  return delivery;
}

async function decline(deliveryId, rider) {
  const delivery = await Delivery.findById(deliveryId);
  if (!delivery || !delivery.offer?.rider?.equals(rider._id)) throw notFound('No open offer for you on this delivery.');
  const released = await releaseOffer(delivery, rider._id, { declined: true });
  return released ? offerNext(released) : Delivery.findById(deliveryId);
}

// The only moves a delivery can make, and who makes them.
const MOVES = {
  pickup: { from: ['assigned'], to: 'picked_up', by: 'rider' },
  deliver: { from: ['picked_up'], to: 'delivered', by: 'rider' },
  cancel: { from: ['searching', 'assigned'], to: 'cancelled', by: 'customer' },
};

/**
 * Checks the delivery code, with a limit on tries so a rider can't guess their way through all
 * 10,000. Each try is counted before the code is compared, in one conditional update, so
 * requests sent at the same moment can't get extra guesses.
 */
async function checkCode(delivery, code) {
  const { codeAttempts, codeLockMinutes } = config.dispatch;
  const now = new Date();
  await Delivery.updateOne({ _id: delivery._id, codeRetryAt: { $lte: now } }, { $set: { codeAttempts: 0, codeRetryAt: null } });
  const counted = await Delivery.findOneAndUpdate(
    { _id: delivery._id, codeAttempts: { $not: { $gte: codeAttempts } } },
    { $inc: { codeAttempts: 1 }, $set: { codeRetryAt: new Date(now.getTime() + codeLockMinutes * 60 * 1000) } },
    { new: true }
  );
  if (!counted) {
    throw new HttpError(429, 'too_many_attempts', `Too many wrong codes. Wait up to ${codeLockMinutes} minutes, then try again.`);
  }
  if (code !== delivery.deliveryCode) {
    throw new HttpError(422, 'wrong_code', 'That delivery code is wrong. Ask the customer for the 4-digit code.');
  }
}

async function move(deliveryId, user, action, { code, reason } = {}) {
  const rule = MOVES[action];
  const delivery = await Delivery.findById(deliveryId);
  if (!delivery) throw notFound('No such delivery.');
  const mine = rule.by === 'rider' ? delivery.rider?.equals(user._id) : delivery.customer.equals(user._id);
  if (!mine) throw forbidden(`Only the ${rule.by} on this delivery can do that.`);
  if (!rule.from.includes(delivery.status)) {
    throw conflict('invalid_transition', `A delivery that is ${delivery.status.replace('_', ' ')} can't be moved to ${rule.to.replace('_', ' ')}.`);
  }
  if (action === 'deliver') await checkCode(delivery, code);

  const now = new Date();
  const set = { status: rule.to };
  if (action === 'cancel') Object.assign(set, { offer: null, cancelReason: reason || 'cancelled_by_customer' });
  const updated = await Delivery.findOneAndUpdate(
    { _id: delivery._id, status: delivery.status },
    { $set: set, $push: { timeline: { status: rule.to, at: now } } },
    { new: true }
  );
  if (!updated) throw conflict('changed', 'This delivery just changed. Fetch it and try again.');

  // Free the rider when the job ends.
  if (rule.to === 'delivered' || rule.to === 'cancelled') {
    const riderId = delivery.rider || delivery.offer?.rider;
    if (riderId) await Rider.updateOne({ user: riderId, status: { $in: ['busy', 'offered'] } }, { $set: { status: 'available' } });
  }
  realtime.toOrder(updated.id, 'order:status', statusPayload(updated));
  return updated;
}

/**
 * Housekeeping the server runs every few seconds: expired offers go to the next rider,
 * deliveries nobody has been offered get another try, and searches that run too long are cancelled.
 */
async function sweep(now = new Date()) {
  const expired = await Delivery.find({ status: 'searching', 'offer.expiresAt': { $lt: now } });
  for (const d of expired) {
    const released = await releaseOffer(d, d.offer.rider, { declined: true });
    if (released) await offerNext(released);
  }

  const timeoutAt = new Date(now.getTime() - config.dispatch.searchTimeoutMinutes * 60 * 1000);
  const stale = await Delivery.find({ status: 'searching', offer: null, createdAt: { $lt: timeoutAt } });
  for (const d of stale) {
    const cancelled = await Delivery.findOneAndUpdate(
      { _id: d._id, status: 'searching', offer: null },
      { $set: { status: 'cancelled', cancelReason: 'no_rider_available' }, $push: { timeline: { status: 'cancelled', at: now } } },
      { new: true }
    );
    if (cancelled) realtime.toOrder(cancelled.id, 'order:status', statusPayload(cancelled));
  }

  const waiting = await Delivery.find({ status: 'searching', offer: null });
  for (const d of waiting) await offerNext(d);
  return { expiredOffers: expired.length, cancelled: stale.length };
}

/** Rider location ping. If they are on a job, the customer sees it move. */
async function updateLocation(riderUser, { lat, lng }) {
  const rider = await Rider.findOneAndUpdate(
    { user: riderUser._id },
    { $set: { location: { lat, lng }, locationUpdatedAt: new Date() } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  const active = await Delivery.findOne({ rider: riderUser._id, status: { $in: ['assigned', 'picked_up'] } });
  if (active) realtime.toOrder(active.id, 'rider:location', { orderId: active.id, lat, lng, at: rider.locationUpdatedAt });
  return rider;
}

module.exports = { quote, nearbyRiders, offerNext, createDelivery, accept, decline, move, sweep, updateLocation };
