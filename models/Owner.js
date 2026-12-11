const mongoose = require('mongoose');

/**
 * A past customer (sold client) of one dashboard account, watched for signs
 * that they are shopping again.
 *
 * Owners come from the account's GoHighLevel "Sold Clients" pipeline (one
 * document per opportunity). Contact details are refreshed through AudienceLab
 * enrichment, and every way we can recognise the person (emails, hashed emails,
 * phones, name + ZIP) is kept in `matchKeys`.
 *
 * Two kinds of signal mark an owner as reactivated:
 *   website   - identified by the account's visitor pixel after their sale
 *   in_market - present in the account's in-market AudienceLab audience
 */
// kind: 'sold' = past buyer (default); 'shopper' = previous shopper - any GHL
// contact who requested a quote but is not a sold client (optional per account)
const signalSchema = new mongoose.Schema({
  type: { type: String, enum: ['website', 'in_market'], required: true },
  // pixel visitor id, or audience id - one signal per source
  source: { type: String, required: true },
  firstAt: Date,
  lastAt: Date,
  // still true on the latest check (in_market: in today's audience snapshot)
  active: { type: Boolean, default: true },
  visits: Number,
  lastPage: String,
  matchedOn: String,
  // in_market: what the audience is about and how strong its intent is
  topic: String,
  tier: String,        // high | medium (missing = legacy single audience, treated as high)
  // matched on email or phone (true) vs name + ZIP or household address (false)
  strong: Boolean,
  // from an audience that is no longer configured: kept for history, never counts
  retired: Boolean
}, { _id: false });

const ownerSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  source: { type: String, default: 'ghl' }, // ghl | import | sample
  // Fictional customer in a demo account's locked sample batch (services/demo.js)
  sample: { type: Boolean, default: false },
  externalId: { type: String, required: true }, // GHL opportunity id, or imp:<hash> for imports
  contactId: String,

  firstName: String,
  lastName: String,
  email: String,
  phone: String,
  address: String,
  city: String,
  state: String,
  zip: String,

  deal: String,       // opportunity name
  stage: String,      // pipeline stage name
  status: String,     // open / won / lost / abandoned
  value: Number,
  soldAt: Date,
  contactFetchedAt: Date,

  // From a spreadsheet import (past sales that never made it into GHL)
  salesperson: String,
  dealership: String,
  notes: String,
  leaseExp: String,
  doNotContact: { type: Boolean, default: false },
  otherEmails: [String],
  otherPhones: [String],
  purchases: { type: [{ soldAt: Date, deal: String, dealership: String, _id: false }], default: [] },

  enrichStatus: { type: String, enum: ['pending', 'found', 'not_found', 'error'], default: 'pending' },
  enrichedAt: Date,
  enrichError: String,
  enriched: {
    emails: [String],
    phones: [String],
    hashes: [String],
    address: String,
    city: String,
    state: String,
    zip: String
  },

  kind: { type: String, default: 'sold', index: true }, // sold | shopper
  leadAt: Date, // shopper: when the contact came in (GHL dateAdded)
  matchKeys: { type: [String], index: true },

  signals: { type: [signalSchema], default: [] },
  reactivatedAt: { type: Date, index: true }, // first signal ever
  lastActiveAt: { type: Date, index: true },  // most recent signal
  inMarketNow: { type: Boolean, default: false },
  onWebsite30d: { type: Boolean, default: false },
  // weaker signals (medium intent, or matched only on name + ZIP / household): shown, never pushed
  possibleNow: { type: Boolean, default: false, index: true },
  possibleLastAt: Date,
  topics: { type: [String], default: [] },   // topics of active in-market signals
  score: { type: Number, default: 0, index: true }, // 0-100 buyer score

  // Pushed to the account's GHL as a re-active client (tag + note + opportunity).
  // ghlPushedAt is the latest push; ghlPushes every push (shared by all of a person's sales)
  ghlPushedAt: { type: Date, index: true },
  ghlPushes: { type: [Date], default: [] },
  // last time the push rules looked at this client, and why it was held back
  pushCheckedAt: Date,
  pushSkipReason: String,
  ghlOppId: String,
  ghlPushError: String,
  ghlPushTries: { type: Number, default: 0 }
}, { timestamps: true, minimize: false });

ownerSchema.index({ accountId: 1, externalId: 1 }, { unique: true });
ownerSchema.index({ accountId: 1, lastActiveAt: -1 });

module.exports = mongoose.model('Owner', ownerSchema);
