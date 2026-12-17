const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { User, Rider, Delivery } = require('./models');
const dispatch = require('./services/dispatch');
const { sign, requireUser } = require('./auth');
const { validate } = require('./middleware');
const { notFound, unauthorized, conflict } = require('./errors');

const point = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().trim().max(200).optional(),
});

const schemas = {
  register: z.object({
    name: z.string().trim().min(2).max(80),
    email: z.email(),
    password: z.string().min(8).max(200),
    role: z.enum(['customer', 'rider']),
    phone: z.string().trim().max(20).optional(),
  }),
  login: z.object({ email: z.email(), password: z.string().min(1) }),
  quote: z.object({ pickup: point, dropoff: point }),
  delivery: z.object({ pickup: point, dropoff: point, note: z.string().max(500).optional() }),
  riderStatus: z.object({ status: z.enum(['available', 'offline']) }),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  near: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }),
  deliver: z.object({ code: z.string().regex(/^\d{4}$/, 'The delivery code is 4 digits.') }),
  cancel: z.object({ reason: z.string().max(200).optional() }),
};

const view = (d, user) => ({
  id: d.id,
  status: d.status,
  pickup: d.pickup,
  dropoff: d.dropoff,
  note: d.note,
  distanceKm: d.distanceKm,
  price: d.price,
  currency: d.currency,
  rider: d.rider,
  // The customer gives this code to the rider at the door. Riders never see it.
  deliveryCode: d.customer.equals(user._id) ? d.deliveryCode : undefined,
  offer: d.offer?.rider?.equals(user._id) ? { expiresAt: d.offer.expiresAt } : undefined,
  searching: d.status === 'searching' ? { offered: Boolean(d.offer) } : undefined,
  cancelReason: d.cancelReason,
  timeline: d.timeline,
  createdAt: d.createdAt,
});

function createRouter() {
  const r = express.Router();

  // ---- Accounts ----
  r.post('/auth/register', validate(schemas.register), async (req, res) => {
    const { password, ...fields } = req.body;
    const user = await User.create({ ...fields, passwordHash: await bcrypt.hash(password, 10) });
    if (user.role === 'rider') await Rider.create({ user: user._id });
    res.status(201).json({ token: sign(user), user: { id: user.id, name: user.name, role: user.role } });
  });

  r.post('/auth/login', validate(schemas.login), async (req, res) => {
    const user = await User.findOne({ email: req.body.email.toLowerCase() });
    if (!user || !(await bcrypt.compare(req.body.password, user.passwordHash))) throw unauthorized('Wrong email or password.');
    res.json({ token: sign(user), user: { id: user.id, name: user.name, role: user.role } });
  });

  // ---- Customers ----
  r.post('/quotes', requireUser(), validate(schemas.quote), (req, res) => {
    res.json({ quote: dispatch.quote(req.body.pickup, req.body.dropoff) });
  });

  r.get('/riders/nearby', requireUser('customer'), validate(schemas.near, 'query'), async (req, res) => {
    // Shows how busy the area is without exposing where individual riders are.
    const riders = await dispatch.nearbyRiders(req.validQuery);
    res.json({ available: riders.length, nearestKm: riders[0] ? Math.round(riders[0].distanceKm * 10) / 10 : null });
  });

  r.post('/deliveries', requireUser('customer'), validate(schemas.delivery), async (req, res) => {
    const delivery = await dispatch.createDelivery(req.user, req.body);
    res.status(201).json({ delivery: view(delivery, req.user) });
  });

  r.get('/deliveries', requireUser(), async (req, res) => {
    const filter = req.user.role === 'customer' ? { customer: req.user._id } : { rider: req.user._id };
    const list = await Delivery.find(filter).sort({ createdAt: -1 }).limit(50);
    res.json({ deliveries: list.map((d) => view(d, req.user)) });
  });

  r.get('/deliveries/:id', requireUser(), async (req, res) => {
    const d = await Delivery.findById(req.params.id);
    const allowed = d && (d.customer.equals(req.user._id) || d.rider?.equals(req.user._id) || d.offer?.rider?.equals(req.user._id));
    if (!allowed) throw notFound('No such delivery.');
    res.json({ delivery: view(d, req.user) });
  });

  r.post('/deliveries/:id/cancel', requireUser('customer'), validate(schemas.cancel), async (req, res) => {
    res.json({ delivery: view(await dispatch.move(req.params.id, req.user, 'cancel', req.body), req.user) });
  });

  // ---- Riders ----
  r.patch('/riders/me/status', requireUser('rider'), validate(schemas.riderStatus), async (req, res) => {
    const want = req.body.status;
    // Riders can't go offline (or be marked free) in the middle of an offer or a job.
    const rider = await Rider.findOneAndUpdate({ user: req.user._id, status: { $in: ['available', 'offline'] } }, { $set: { status: want } }, { new: true });
    if (!rider) throw conflict('on_a_job', 'Finish or decline your current delivery first.');
    res.json({ rider: { status: rider.status, location: rider.location } });
  });

  r.put('/riders/me/location', requireUser('rider'), validate(schemas.location), async (req, res) => {
    const rider = await dispatch.updateLocation(req.user, req.body);
    res.json({ rider: { status: rider.status, location: rider.location, updatedAt: rider.locationUpdatedAt } });
  });

  r.post('/deliveries/:id/accept', requireUser('rider'), async (req, res) => {
    res.json({ delivery: view(await dispatch.accept(req.params.id, req.user), req.user) });
  });

  r.post('/deliveries/:id/decline', requireUser('rider'), async (req, res) => {
    await dispatch.decline(req.params.id, req.user);
    res.json({ declined: true });
  });

  r.post('/deliveries/:id/pickup', requireUser('rider'), async (req, res) => {
    res.json({ delivery: view(await dispatch.move(req.params.id, req.user, 'pickup'), req.user) });
  });

  r.post('/deliveries/:id/deliver', requireUser('rider'), validate(schemas.deliver), async (req, res) => {
    res.json({ delivery: view(await dispatch.move(req.params.id, req.user, 'deliver', req.body), req.user) });
  });

  return r;
}

module.exports = { createRouter };
