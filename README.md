# Dispatch

**The backend for an on-demand delivery app.** Customers request a delivery; Dispatch prices it by distance, offers it to the nearest free rider, moves on if they decline or don't answer in 30 seconds, and streams the rider's position to the customer's map until a 4-digit code confirms the drop-off.

Built with Node.js, Express 5, MongoDB and Socket.IO.

---

## What it does

| For customers | For riders | Behind the scenes |
|---|---|---|
| Instant price quote by distance | Live job offers with pickup distance and fare | Nearest-rider matching within a radius |
| See how many riders are nearby | 30 seconds to accept or decline | Timed-out offers go to the next rider |
| Live tracking on a map | Go online / offline | A rider can never hold two jobs |
| A delivery code only they know | Pickup → deliver with the code | Searches with no rider are cancelled after 10 minutes |

## How a delivery flows

```mermaid
stateDiagram-v2
    [*] --> searching: customer requests
    searching --> searching: rider declines / offer times out → next nearest rider
    searching --> assigned: rider accepts within 30 s
    searching --> cancelled: customer cancels, or no rider in 10 min
    assigned --> picked_up: rider collects the package
    assigned --> cancelled: customer cancels
    picked_up --> delivered: rider enters the customer's 4-digit code
    delivered --> [*]
    cancelled --> [*]
```

Every move is checked: a rider can't mark a delivery delivered before pickup, a customer can't cancel once the package is on its way, and each step is written to the delivery's timeline.

## Design decisions

- **No double-booking.** A rider's state (`offline → available → offered → busy`) only changes through conditional updates (`status: 'available'` in the filter). Two deliveries created at the same moment can't both claim the same rider; the loser moves on to the next one.
- **Finding the nearest rider.** The query narrows the search to a lat/lng box around the pickup, using a compound index on status and coordinates, and the exact distance is calculated with the haversine formula. Riders whose last location ping is older than 2 minutes are ignored, so a rider whose phone died isn't offered jobs. At larger scale the same function can switch to a MongoDB `2dsphere` index and `$near`.
- **Offers that expire.** Each offer has an `expiresAt`. A sweeper running every few seconds hands expired offers to the next rider, retries deliveries that are still waiting, and cancels searches that ran too long.
- **Proof of delivery.** A random 4-digit code is shown only to the customer. The rider can't complete the delivery without it, and after 5 wrong codes they have to wait 15 minutes, so the code can't be guessed by trying them all.
- **One login for REST and WebSockets.** Socket.IO connections authenticate with the same JWT, and a socket can only watch deliveries its user is part of.
- **Privacy.** `/api/riders/nearby` tells a customer how many riders are free and how far the nearest is, never where individual riders are.

## Quick start

```bash
git clone https://github.com/emmanuelwemida-beep/dispatch.git
cd dispatch
npm install
```

Create a `.env` file in the project folder with the two required settings:

```bash
MONGODB_URI=mongodb://127.0.0.1:27017/dispatch
JWT_SECRET=use-a-long-random-string-here
```

Everything else (pricing, search radius, offer time, code limits) has a default in `src/config.js`. Then start it:

```bash
npm run dev               # REST and Socket.IO on http://localhost:4200
```

```bash
# A rider signs up, shares their location and goes online
curl -X POST localhost:4200/api/auth/register -H "Content-Type: application/json" \
  -d '{"name":"Musa","email":"musa@example.com","password":"a-long-password","role":"rider"}'
curl -X PUT localhost:4200/api/riders/me/location -H "Authorization: Bearer $RIDER" -H "Content-Type: application/json" \
  -d '{"lat":6.4875,"lng":3.3785}'
curl -X PATCH localhost:4200/api/riders/me/status -H "Authorization: Bearer $RIDER" -H "Content-Type: application/json" \
  -d '{"status":"available"}'

# A customer requests a delivery from Yaba to Lekki
curl -X POST localhost:4200/api/deliveries -H "Authorization: Bearer $CUSTOMER" -H "Content-Type: application/json" \
  -d '{"pickup":{"lat":6.5095,"lng":3.3711,"address":"Yaba"},"dropoff":{"lat":6.4474,"lng":3.4723,"address":"Lekki Phase 1"}}'
```

### Live updates (Socket.IO)

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:4200', { auth: { token } });

// Riders: new job offers
socket.on('offer:new', ({ orderId, pickupDistanceKm, price, expiresAt }) => { /* show the offer */ });

// Customers: watch one delivery
const { ok } = await socket.emitWithAck('order:watch', deliveryId);
socket.on('order:status', ({ status }) => { /* assigned, picked_up, delivered, cancelled */ });
socket.on('rider:location', ({ lat, lng }) => { /* move the pin on the map */ });
```

## API

| Method | Path | Who | What it does |
|---|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | Anyone | Customer or rider account, returns a token |
| POST | `/api/quotes` | Signed in | Price, distance and ETA for a trip |
| GET | `/api/riders/nearby?lat=&lng=` | Customer | How many riders are free nearby |
| POST | `/api/deliveries` | Customer | Request a delivery (dispatch starts at once) |
| GET | `/api/deliveries`, `/api/deliveries/:id` | Customer / rider | Your deliveries, with timeline |
| POST | `/api/deliveries/:id/cancel` | Customer | Cancel before pickup |
| PATCH | `/api/riders/me/status` | Rider | `available` or `offline` |
| PUT | `/api/riders/me/location` | Rider | Location ping (streams to the customer during a job) |
| POST | `/api/deliveries/:id/accept`, `/decline` | Rider | Answer an offer |
| POST | `/api/deliveries/:id/pickup` | Rider | Package collected |
| POST | `/api/deliveries/:id/deliver` | Rider | Complete with the customer's code: `{ "code": "4821" }` |

## Tests

```bash
npm test
```

18 integration tests use real Lagos coordinates (Yaba, Ebute Metta, Surulere, Ikeja, Lekki) to check pricing, nearest-rider selection, skipping offline and stale riders, decline and timeout hand-offs, no double-booking, the state machine, the delivery code and its limit on wrong tries, cancellation and live Socket.IO events. They run against a throwaway in-memory MongoDB.

## Run with Docker

```bash
# needs the .env file from Quick start
docker compose up --build # the API and a MongoDB, together
```

The image installs production dependencies only, runs as a non-root user and has a health check.

## Production details

- **Request logging:** structured JSON logs (pino). Every request gets an id, returned in the `X-Request-Id` header and in 500 error bodies, so a bug report can be matched to its log line. Authorization headers and webhook signatures are never logged.
- **Fails fast:** the server refuses to start, with a clear message, if a required setting is missing from `.env`.
- **Code quality:** ESLint (`npm run lint`).
- **Graceful shutdown:** on SIGTERM it stops background jobs, finishes open requests and closes the database connection.

## Deploy on Render

**New → Blueprint** on Render, pick this repo and fill in `MONGODB_URI`. Render supports WebSockets, so Socket.IO works on the same URL.

## Project structure

```
src/
  app.js                 Express app and HTTP server with Socket.IO attached
  server.js              Starts the server and the dispatch sweeper
  routes.js              Endpoints and validation
  services/dispatch.js   Quotes, matching, offers, state machine, sweeper, location
  realtime.js            Socket.IO auth, rooms and events
  geo.js                 Haversine distance and bounding box
  models.js              User, Rider, Delivery
test/                    Integration and Socket.IO tests
```

## Author

Built by **Wemida Emmanuel Omoniyi**, backend developer (Node.js, Express, MongoDB).

- Case study: https://wemida-emmanuel.vercel.app/projects/dispatch
- Portfolio: https://wemida-emmanuel.vercel.app
- GitHub: https://github.com/emmanuelwemida-beep
- Email: darewemida@gmail.com

## License

MIT © Wemida Emmanuel Omoniyi
