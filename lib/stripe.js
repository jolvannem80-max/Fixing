const fs = require('fs');
const path = require('path');
const Stripe = require('stripe');

const PKG_PATH = process.env.STRIPE_PACKAGES_PATH || path.join(__dirname, '..', 'config', 'stripe.packages.json');

function loadPackages(){
  try{
    const raw = fs.readFileSync(PKG_PATH, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(p=>p && p.priceId && p.priceId !== 'REPLACE_WITH_STRIPE_PRICE_ID') : [];
  }catch(e){
    return [];
  }
}

function getStripe(){
  const key = process.env.STRIPE_SECRET_KEY;
  if(!key) return null;
  return new Stripe(key);
}

function findPackageByPriceId(priceId){
  const pkgs = loadPackages();
  return pkgs.find(p => String(p.priceId||'').trim() === String(priceId||'').trim()) || null;
}

module.exports = {
  loadPackages,
  getStripe,
  findPackageByPriceId
};
