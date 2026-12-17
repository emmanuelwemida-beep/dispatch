const mongoose = require('mongoose');

const { Schema, model } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const point = new Schema({ lat: { type: Number, required: true }, lng: { type: Number, required: true }, address: String }, { _id: false });

const User = model(
  'User',
  new Schema(
    {
      name: { type: String, required: true, trim: true },
      email: { type: String, required: true, unique: true, lowercase: true, trim: true },
      passwordHash: { type: String, required: true },
      role: { type: String, enum: ['customer', 'rider'], required: true },
      phone: { type: String, default: null },
    },
    { timestamps: true }
  )
);

// A rider's live state. `status` is only changed with conditional updates, so a rider can
// never be offered or given two deliveries at once.
const riderSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, unique: true },
    status: { type: String, enum: ['offline', 'available', 'offered', 'busy'], default: 'offline' },
    location: { type: point, default: null },
    locationUpdatedAt: { type: Date, default: null },
    vehicle: { type: String, default: 'motorbike' },
  },
  { timestamps: true }
);
riderSchema.index({ status: 1, 'location.lat': 1, 'location.lng': 1 });
const Rider = model('Rider', riderSchema);

const STATUSES = ['searching', 'assigned', 'picked_up', 'delivered', 'cancelled'];

const deliverySchema = new Schema(
  {
    customer: { type: ObjectId, ref: 'User', required: true, index: true },
    pickup: { type: point, required: true },
    dropoff: { type: point, required: true },
    note: { type: String, default: '' },
    distanceKm: { type: Number, required: true },
    price: { type: Number, required: true },
    currency: { type: String, required: true },
    status: { type: String, enum: STATUSES, default: 'searching', index: true },
    rider: { type: ObjectId, ref: 'User', default: null, index: true },
    offer: {
      type: new Schema({ rider: { type: ObjectId, ref: 'User' }, expiresAt: Date }, { _id: false }),
      default: null,
    },
    declinedBy: [{ type: ObjectId, ref: 'User' }],
    // Shown only to the customer; the rider must enter it at the door to complete the delivery.
    deliveryCode: { type: String, required: true },
    // Tries at the code since the last reset, and when the count resets.
    codeAttempts: { type: Number, default: 0 },
    codeRetryAt: { type: Date, default: null },
    cancelReason: { type: String, default: null },
    timeline: [{ _id: false, status: String, at: { type: Date, default: Date.now } }],
  },
  { timestamps: true }
);
const Delivery = model('Delivery', deliverySchema);

module.exports = { User, Rider, Delivery, STATUSES };
