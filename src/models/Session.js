import mongoose from 'mongoose';

const sessionSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  authVersion: String,
  csrfToken: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 }
});

sessionSchema.index({ userId: 1 });

export default mongoose.model('Session', sessionSchema);
