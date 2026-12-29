const mongoose = require('mongoose');

/** A custom-price offer a sales rep sent to a dealer (routes/proposal.js, routes/offer.js). */
const proposalSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true }, // unguessable part of the dealer's link
  repName: { type: String, required: true, trim: true },
  sentBy: { type: String, default: '' }, // login that sent it
  dealership: { type: String, required: true, trim: true },
  contactName: { type: String, required: true, trim: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  phone: { type: String, default: '', trim: true },
  products: { type: [String], default: [] }, // keys of PRODUCTS in services/proposals.js
  setupCents: { type: Number, required: true },
  monthlyCents: { type: Number, required: true },
  status: { type: String, enum: ['sent', 'opened', 'check', 'paid', 'canceled'], default: 'sent', index: true },
  emailedAt: Date,
  openedAt: Date,
  checkChosenAt: Date,
  paidAt: Date,
  paidBy: { type: String, enum: ['', 'card', 'check'], default: '' },
  canceledAt: Date,
  clearedAt: Date, // hidden from the list on /proposal, kept for the record
  expiresAt: { type: Date, required: true },
  stripeSessionId: { type: String, default: '' },
  stripeSubscriptionId: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now, index: true }
});

module.exports = mongoose.model('Proposal', proposalSchema);
