const jwt = require('jsonwebtoken');
const config = require('./config');
const { User } = require('./models');
const { unauthorized, forbidden } = require('./errors');

const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

async function userFromToken(token) {
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    return await User.findById(payload.sub);
  } catch {
    return null;
  }
}

function requireUser(...roles) {
  return async (req, res, next) => {
    const [scheme, token] = String(req.get('authorization') || '').split(' ');
    const user = scheme === 'Bearer' && token ? await userFromToken(token) : null;
    if (!user) return next(unauthorized('Log in and send "Authorization: Bearer <token>".'));
    if (roles.length && !roles.includes(user.role)) return next(forbidden(`Only ${roles.join(' or ')} accounts can do this.`));
    req.user = user;
    return next();
  };
}

module.exports = { sign, userFromToken, requireUser };
