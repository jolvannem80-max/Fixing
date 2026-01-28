require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { nanoid } = require('nanoid');

const {
  loadDb,
  getGlobalRules,
  setGlobalRules,
  upsertCustomer,
  getCustomer,
  upsertProfile,
  getProfile,
  listProfiles,
  ensureConversation,
  makeConversationId,
  getConversationById,
  listThreads,
  addMessage,
  getMessages,
  setConversationMemory,
  adjustCredits,
  noteList,
  addNote,
  setCustomerSuspended,
  incMinorStrike,
  listInternalMessages,
  addInternalMessage
} = require('./lib/store');

const {
  moderateInputs,
  generateProfileReply,
  extractMemoryFacts,
  summarizeIfNeeded
} = require('./lib/ai');

const { loadPackages, getStripe, findPackageByPriceId } = require('./lib/stripe');

const app = express();

const BUILD_ID = '20260127-backend-v2';

const PORT = process.env.PORT || 3000;
const MESSAGE_COST = Number(process.env.MESSAGE_COST || 10);

function now(){ return Date.now(); }

// --- CORS ---
const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean);
app.use(cors({
  origin: function(origin, cb){
    if(!origin) return cb(null, true);
    if(!corsOrigins.length) return cb(null, true);
    return cb(null, corsOrigins.includes(origin));
  },
  credentials: true
}));

// --- Stripe webhook (raw body) ---
app.post('/v1/stripe/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if(!stripe || !secret){
    return res.status(400).send('Stripe not configured');
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try{
    event = stripe.webhooks.constructEvent(req.body, sig, secret);
  }catch(err){
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try{
    if(event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded'){
      const session = event.data.object;
      const siteKey = (session.metadata && session.metadata.siteKey) ? String(session.metadata.siteKey) : 'default';
      const customerId = (session.metadata && session.metadata.customerId) ? String(session.metadata.customerId) : '';
      const credits = (session.metadata && session.metadata.credits) ? Number(session.metadata.credits) : 0;
      if(siteKey && customerId && credits > 0){
        adjustCredits(siteKey, customerId, credits);
      }
    }
  }catch(e){
    console.error('Webhook handler error', e);
    // still return 200 so Stripe doesn't retry forever for minor errors
  }
  res.json({ received: true });
});

// JSON for the rest
app.use(express.json({ limit: '2mb' }));

// --- Static uploads ---
const uploadsDir = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const profilesDir = process.env.PROFILES_DIR || path.join(__dirname, 'profiles');
fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d' }));

// Serve profile images if the profiles directory is present (put your profiles folder here or set PROFILES_DIR)
if(fs.existsSync(profilesDir)){
  app.use('/profiles', express.static(profilesDir, { maxAge: '7d' }));
}


// --- Upload endpoint (ForroRandi frontend uses /api/upload) ---
const upload = multer({ dest: uploadsDir, limits: { fileSize: 7 * 1024 * 1024 } });
app.post('/api/upload', upload.single('file'), (req, res) => {
  try{
    if(!req.file) return res.status(400).json({ ok:false, error:'no_file' });
    const ext = path.extname(req.file.originalname || '').slice(0, 10);
    const newName = nanoid(12) + (ext || '');
    const newPath = path.join(uploadsDir, newName);
    fs.renameSync(req.file.path, newPath);

    const base = process.env.PUBLIC_BASE_URL
      ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
      : `${req.protocol}://${req.get('host')}`;

    return res.json({ ok:true, url: `${base}/uploads/${encodeURIComponent(newName)}` });
  }catch(e){
    return res.status(500).json({ ok:false, error:'upload_failed' });
  }
});

// --- Health ---
app.get('/', (req, res) => {
  // Render healthcheck hits / with a Go client. Always reply fast.
  res.status(200).send('OK');
});
app.get('/health', (req, res) => res.json({ ok:true, ts: now(), build: BUILD_ID }));
app.get('/version', (req, res) => res.json({ ok:true, build: BUILD_ID }));

// --- Customer ---
app.post('/v1/customer/upsert', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const c = upsertCustomer(siteKey, req.body.customer || {});
    return res.json({ ok:true, customer: { id: c.id, credits: c.credits, suspended: !!c.suspended, isMinor: !!c.isMinor } });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/me', async (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const customerId = String(req.query.customerId || '');
    const c = getCustomer(siteKey, customerId);
    if(!c) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, customer: { ...c } });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

app.post('/v1/customer/start', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customer = upsertCustomer(siteKey, req.body.customer || {});
    const profile = upsertProfile(siteKey, req.body.profile || {});
    const conv = ensureConversation(siteKey, customer.id, profile.id);
    return res.json({ ok:true, conversationId: conv.id });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/messages', async (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'default';
    const msgs = getMessages(siteKey, conversationId);
    return res.json({ ok:true, messages: msgs });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

// --- Send message + auto reply ---
app.post(['/v1/customer/send','/v1/customer/sendMessage','/v1/customer/message'], async (req, res) => {
  const siteKey = String(req.body.siteKey || 'default');
  const customerId = String(req.body.customerId || '').trim();
  const profileId = String(req.body.profileId || '').trim();
  const text = (req.body.text == null) ? '' : String(req.body.text);
  const img = (req.body.img == null) ? '' : String(req.body.img);
  const type = (req.body.type === 'image' || img) ? 'image' : 'text';
  const clientMsgId = String(req.body.clientMsgId || '').trim();

  try{
    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing_customer_or_profile' });

    const customer = getCustomer(siteKey, customerId) || upsertCustomer(siteKey, { id: customerId });
    const profile = getProfile(siteKey, profileId) || upsertProfile(siteKey, { id: profileId, nick: profileId });

    if(customer.suspended){
      return res.status(403).json({ ok:false, error:'suspended', reason: customer.suspendReason || '' });
    }

    // Ensure conversation exists
    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency
    if(clientMsgId && conv.clientMsgMap && conv.clientMsgMap[clientMsgId]){
      const existingId = conv.clientMsgMap[clientMsgId];
      return res.json({ ok:true, messageId: existingId, ts: now(), credits: Number(customer.credits||0) });
    }

    // Moderation on user input (only to catch extreme cases like sexual content involving minors)
    const mod = await moderateInputs({ text, imageUrl: img || null });
    if(mod.ok && mod.flagged){
      const cats = mod.categories || {};
      const minorsKey = (cats['sexual/minors'] || cats['sexual_minors'] || cats['sexualMinors']);
      if(minorsKey){
        setCustomerSuspended(siteKey, customerId, true, 'Kiskorút érintő szexuális tartalom gyanúja.');
        return res.status(403).json({ ok:false, error:'suspended' });
      }
    }

    // Minor flow: warn once, then suspend on second attempt
    if(customer.isMinor){
      const strike = Number(customer.minorStrike || 0);
      if(strike >= 1){
        setCustomerSuspended(siteKey, customerId, true, 'Kiskorú felhasználó.');
        return res.status(403).json({ ok:false, error:'suspended', reason:'minor' });
      }

      // Store the minor's attempt (no credit deduction)
      const msgId = nanoid(14);
      addMessage(siteKey, conv.id, {
        id: msgId,
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type,
        text: text || '',
        img: img || '',
        meta: { clientMsgId }
      });
      if(clientMsgId){
        conv.clientMsgMap[clientMsgId] = msgId;
      }

      // Generate warning in profile style, but strictly non-erotic
      const warning = await generateProfileReply({
        profile,
        customer,
        memoryFacts: [],
        summary: '',
        recentMessages: getMessages(siteKey, conv.id),
        userText: text || 'Szia',
        userImageUrl: img || null,
        isMinorFlow: true
      });

      addMessage(siteKey, conv.id, {
        id: nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'profile',
        type: 'text',
        text: warning,
        img: '',
        meta: { kind: 'minor_warning' }
      });

      incMinorStrike,
  listInternalMessages,
  addInternalMessage(siteKey, customerId);

      return res.json({ ok:true, messageId: msgId, ts: now(), credits: Number(customer.credits||0) });
    }

    // Credits
    const credits = Number(customer.credits || 0);
    if(credits < MESSAGE_COST){
      return res.status(402).json({ ok:false, error:'not_enough_credits', credits });
    }
    adjustCredits(siteKey, customerId, -MESSAGE_COST);

    // Store user message
    const userMsgId = nanoid(14);
    addMessage(siteKey, conv.id, {
      id: userMsgId,
      conversationId: conv.id,
      ts: now(),
      from_kind: 'user',
      type,
      text: text || '',
      img: img || '',
      meta: { clientMsgId }
    });
    if(clientMsgId){
      conv.clientMsgMap[clientMsgId] = userMsgId;
    }

    // Build memory + summary
    const allMsgs = getMessages(siteKey, conv.id);
    const mem = conv.memory || { facts: [], summary: '' };

    const summary = await summarizeIfNeeded({ profile, customer, messages: allMsgs, existingSummary: mem.summary || '' });

    // Generate reply
    const replyText = await generateProfileReply({
      profile,
      customer,
      memoryFacts: mem.facts || [],
      summary: summary || '',
      recentMessages: allMsgs,
      userText: text || '',
      userImageUrl: img || null,
      isMinorFlow: false
    });

    addMessage(siteKey, conv.id, {
      id: nanoid(14),
      conversationId: conv.id,
      ts: now(),
      from_kind: 'profile',
      type: 'text',
      text: replyText || '😉',
      img: '',
      meta: { kind: 'ai' }
    });

    // Extract memory facts
    const newFacts = await extractMemoryFacts({
      profile,
      customer,
      existingFacts: mem.facts || [],
      userText: text || '',
      userImageUrl: img || null,
      assistantText: replyText || ''
    });

    setConversationMemory(siteKey, conv.id, { facts: newFacts, summary });

    const updatedCustomer = getCustomer(siteKey, customerId);

    return res.json({ ok:true, messageId: userMsgId, ts: now(), credits: Number(updatedCustomer.credits||0) });
  }catch(e){
    console.error('send error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Poke (logged only) ---

// Send message from customer to profile, deduct credits, generate AI reply, idempotent via clientMsgId
app.post('/v1/customer/send', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu');
    const customerId = String(req.body.customerId || '').trim();
    const profileId = String(req.body.profileId || '').trim();
    const type = String(req.body.type || 'text');
    const text = String(req.body.text || '');
    const img = String(req.body.img || '');
    const clientMsgId = String(req.body.clientMsgId || '').trim();

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing' });

    const customer = getCustomer(siteKey, customerId);
    if(!customer) return res.status(404).json({ ok:false, error:'customer_not_found' });

    if(customer.suspended) return res.status(403).json({ ok:false, error:'suspended' });

    const profile = getProfile(siteKey, profileId);
    if(!profile) return res.status(404).json({ ok:false, error:'profile_not_found' });

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if the same clientMsgId already exists in this conversation, return it (no double charge)
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && m.id === clientMsgId);
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, idempotent:true });
      }
    }

    // Minor flow
    const declaredMinor = !!customer.isMinor;
    if(declaredMinor){
      incMinorStrike,
  listInternalMessages,
  addInternalMessage(siteKey, customerId);
      const refreshed = getCustomer(siteKey, customerId);
      if(refreshed && Number(refreshed.minorStrike||0) >= 2){
        setCustomerSuspended(siteKey, customerId, true);
        return res.status(403).json({ ok:false, error:'suspended_minor' });
      }
      // Store the incoming message but do not deduct credits, do not generate erotic content
      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type: type === 'image' ? 'image' : 'text',
        text: text,
        img: img,
        meta: {}
      });
      const warnText = await generateProfileReply({
        profile,
        customer,
        memoryFacts: conv.memoryFacts || [],
        summary: conv.summary || '',
        recentMessages: getMessages(siteKey, conv.id),
        userText: 'A felhasználó vélhetően kiskorú.',
        userImageUrl: img || '',
        customRulesText: (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '',
        isMinorFlow: true
      });
      const replyId = nanoid(14);
      addMessage(siteKey, conv.id, {
        id: replyId,
        conversationId: conv.id,
        ts: now(),
        from_kind: 'profile',
        type: 'text',
        text: warnText,
        img: '',
        meta: { kind:'minor_warning' }
      });
      return res.json({ ok:true, messageId: clientMsgId || null, ts: now(), minor:true });
    }

    // Credits check + deduct
    const creditsNow = Number(customer.credits || 0);
    if(creditsNow < 10){
      return res.status(402).json({ ok:false, error:'not_enough_credits', credits: creditsNow });
    }
    adjustCredits(siteKey, customerId, -10);

    // Moderate user input (text + image)
    const mod = await moderateInputs({ text, imageUrl: img });
    if(mod && mod.flagged){
      // Still store message, but reply with safe refusal; don't refund credits (keeps spam down)
      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type: type === 'image' ? 'image' : 'text',
        text: text,
        img: img,
        meta: { flagged:true, categories: mod.categories || null }
      });
      const replyText = 'Bocsi 😶 ezt így nem tudom folytatni. Írj inkább mást, ami belefér egy biztonságos beszélgetésbe.';
      const rid = nanoid(14);
      addMessage(siteKey, conv.id, { id: rid, conversationId: conv.id, ts: now(), from_kind:'profile', type:'text', text: replyText, img:'', meta:{kind:'refusal'} });
      return res.json({ ok:true, messageId: clientMsgId || null, ts: now(), flagged:true });
    }

    // Store user message
    const userMsgId = clientMsgId || nanoid(14);
    addMessage(siteKey, conv.id, {
      id: userMsgId,
      conversationId: conv.id,
      ts: now(),
      from_kind: 'user',
      type: type === 'image' ? 'image' : 'text',
      text: text,
      img: img,
      meta: {}
    });

    // Memory extraction + summary update
    try{
      const recent = getMessages(siteKey, conv.id);
      const facts = await extractMemoryFacts({ customer, profile, recentMessages: recent, userText: text });
      if(Array.isArray(facts) && facts.length){
        setConversationMemory(siteKey, conv.id, facts);
      }
      await summarizeIfNeeded({ siteKey, conversationId: conv.id, recentMessages: recent });
    }catch(_e){}

    // Generate AI reply
    const replyText = await generateProfileReply({
      profile,
      customer,
      memoryFacts: (getConversationById(siteKey, conv.id)?.memoryFacts || []),
      summary: (getConversationById(siteKey, conv.id)?.summary || ''),
      recentMessages: getMessages(siteKey, conv.id),
      userText: text || (img ? 'A felhasználó képet küldött.' : ''),
      userImageUrl: img || '',
      customRulesText: (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '',
      isMinorFlow: false
    });

    const replyId = nanoid(14);
    addMessage(siteKey, conv.id, {
      id: replyId,
      conversationId: conv.id,
      ts: now(),
      from_kind: 'profile',
      type: 'text',
      text: replyText,
      img: '',
      meta: {}
    });

    return res.json({ ok:true, messageId: userMsgId, ts: now(), credits: getCustomer(siteKey, customerId)?.credits || 0 });
  }catch(e){
    console.error('send error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/v1/customer/poke', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu');
    const customerId = String(req.body.customerId || '').trim();
    const profileId = String(req.body.profileId || '').trim();
    const reason = String(req.body.reason || '').trim();
    const clientMsgId = String(req.body.clientMsgId || '').trim();

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing' });

    const customer = getCustomer(siteKey, customerId);
    const profile = getProfile(siteKey, profileId) || (req.body.profileSnapshot || null);

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if already stored, return it
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && String(m.id||'') === String(clientMsgId));
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, text: existing.text || '👋', idempotent:true });
      }
    }

    const rulesText = (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '';

    // Generate a short poke text (AI) - fallback to 👋
    let pokeText = '👋';
    try{
      pokeText = await generateProfileReply({
        profile,
        customer: customer || { id: customerId, nick: '' },
        memoryFacts: conv.memoryFacts || [],
        summary: conv.summary || '',
        recentMessages: getMessages(siteKey, conv.id),
        userText: reason ? ('POKE: ' + reason) : 'POKE',
        userImageUrl: '',
        customRulesText: rulesText,
        isMinorFlow: false,
        isPoke: true
      });
      pokeText = String(pokeText || '').trim() || '👋';
    }catch(_e){}

    const msgId = clientMsgId || nanoid(14);
    const ts = now();
    addMessage(siteKey, conv.id, {
      id: msgId,
      conversationId: conv.id,
      ts,
      from_kind: 'profile',
      type: 'text',
      text: pokeText,
      img: '',
      meta: { kind: 'poke', reason: reason || '' }
    });

    return res.json({ ok:true, messageId: msgId, ts, text: pokeText });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Stripe packages + checkout ---

app.get('/v1/stripe/packages', async (req, res) => {
  try{
    const pkgs = loadPackages();
    const stripe = getStripe();
    // If Stripe is configured, fetch live price amounts so the frontend always shows the real numbers.
    if(stripe){
      const out = [];
      for(const p of pkgs){
        try{
          const pr = await stripe.prices.retrieve(String(p.priceId));
          const cur = (pr && pr.currency) ? String(pr.currency) : (p.currency || 'huf');
          const amt = (pr && typeof pr.unit_amount === 'number') ? pr.unit_amount : null;
          out.push({ credits: p.credits, currency: cur, amount: amt, priceId: p.priceId });
        }catch(_e){
          out.push({ credits: p.credits, currency: p.currency || 'huf', amount: p.amount || null, priceId: p.priceId });
        }
      }
      return res.json({ ok:true, packages: out });
    }
    return res.json({ ok:true, packages: pkgs.map(p => ({ credits: p.credits, amount: p.amount || null, currency: p.currency || 'huf', priceId: p.priceId })) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/v1/stripe/create-checkout-session', async (req, res) => {
  const stripe = getStripe();
  if(!stripe) return res.status(400).json({ ok:false, error:'stripe_not_configured' });

  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const priceId = String(req.body.priceId || '').trim();
    const successUrl = String(req.body.successUrl || '').trim();
    const cancelUrl = String(req.body.cancelUrl || '').trim();

    const pkg = findPackageByPriceId(priceId);
    if(!customerId || !priceId || !pkg) return res.status(400).json({ ok:false, error:'bad_package' });

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: successUrl || (process.env.STRIPE_SUCCESS_URL || 'https://example.com/success'),
      cancel_url: cancelUrl || (process.env.STRIPE_CANCEL_URL || 'https://example.com/cancel'),
      metadata: {
        siteKey,
        customerId,
        credits: String(pkg.credits)
      },
      client_reference_id: customerId
    });

    return res.json({ ok:true, url: session.url });
  }catch(e){
    console.error('checkout session error', e);
    return res.status(500).json({ ok:false, error:'stripe_error' });
  }
});

// --- Optional asset proxy for profile images ---
// If your frontend hosts /profiles/..., set ASSET_ORIGIN=https://forrorandi.hu
// Then any accidental requests to backend /profiles/... will redirect to ASSET_ORIGIN/profiles/...
app.get('/profiles/*', (req, res) => {
  const origin = String(process.env.ASSET_ORIGIN || '').replace(/\/+$/,'');
  if(!origin) return res.status(404).send('Profile assets are not served by backend. Set ASSET_ORIGIN or serve /profiles on frontend.');
  return res.redirect(origin + req.originalUrl);
});

// --- Media passthrough (optional helper for moderation UI) ---
app.get('/v1/media', (req, res) => {
  const rel = String(req.query.path || '').replace(/^\/+/, '');
  if(!rel) return res.status(400).send('missing path');
  const base = (process.env.MEDIA_ORIGIN || '').replace(/\/+$/,'');
  if(!base) return res.status(404).send('MEDIA_ORIGIN not configured');
  const url = base + '/' + rel;
  return res.redirect(url);
});

// --- Simple moderation auth (admin/supervisor) ---
const sessions = new Map();
function authFromReq(req){
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1] : (req.query.token ? String(req.query.token) : '');
  if(!token) return null;
  const s = sessions.get(token);
  if(!s) return null;
  if(s.expiresAt && s.expiresAt < now()){
    sessions.delete(token);
    return null;
  }
  return s;
}
function requireRole(roles){
  return (req, res, next) => {
    const s = authFromReq(req);
    if(!s || !roles.includes(s.role)) return res.status(401).json({ ok:false, error:'unauthorized' });
    req.mod = s;
    next();
  };
}

app.post('/api/mod/login', (req, res) => {
  const user = String(req.body.user || '').trim();
  const pass = String(req.body.pass || '').trim();

  const adminUser = String(process.env.ADMIN_USER || 'admin');
  const adminPass = String(process.env.ADMIN_PASS || 'admin');
  const supUser = String(process.env.SUPERVISOR_USER || 'supervisor');
  const supPass = String(process.env.SUPERVISOR_PASS || 'supervisor');

  let role = null;
  let id = null;
  if(user === adminUser && pass === adminPass){ role = 'admin'; id = user; }
  if(user === supUser && pass === supPass){ role = 'supervisor'; id = user; }

  if(!role) return res.status(401).json({ ok:false, error:'bad_credentials' });

  const token = nanoid(24);
  sessions.set(token, { token, role, id, expiresAt: now() + 1000*60*60*24*7 });
  return res.json({ ok:true, token, role, id });
});

// --- Audit endpoints ---
app.get('/api/threads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const limit = Math.min(2000, Math.max(10, Number(req.query.limit || 400)));
    const threads = listThreads(siteKey, limit);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        threadId: t.id,
        customerId: t.customerId,
        customerNick: cust.nick || t.customerId,
        profileId: t.profileId,
        profileNick: prof.nick || t.profileId,
        updatedAt: t.updatedAt,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : '',
        suspended: !!cust.suspended
      };
    });
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// ------------------------------
// Aenix "AUDIT + TANÍTÁS" kompatibilis API
// (Aenix_AUDIT_TRAIN.zip ezeket hívja)
// ------------------------------

// Login alias
app.post('/api/auth/login', (req, res) => {
  // Accepts {email,password} and returns {token,role}
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '').trim();

  const adminEmail = String(process.env.ADMIN_EMAIL || 'admin@forrorandi.hu');
  const adminPass  = String(process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || 'ForroAdmin2026!');
  const supEmail   = String(process.env.SUPERVISOR_EMAIL || 'supervisor@forrorandi.hu');
  const supPass    = String(process.env.SUPERVISOR_PASSWORD || process.env.SUPERVISOR_PASS || 'ForroSup2026!');

  let role = null;
  let id = null;
  if(email === adminEmail && password === adminPass){ role = 'admin'; id = email; }
  if(email === supEmail && password === supPass){ role = 'supervisor'; id = email; }
  if(!role) return res.status(401).json({ ok:false, error:'bad_credentials' });

  const token = nanoid(24);
  sessions.set(token, { token, role, id, expiresAt: now() + 1000*60*60*24*7 });
  return res.json({ ok:true, token, role });
});

// Conversations list
app.get('/api/audit/conversations', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const threads = listThreads(siteKey, 5000);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id:t.profileId, nick:t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        conversationId: t.id,
        updatedAt: t.updatedAt,
        customerNick: cust.nick || t.customerId,
        profileNick: prof.nick || t.profileId,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : ''
      };
    });
    return res.json({ ok:true, conversations: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Conversation thread
app.get('/api/audit/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });

// --- Audit helpers: profiles -> threads (shows when one profile chats with multiple customers) ---
app.get('/api/audit/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000);
    const threads = listThreads(siteKey, 5000);
    const map = new Map();
    for(const p of profiles){
      map.set(p.id, { id: p.id, nick: p.nick || p.id, threads: 0, customers: new Set() });
    }
    for(const t of threads){
      const pid = t.profileId;
      const cid = t.customerId;
      if(!map.has(pid)) map.set(pid, { id: pid, nick: pid, threads: 0, customers: new Set() });
      const it = map.get(pid);
      it.threads += 1;
      if(cid) it.customers.add(cid);
    }
    const out = Array.from(map.values()).map(x => ({ id:x.id, nick:x.nick, threads:x.threads, customers:x.customers.size }));
    out.sort((a,b)=> (b.threads-a.threads) || (a.nick.localeCompare(b.nick)));
    return res.json({ ok:true, profiles: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit/profileThreads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profileId = String(req.query.profileId || '').trim();
    if(!profileId) return res.status(400).json({ ok:false, error:'profileId_required' });
    const threads = listThreads(siteKey, 5000).filter(t => String(t.profileId||'') === profileId);
    const out = threads.map(t => {
      const c = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:'(ismeretlen)' };
      return {
        id: t.id,
        updatedAt: t.updatedAt || 0,
        customerId: t.customerId,
        customerNick: c.nick || c.id,
        lastMessageAt: t.updatedAt || 0
      };
    });
    out.sort((a,b)=> (b.updatedAt-a.updatedAt));
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    const conv = getConversationById(siteKey, conversationId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id:conv.customerId, nick:conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id:conv.profileId, nick:conv.profileId };
    const messages = getMessages(siteKey, conv.id);

    return res.json({ ok:true, conversation: {
      id: conv.id,
      customer: { id: cust.id, nick: cust.nick, county: cust.county, city: cust.city, age: cust.age },
      profile: { id: prof.id, nick: prof.nick, county: prof.county, city: prof.city, age: prof.age, photos: prof.photos || [], systemPrompt: prof.systemPrompt || '' },
      messages
    }});
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Notes (GET list / POST add)
app.get('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    return res.json({ ok:true, notes: noteList(siteKey, conversationId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});
app.post('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.body.conversationId || '').trim();
    const text = String(req.body.text || '').trim();
    if(!conversationId || !text) return res.status(400).json({ ok:false, error:'missing' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    addNote(siteKey, conversationId, { by: req.mod.role, text });
    return res.json({ ok:true });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Training: list profiles + set per-profile systemPrompt
app.get('/api/training/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000).map(p => ({
      id: p.id,
      nick: p.nick || p.id,
      county: p.county || '',
      city: p.city || '',
      age: p.age || '',
      systemPrompt: p.systemPrompt || ''
    }));
    return res.json({ ok:true, profiles });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.put('/api/training/profile/:id', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || req.body.siteKey || 'forrorandi.hu');
    const id = String(req.params.id || '').trim();
    // Accept either {note} or {systemPrompt}; we treat it as an immutable training entry (append-only)
    const note = String(req.body.note || req.body.text || req.body.systemPrompt || '').trim();
    if(!id) return res.status(400).json({ ok:false, error:'profile_id_required' });
    if(!note) return res.status(400).json({ ok:false, error:'note_required' });

    const prev = getProfile(siteKey, id) || { id, nick: id };
    const training = Array.isArray(prev.training) ? prev.training.slice(0) : [];
    const entry = {
      id: nanoid(10),
      ts: now(),
      by: (req.user && req.user.role) ? req.user.role : 'staff',
      text: note
    };
    training.push(entry);

    // Build embedded prompt text (append-only, undeletable) for the AI persona
    const embedded = training
      .slice(-200) // keep last 200 entries in prompt to avoid runaway size
      .map(e => `• [${new Date(e.ts).toISOString().slice(0,19).replace('T',' ')} | ${e.by}] ${e.text}`)
      .join('\n');

    const systemPrompt = embedded;

    const updated = upsertProfile(siteKey, { ...prev, id, training, systemPrompt });
    return res.json({ ok:true, profile: { id: updated.id, systemPrompt: updated.systemPrompt || '', trainingCount: (updated.training||[]).length } });
  }catch(e){
    console.error('training update error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const conv = getConversationById(siteKey, threadId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id: conv.customerId, nick: conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id: conv.profileId, nick: conv.profileId };

    const messages = getMessages(siteKey, conv.id).map(m => ({
      from: (m.from_kind === 'profile') ? 'operator' : 'client',
      ts: m.ts,
      text: m.text || '',
      img: m.img || ''
    }));

    return res.json({ ok:true, thread: {
      threadId: conv.id,
      userId: cust.id,
      profileNick: prof.nick,
      userMeta: { nick: cust.nick, age: cust.age, county: cust.county, city: cust.city },
      profileMeta: { age: prof.age, county: prof.county, city: prof.city },
      operatorId: 'AI',
      messages
    }});
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    return res.json({ ok:true, notes: noteList(siteKey, threadId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.body.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const text = String(req.body.text || '').trim();
    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const note = {
      id: nanoid(12),
      ts: now(),
      author: (req.mod && req.mod.id) ? req.mod.id : 'mod',
      text
    };
    addNote(siteKey, threadId, note);
    return res.json({ ok:true, note });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/suspend', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const suspended = !!req.body.suspended;
    const reason = String(req.body.reason || '');
    if(!customerId) return res.status(400).json({ ok:false, error:'customerId_required' });
    const c = setCustomerSuspended(siteKey, customerId, suspended, reason);
    return res.json({ ok:true, customer: { id: c.id, suspended: !!c.suspended, reason: c.suspendReason || '' } });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Legacy audit endpoints used by older pages
app.get('/api/audit/all', (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const threads = listThreads(siteKey, 1200);
    const entries = [];
    for(const t of threads){
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      for(const m of msgs){
        entries.push({
          operatorId: 'AI',
          userId: cust.nick || cust.id,
          profileNick: prof.nick || prof.id,
          threadId: t.id,
          text: m.type==='image' ? '' : (m.text || ''),
          img: m.img || '',
          ts: m.ts,
          direction: (m.from_kind === 'user') ? 'in' : 'out'
        });
      }
    }
    return res.json({ ok:true, entries: entries.slice(-5000) });
  }catch(e){
    return res.status(500).json({ ok:false });
  }
});
app.get('/api/audit/operators', (req, res) => res.json({ ok:true, operators: ['AI'] }));

// --- Central OpenAI rules (editable) ---
app.get('/api/rules', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const r = getGlobalRules();
    return res.json({ ok:true, text: String(r.text || ''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});


// --- Admin: import profiles.json for a siteKey (multipart or JSON) ---
app.post('/api/admin/importProfiles', requireRole(['admin','supervisor']), upload.single('file'), async (req, res) => {
  try{
    const siteKey = String((req.body && req.body.siteKey) || (req.query && req.query.siteKey) || 'forrorandi.hu').trim() || 'forrorandi.hu';
    let payload = null;

    if(req.file){
      const raw = fs.readFileSync(req.file.path, 'utf8');
      payload = JSON.parse(raw);
    }else if(req.body && req.body.profiles){
      payload = req.body;
    }else{
      return res.status(400).json({ ok:false, error:'no_profiles_payload' });
    }

    const profiles = Array.isArray(payload) ? payload : (Array.isArray(payload.profiles) ? payload.profiles : (Array.isArray(payload.items) ? payload.items : null));
    if(!profiles) return res.status(400).json({ ok:false, error:'profiles_array_required' });

    let count = 0;
    for(const p of profiles){
      if(!p) continue;
      const id = String(p.id || p.nick || '').trim();
      if(!id) continue;
      upsertProfile(siteKey, { ...p, id });
      count++;
    }

    return res.json({ ok:true, siteKey, imported: count });
  }catch(e){
    console.error('importProfiles error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }finally{
    try{ if(req.file && req.file.path) fs.unlinkSync(req.file.path); }catch(_e){}
  }
});

// --- Internal chat (admin/supervisor) ---
app.get('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const messages = listInternalMessages(2000);
    return res.json({ ok:true, messages });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const text = String((req.body && req.body.text) || '').trim();
    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const role = (req.user && req.user.role) ? req.user.role : 'staff';
    const m = addInternalMessage(role, text);
    return res.json({ ok:true, message: m });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/rules', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const text = String(req.body.text || '');
    const by = (req.mod && req.mod.id) ? String(req.mod.id) : 'mod';
    const r = setGlobalRules(text, by);
    return res.json({ ok:true, text: String(r.text||''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit', (req, res) => {
  // For compatibility: return everything for operatorId=AI
  req.query.siteKey = req.query.siteKey || 'default';
  return app._router.handle({ ...req, url: '/api/audit/all' }, res, ()=>{});
});


// --- 404 fallback (helps debugging wrong endpoints) ---
app.use((req, res) => {
  res.status(404).json({ ok:false, error:'not_found', method:req.method, path:req.path, build: BUILD_ID });
});

(async () => {
  await loadDb();
  app.listen(PORT, () => {
    console.log(`ForroRandi AI backend listening on :${PORT}`);
  });
})();
