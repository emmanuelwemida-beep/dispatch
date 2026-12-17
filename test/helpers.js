process.env.NODE_ENV = 'test';

const request = require('supertest');
const { createApp } = require('../src/app');

// Real places in Lagos, so distances in the tests mean something.
const PLACES = {
  yaba: { lat: 6.5095, lng: 3.3711, address: 'Yaba' },
  ikeja: { lat: 6.6018, lng: 3.3515, address: 'Ikeja' },
  surulere: { lat: 6.4969, lng: 3.3481, address: 'Surulere' },
  ebuteMetta: { lat: 6.4875, lng: 3.3785, address: 'Ebute Metta' },
  lekki: { lat: 6.4474, lng: 3.4723, address: 'Lekki Phase 1' },
  ibadan: { lat: 7.3775, lng: 3.947, address: 'Ibadan' },
};

async function account(app, role, name) {
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`;
  const res = await request(app).post('/api/auth/register').send({ name, email, password: 'a-long-password', role });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return { token: res.body.token, id: res.body.user.id, name };
}

async function onlineRider(app, name, place) {
  const rider = await account(app, 'rider', name);
  await request(app).put('/api/riders/me/location').set('authorization', `Bearer ${rider.token}`).send({ lat: place.lat, lng: place.lng });
  await request(app).patch('/api/riders/me/status').set('authorization', `Bearer ${rider.token}`).send({ status: 'available' });
  return rider;
}

const as = (user) => ({
  get: (url) => request(globalThis.__app).get(url).set('authorization', `Bearer ${user.token}`),
  post: (url, body) => request(globalThis.__app).post(url).set('authorization', `Bearer ${user.token}`).send(body),
  put: (url, body) => request(globalThis.__app).put(url).set('authorization', `Bearer ${user.token}`).send(body),
  patch: (url, body) => request(globalThis.__app).patch(url).set('authorization', `Bearer ${user.token}`).send(body),
});

function freshApp() {
  globalThis.__app = createApp();
  return globalThis.__app;
}

module.exports = { request, PLACES, account, onlineRider, as, freshApp };
