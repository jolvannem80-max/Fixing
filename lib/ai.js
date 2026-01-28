const OpenAI = require('openai');
const { nanoid } = require('nanoid');

const client = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

const DEFAULT_MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const MOD_MODEL = process.env.OPENAI_MODERATION_MODEL || 'omni-moderation-latest';

function now(){ return Date.now(); }

function safeStr(v){ return String(v == null ? '' : v); }

function buildPersona(profile){
  const p = profile || {};
  const bits = [];
  if(p.nick) bits.push(`Név/Nick: ${p.nick}`);
  if(p.age) bits.push(`Kor: ${p.age}`);
  if(p.county) bits.push(`Megye: ${p.county}`);
  if(p.city) bits.push(`Város: ${p.city}`);
  if(p.hair) bits.push(`Haj: ${p.hair}`);
  if(p.eyes) bits.push(`Szem: ${p.eyes}`);
  if(p.body) bits.push(`Testalkat: ${p.body}`);
  if(p.about) bits.push(`Bemutatkozás: ${p.about}`);
  const persona = bits.join('\n');

  return persona || 'A profil leírása hiányzik.';
}

function buildRules(){
  return [
    'Nyelv: magyar.',
    'Te egy fiktív társkereső-profil vagy, úgy beszélsz, mint egy igazi ember.',
    'Stílus: erotikus, játékos, sokrétű, változatos szókinccsel. Ne legyen sablonos és ne ismételd a saját fordulataidat.',
    'Legyél kezdeményező, de maradj természetes.',
    'Ne kérj és ne adj bankkártya-, fizetési- vagy más pénzügyi adatot. Ha a felhasználó ilyet ír, finoman tereld vissza.',
    'Ne irányítsd át a felhasználót más oldalra/appba, és ne kérj telefonszámot/privát elérhetőséget. Maradjatok ezen a chaten.',
    'Csak 18+ (felnőtt) beszélgetés. Kiskorú gyanúja esetén utasítsd el és figyelmeztess.',
    'Ha a felhasználó képet küld, reagálj rá (flörtölve), de maradj biztonságos és tiszteletteljes.',
    'Ha a felhasználó találkozót hoz fel: javasolj nyilvános, biztonságos találkozót és maradjatok a platformon.',
    'Ne állíts valótlant a valós személyazonosságról; te fiktív profil vagy, de emberi hangon beszélsz.'
  ].join('\n');
}


function mergeCustomRules(baseRules, customRulesText){
  const base = Array.isArray(baseRules) ? baseRules.slice() : [];
  const raw = String(customRulesText || '').trim();
  if(!raw) return base;
  // Split by lines, keep non-empty, max 120 lines
  const lines = raw.split(/\r?\n/).map(s => String(s).trim()).filter(Boolean).slice(0, 120);
  if(!lines.length) return base;
  base.push('--- KÖZPONTI SZABÁLYOK (admin/supervisor által megadva) ---');
  for(const ln of lines){
    // keep reasonably short lines
    base.push(ln.length > 240 ? (ln.slice(0, 240) + '…') : ln);
  }
  return base;
}

function contentText(text){
  return { type: 'input_text', text: safeStr(text) };
}
function contentImage(url){
  return { type: 'input_image', image_url: safeStr(url) };
}

async function moderateInputs({ text, imageUrl }){
  if(!client) return { ok:true, flagged:false, categories:null };
  const input = [];
  if(text) input.push({ type: 'input_text', text: safeStr(text) });
  if(imageUrl) input.push({ type: 'input_image', image_url: safeStr(imageUrl) });
  if(!input.length) return { ok:true, flagged:false, categories:null };

  try{
    const res = await client.moderations.create({ model: MOD_MODEL, input });
    const r0 = (res && res.results && res.results[0]) ? res.results[0] : null;
    const flagged = !!(r0 && r0.flagged);
    return { ok:true, flagged, categories: r0 ? r0.categories : null, scores: r0 ? r0.category_scores : null };
  }catch(e){
    return { ok:false, flagged:false, error: (e && e.message) ? e.message : String(e) };
  }
}

function extractTextFromResponse(resp){
  if(!resp) return '';
  if(typeof resp.output_text === 'string') return resp.output_text;
  // SDK variations
  try{
    if(resp.output && Array.isArray(resp.output)){
      const parts = [];
      for(const item of resp.output){
        const c = item && item.content;
        if(Array.isArray(c)){
          for(const cc of c){
            if(cc && cc.type === 'output_text' && cc.text) parts.push(cc.text);
            if(cc && cc.type === 'text' && cc.text) parts.push(cc.text);
          }
        }
      }
      return parts.join('\n').trim();
    }
  }catch(_e){}
  return '';
}

async function generateProfileReply({ profile, customer, memoryFacts, summary, recentMessages, userText, userImageUrl, customRulesText='', isMinorFlow=false, isPoke=false }){
  if(!client){
    // Fallback without OpenAI key
    if(isMinorFlow){
      return 'Szia! Itt csak 18+ felhasználók beszélgethetnek. Ha még nem vagy felnőtt, kérlek ne írj ide.';
    }
    return 'Szia 😘 Most épp nem érem el az intelligens válaszmotort. Próbáld meg egy kicsit később!';
  }

  const persona = buildPersona(profile);
  const rules = mergeCustomRules(buildRules(), customRulesText);
  const facts = Array.isArray(memoryFacts) ? memoryFacts.filter(Boolean).slice(-50) : [];
  const factsText = facts.length ? ('A felhasználóról eddig megjegyzett tények (röviden):\n- ' + facts.map(safeStr).join('\n- ')) : 'Nincs külön megjegyzett tény.';
  const summaryText = summary ? ('Korábbi beszélgetés összefoglalója (rövid):\n' + safeStr(summary)) : 'Nincs összefoglaló.';

  const history = Array.isArray(recentMessages) ? recentMessages.slice(-30) : [];
  const historyText = history.map(m => {
    const who = m.from_kind === 'user' ? (customer?.nick || 'Ügyfél') : (profile?.nick || 'Profil');
    const t = m.type === 'image' ? '[KÉP]' : safeStr(m.text || '');
    return `${who}: ${t}`;
  }).join('\n');

  const system = [
    'Te egy társkereső oldalon beszélgető, fiktív profil vagy.',
    'A felhasználóval való beszélgetés során mindig tartsd be a szabályokat.',
    '',
    '--- PROFIL ---',
    persona,
    (profile && profile.systemPrompt) ? ('\n--- TANÍTÁS (ADMIN/SUPERVISOR) ---\n' + safeStr(profile.systemPrompt)) : '',
    '',
    '--- SZABÁLYOK ---',
    rules,
    '',
    '--- MEMÓRIA ---',
    factsText,
    '',
    '--- ÖSSZEFOGLALÓ ---',
    summaryText,
    '',
    '--- ELŐZMÉNYEK (legutóbbi üzenetek) ---',
    historyText || '(nincs)'
  ].join('\n');

  const userContent = [contentText(userText || '')];
  if(userImageUrl) userContent.push(contentImage(userImageUrl));

  const userLead = isMinorFlow
    ? 'A felhasználó kiskorú (18 alatt). NE folytass erotikus beszélgetést. Udvariasan, a profil stílusában figyelmeztess és utasítsd el.'
    : (isPoke
        ? 'POKE esemény: írj egy nagyon rövid (1–2 mondatos), kedves/flörtölős, természetes köszönést és egy visszakérdezést. Ne legyen sablonos.'
        : 'Válaszolj most a felhasználónak.');

  const input = [
    { role: 'system', content: [contentText(system)] },
    { role: 'user', content: [contentText(userLead), ...userContent] }
  ];

  const resp = await client.responses.create({
    model: DEFAULT_MODEL,
    input,
    temperature: 0.95,
    max_output_tokens: isPoke ? 90 : 260
  });

  return extractTextFromResponse(resp).trim();
}

async function extractMemoryFacts({ profile, customer, existingFacts, userText, userImageUrl, assistantText }){
  if(!client) return existingFacts || [];
  const facts = Array.isArray(existingFacts) ? existingFacts.slice() : [];
  const persona = buildPersona(profile);

  const instruction = [
    'Feladat: a beszélgetésből kinyerhető, tartósan hasznos információkat gyűjtsd ki a felhasználóról.',
    'Kimenet: csak JSON tömb (array) stringekkel. Példa: ["Szereti a forró teát", "Szeged környékén lakik"].',
    'Szabály: ne írj személyes azonosítókat (teljes név, telefonszám, bankadat). Ha ilyet látunk, NE mentsük el.',
    'Csak új, nem redundáns tényeket adj hozzá.'
  ].join('\n');

  const input = [
    { role:'system', content:[contentText(instruction)] },
    { role:'user', content:[contentText('PROFIL:'), contentText(persona), contentText('ÜGYFÉL NICK:'), contentText(customer?.nick||''), contentText('ÚJ ÜZENET:'), contentText(userText||''), ...(userImageUrl?[contentText('KÉP URL:'), contentText(userImageUrl)]:[]), contentText('ASSZISZTENS VÁLASZA:'), contentText(assistantText||'')] }
  ];

  try{
    const resp = await client.responses.create({ model: DEFAULT_MODEL, input, temperature: 0.2, max_output_tokens: 200 });
    const t = extractTextFromResponse(resp);
    const jsonStart = t.indexOf('[');
    const jsonEnd = t.lastIndexOf(']');
    if(jsonStart === -1 || jsonEnd === -1) return facts;
    const arr = JSON.parse(t.slice(jsonStart, jsonEnd+1));
    if(!Array.isArray(arr)) return facts;

    const blacklist = /(\+?\d[\d\s\-\(\)]{7,}\d)|(@)|\b(?:iban|bankk|kártya|card number)\b/i;
    for(const item of arr){
      const s = safeStr(item).trim();
      if(!s) continue;
      if(blacklist.test(s)) continue;
      const key = s.toLowerCase();
      if(!facts.some(x => safeStr(x).toLowerCase() === key)) facts.push(s);
    }
    return facts.slice(-80);
  }catch(e){
    return facts;
  }
}

async function summarizeIfNeeded({ profile, customer, messages, existingSummary }){
  if(!client) return existingSummary || '';
  const list = Array.isArray(messages) ? messages : [];
  if(list.length < 80) return existingSummary || '';

  const slice = list.slice(-120);
  const transcript = slice.map(m => {
    const who = m.from_kind === 'user' ? (customer?.nick || 'Ügyfél') : (profile?.nick || 'Profil');
    const t = m.type === 'image' ? '[KÉP]' : safeStr(m.text || '');
    return `${who}: ${t}`;
  }).join('\n');

  const instruction = 'Foglalod össze röviden (6-10 mondat), hogy miről szólt eddig a beszélgetés és mik a legfontosabb preferenciák/határok. Magyarul. Ne legyen erotikus leírás, csak lényeg.';

  const input = [
    { role:'system', content:[contentText(instruction)] },
    { role:'user', content:[contentText(transcript)] }
  ];

  try{
    const resp = await client.responses.create({ model: DEFAULT_MODEL, input, temperature: 0.25, max_output_tokens: 220 });
    const t = extractTextFromResponse(resp).trim();
    return t || (existingSummary || '');
  }catch(e){
    return existingSummary || '';
  }
}

module.exports = {
  moderateInputs,
  generateProfileReply,
  extractMemoryFacts,
  summarizeIfNeeded
};
