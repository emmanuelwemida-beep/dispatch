// Live updates over Socket.IO. Every socket authenticates with the same JWT as the REST API.
//
//   rooms     user:<id>   a person's own sockets (riders get offers here)
//             order:<id>  everyone watching one delivery (customer and rider)
//   client →  order:watch <id>  (ack { ok })
//   server →  offer:new, order:status, rider:location
const { Server } = require('socket.io');
const { userFromToken } = require('./auth');
const { Delivery } = require('./models');

let io = null;

function attach(httpServer) {
  io = new Server(httpServer, { cors: { origin: '*' } });

  io.use(async (socket, next) => {
    const user = await userFromToken(socket.handshake.auth?.token);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    return next();
  });

  io.on('connection', (socket) => {
    const { user } = socket.data;
    socket.join(`user:${user.id}`);

    socket.on('order:watch', async (orderId, ack = () => {}) => {
      const delivery = await Delivery.findById(orderId).catch(() => null);
      const allowed = delivery && (delivery.customer.equals(user._id) || delivery.rider?.equals(user._id));
      if (!allowed) return ack({ ok: false, error: 'not_found' });
      socket.join(`order:${orderId}`);
      return ack({ ok: true, status: delivery.status });
    });

    socket.on('order:unwatch', (orderId) => socket.leave(`order:${orderId}`));
  });

  return io;
}

const toUser = (userId, event, payload) => io?.to(`user:${userId}`).emit(event, payload);
const toOrder = (orderId, event, payload) => io?.to(`order:${orderId}`).emit(event, payload);

function close() {
  if (io) io.close();
  io = null;
}

module.exports = { attach, toUser, toOrder, close };
