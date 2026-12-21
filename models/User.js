const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  passwordHash: {
    type: String,
    required: true
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  role: {
    type: String,
    enum: ['admin', 'user'],
    default: 'user'
  },
  assignedAgentIds: [{
    type: String
  }],
  // AudienceLab pixel whose identified visitors this account can see (one per account)
  assignedPixelId: {
    type: String,
    default: null,
    trim: true
  },
  pixelLabel: {
    type: String,
    default: '',
    trim: true
  },
  // Owners in Market: where this account's sold clients come from and which
  // AudienceLab audience counts as "shopping now"
  owners: {
    enabled: { type: Boolean, default: false },
    ghlLocationId: { type: String, default: '', trim: true },
    pipelineName: { type: String, default: 'Sold Clients', trim: true },
    // Also import new sales from a stage of another pipeline (e.g. New Leads Pipeline > Sold)
    soldStagePipeline: { type: String, default: '', trim: true },
    soldStageName: { type: String, default: '', trim: true },
    audienceId: { type: String, default: '', trim: true },
    audienceName: { type: String, default: '', trim: true },
    // Intent audiences checked daily (replaces the single audienceId when set).
    // tier 'high' can make a client "Shopping now"; 'medium' only ever makes them "Possible".
    audiences: {
      type: [{ id: String, name: String, topic: String, tier: { type: String, enum: ['high', 'medium'], default: 'high' }, _id: false }],
      default: []
    },
    // Push newly re-active clients back into GHL
    ghlPush: { type: Boolean, default: false },
    pushMedium: { type: Boolean, default: false },
    importShoppers: { type: Boolean, default: false }, // also watch every other GHL contact as a previous shopper // also push medium-intent (email/phone matched) shoppers
    // Clients whose first signal is before this are never pushed (the backlog when push was turned on)
    pushSince: Date,
    reactivePipelineName: { type: String, default: 'Re-Active Clients', trim: true },
    reactiveTag: { type: String, default: 'RE-ACTIVE CLIENT', trim: true },
    // Daily email listing the clients pushed in that run (sent through GHL)
    digestEmail: { type: String, default: '', trim: true },
    // Contact-frequency rules for the GHL push (adjustable in Settings)
    // no signals count, and no push, for this many days after the person's latest purchase
    saleBlackoutDays: { type: Number, default: 90 },
    // a person is pushed again at most once per this many days
    pushCooldownDays: { type: Number, default: 90 },
    // and at most this many times in any 12 months
    maxPushesPerYear: { type: Number, default: 2 },
    // skip anyone with an open opportunity elsewhere in GHL, or a GHL message within this many days
    skipIfContactedDays: { type: Number, default: 30 }
  },
  // Progress of the resumable owners job (see services/owners.js)
  ownersSync: {
    phase: { type: String, default: 'idle' },
    runStartedAt: Date,
    lastStepAt: Date,
    lastCompletedAt: Date,
    lastImportAt: Date,
    audiencePage: { type: Number, default: 0 },
    audienceTotalPages: { type: Number, default: 0 },
    audienceRecords: { type: Number, default: 0 },
    audienceSeen: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // multi-audience run: which audience is being paged, and per audience: records seen + ownerId -> best key
    audienceIdx: { type: Number, default: 0 },
    audienceRuns: { type: mongoose.Schema.Types.Mixed, default: {} },
    // ownerId -> strongest match key seen this run (shown as "Matched on ...")
    audienceHow: { type: mongoose.Schema.Types.Mixed, default: {} },
    shopperNext: { type: mongoose.Schema.Types.Mixed, default: null }, // GHL contacts paging cursor
    shopperStats: { type: mongoose.Schema.Types.Mixed, default: {} },
    lastError: { type: String, default: '' },
    summary: { type: String, default: '' },
    // GHL push target for this run, and what was pushed
    pushPipelineId: { type: String, default: '' },
    pushStageId: { type: String, default: '' },
    pushed: { type: Number, default: 0 },
    pushFailed: { type: Number, default: 0 },
    notInGhl: { type: Number, default: 0 },
    // reason -> count of clients the contact rules held back this run
    pushSkipped: { type: mongoose.Schema.Types.Mixed, default: {} },
    // pipeline ids whose open opportunities don't count as "being worked" (sold + re-active)
    pushOwnPipelines: { type: [String], default: [] },
    pushSoldStage: { type: String, default: '' },
    // the token can't read conversations: the recent-message check is skipped this run
    convCheckOff: { type: Boolean, default: false }
  },
  // Accounts created automatically from onboarding (routes/provision.js)
  company: { type: String, default: '', trim: true },
  ghlContactId: { type: String, default: '', trim: true },
  provisionedBy: { type: String, default: '' },
  // Free 30-day Buyer Radar sign-up from the hidden /start link (routes/freeTrial.js)
  trial: {
    isTrial: { type: Boolean, default: false },
    startedAt: Date,
    endsAt: Date,
    title: { type: String, default: '' },
    phone: { type: String, default: '' },
    product: { type: String, default: '' }
  },
  // One-time "set your password" link: sha256 of the token, and when it expires
  setupTokenHash: { type: String, default: '' },
  setupTokenExpires: Date,
  // Self-serve Buyer Radar demo (services/demo.js). Deleted with its customers at expiresAt.
  demo: {
    isDemo: { type: Boolean, default: false, index: true },
    expiresAt: Date,
    signupIp: { type: String, default: '' },
    dealership: { type: String, default: '' },
    dealershipType: { type: String, default: '' },
    phone: { type: String, default: '' },
    uploadedAt: Date,
    // last finished scan of the dealer's uploaded customers
    lastResult: { checked: Number, inMarket: Number, onSite: Number, at: Date },
    notifiedAt: Date
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  lastLogin: {
    type: Date
  }
});

// Hash password before saving
userSchema.pre('save', async function(next) {
  if (!this.isModified('passwordHash')) return next();
  
  try {
    const salt = await bcrypt.genSalt(12);
    this.passwordHash = await bcrypt.hash(this.passwordHash, salt);
    next();
  } catch (error) {
    next(error);
  }
});

// Compare password method
userSchema.methods.comparePassword = async function(candidatePassword) {
  return bcrypt.compare(candidatePassword, this.passwordHash);
};

// Get safe user object (without password)
userSchema.methods.toSafeObject = function() {
  return {
    id: this._id,
    email: this.email,
    name: this.name,
    role: this.role,
    assignedAgentIds: this.assignedAgentIds,
    assignedPixelId: this.assignedPixelId,
    isDemo: !!(this.demo && this.demo.isDemo),
    demoExpiresAt: this.demo && this.demo.isDemo ? this.demo.expiresAt : null,
    createdAt: this.createdAt
  };
};

module.exports = mongoose.model('User', userSchema);

