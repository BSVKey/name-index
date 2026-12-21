/*
 * BSVKey static name+page index builder (GitHub Actions).
 * Scans the on-chain CHOST registry: NAME claims (first-claim-wins) + XFER transfers
 * (honoured only if signed by the then-current owner) + Name Market LIST / SALE / DELIST
 * records + each owner's published pages.
 * Output: docs/names.json  { names: { name: { owner, txid, page, lock? } } }
 *   owner = current owner after any transfers/sales; txid = the record that set it;
 *   page  = the tx of the page that name serves (tagged page, else owner's default), or null;
 *   unsure = true while a record that shows the owner's key can't be checked yet: the owner may have changed.
 *   lock  = { txid, vout, expiry, height, offer? } while the name is listed for sale; offer = { txid, hex }
 *           is the seller's signed half of the sale from an on-chain OFFER record, so the market's
 *           order book can always be rebuilt from the chain (and from this file).
 * Market rules (same as bsvkey.com mkt-core.js): a LIST makes vout 2 a 1-sat lock coin; while the
 * lock is live (record height <= expiry) ownership only moves via a record whose input 0 spends it.
 * SALE: input 0 spends the lock, new owner = signer of input 1. DELIST clears the lock.
 * Who signed: the public key in an input is only a claim (anyone can spend an output that asks for no signature and
 * show someone else's key). It counts when the output it spends is P2PKH to that key and the signature checks out over
 * the whole transaction (SIGHASH_ALL). See signersOf. A read that fails is never kept as an answer: it is tried again
 * on the next run.
 * Incremental via a tx cache (.cache/txcache.json). Zero deps: Node 18+.
 */
'use strict'
const fs = require('fs'); const path = require('path'); const crypto = require('crypto')
const NETWORK = (process.env.NETWORK || 'main') === 'test' ? 'test' : 'main'
const REGISTRY_ADDRESS = process.env.REGISTRY_ADDRESS || '1G6sLZX7FEsho13aei7iVygWaJhrSXDsrM'
const WOC_API_KEY = process.env.WOC_API_KEY || ''
const THROTTLE_MS = parseInt(process.env.THROTTLE_MS || (WOC_API_KEY ? '300' : '150'), 10)   // with a key, stay under the free tier's 3 req/s; set THROTTLE_MS for paid plans
const OUT = process.env.OUT || 'docs/names.json'
const CACHE = process.env.CACHE || '.cache/txcache.json'
const CACHE_V = 2   // raise when cached answers must be worked out again (2: signers are proven)
const MAX_MISS = parseInt(process.env.MAX_MISS || '36', 10)   // runs a tx may stay unreadable before the index goes on without it, so one odd tx can't hold it for good
const CHOST_PREFIX = 'CHOSTv1'
const API = `https://api.whatsonchain.com/v1/bsv/${NETWORK}`
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function mkdirp(f){ fs.mkdirSync(path.dirname(f), { recursive: true }) }
function loadCache(){ try { const j = JSON.parse(fs.readFileSync(CACHE, 'utf8')); if (j.v === CACHE_V) return { v: CACHE_V, reg: j.reg || {}, pub: j.pub || {}, miss: j.miss || {} } } catch {} return { v: CACHE_V, reg: {}, pub: {}, miss: {} } }
function saveCache(c){ mkdirp(CACHE); fs.writeFileSync(CACHE, JSON.stringify(c)) }

// One WhatsOnChain read (a POST when body is given). A busy answer is retried, every second time without the key: a
// key over its limit would otherwise refuse every read.
async function woc(p, body){
  for (let i = 0; i < 5; i++){ const headers = WOC_API_KEY && i % 2 === 0 ? { Authorization: WOC_API_KEY } : {}   // per docs.whatsonchain.com: raw key, no prefix
    const r = await fetch(API + p, body ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers })
    if (r.status === 429){ await sleep(1500 * (i + 1)); continue }
    if (!r.ok) throw new Error(r.status + ' ' + p)
    await sleep(THROTTLE_MS); const t = await r.text(); try { return JSON.parse(t) } catch { return t } }
  throw new Error('rate-limited: ' + p) }
// Full confirmed history via the paginated endpoint. No fallback to the legacy /history: it returns
// only the newest 100 txs, and on 2026-10-12 a transient error here sent a run down that path and
// published an index of 30 names instead of 114. A failure now aborts the run, so the last good
// names.json stays live.
async function getHistory(addr){
  let out = [], token = null, guard = 0
  do { const j = await woc(`/address/${addr}/confirmed/history?limit=1000${token ? '&token=' + token : ''}`)
    if (!j || !Array.isArray(j.result)) throw new Error('unexpected history response for ' + addr)
    out = out.concat(j.result.map(r => ({ txid: r.tx_hash, height: r.height || 0 })))
    token = j.nextPageToken || null } while (token && ++guard < 10000)
  return out }

function scriptPushesFromHex(hex){ const s = String(hex || '').toLowerCase(); const pushes = []; let i = 0, saw = false
  while (i + 2 <= s.length){ const op = parseInt(s.substr(i, 2), 16); i += 2
    if (!saw){ if (op === 0x6a) saw = true; continue }
    let len = 0
    if (op >= 0x01 && op <= 0x4b) len = op
    else if (op === 0x4c){ len = parseInt(s.substr(i, 2), 16) || 0; i += 2 }
    else if (op === 0x4d){ len = parseInt((s.substr(i, 4).match(/../g) || []).reverse().join(''), 16) || 0; i += 4 }
    else if (op === 0x4e){ len = parseInt((s.substr(i, 8).match(/../g) || []).reverse().join(''), 16) || 0; i += 8 }
    else continue
    pushes.push(s.substr(i, len * 2)); i += len * 2 }
  return pushes }
const hx = (h) => { try { return Buffer.from(h, 'hex').toString('utf8') } catch { return '' } }
// A registry tx → {kind:'name',name,owner} | {kind:'xfer',name,newOwner} | {kind:'list',name,expiry} | {kind:'sale',name,price} | {kind:'delist',name} | null
function registryRecordFromTx(t){ for (const o of (t.vout || [])){ const hex = ((o.scriptPubKey || {}).hex || '').toLowerCase()
  if (!/^(00)?6a/.test(hex)) continue; const p = scriptPushesFromHex(hex).map(hx)
  if (p[0] !== CHOST_PREFIX) continue
  const name = String(p[2] || '').toLowerCase()
  if (p[1] === 'NAME' && name && p[3]) return { kind: 'name', name, owner: p[3] }
  if (p[1] === 'XFER' && name && p[3]) return { kind: 'xfer', name, newOwner: p[3] }
  if (p[1] === 'LIST' && name && /^\d+$/.test(p[3] || '')) return { kind: 'list', name, expiry: parseInt(p[3], 10) }
  if (p[1] === 'SALE' && name) return { kind: 'sale', name, price: parseInt(p[3], 10) || 0 }
  if (p[1] === 'DELIST' && name) return { kind: 'delist', name }
  if (p[1] === 'OFFER' && name && /^[0-9a-f]{100,}$/i.test(p[3] || '')) return { kind: 'offer', name, offerHex: String(p[3]).toLowerCase() } } return null }
// Input 0 outpoint ('txid:vout') of a raw tx hex.
function offerOutpoint(hex){ const h = String(hex || ''); let i = 8
  const f = parseInt(h.substr(i, 2), 16); i += f < 0xfd ? 2 : f === 0xfd ? 6 : f === 0xfe ? 10 : 18
  const txid = (h.substr(i, 64).match(/../g) || []).reverse().join(''); i += 64
  const vout = parseInt((h.substr(i, 8).match(/../g) || []).reverse().join(''), 16)
  return txid.length === 64 ? txid + ':' + vout : null }
// OFFER: kept only if signed by the current owner and it spends the name's live lock (same as mkt-core attachOffer).
function attachOffer(names, r){ const cur = names[r.name]
  if (!cur || !cur.lock || r.signer0 !== cur.owner) return
  if (offerOutpoint(r.offerHex) !== cur.lock.txid + ':' + cur.lock.vout) return
  cur.lock.offer = { txid: r.txid, hex: r.offerHex } }
const LOCK_VOUT = 2
// Apply one registry record (rules identical to bsvkey.com mkt-core.js applyRecord).
function applyRecord(names, r){ const cur = names[r.name]
  if (r.kind === 'name'){ if (!cur) names[r.name] = { owner: r.owner, txid: r.txid, lock: null }; return }
  if (!cur || !r.signer0 || r.signer0 !== cur.owner) return                       // only the current owner acts
  const spendsLock = !!(cur.lock && r.spends0 === cur.lock.txid + ':' + cur.lock.vout)
  const lockLive = !!(cur.lock && r.height <= cur.lock.expiry)
  if (lockLive && !spendsLock) return                                              // listed: only via the lock coin
  if (r.kind === 'sale'){ if (spendsLock && r.signer1){ cur.owner = r.signer1; cur.txid = r.txid; cur.lock = null } return }
  if (r.kind === 'xfer'){ cur.owner = r.newOwner; cur.txid = r.txid; cur.lock = null; return }
  if (r.kind === 'delist'){ cur.lock = null; return }
  if (r.kind === 'list'){ cur.lock = { txid: r.txid, vout: LOCK_VOUT, expiry: r.expiry, height: r.height } } }
// Height order, but a record whose input 0 spends another registry tx goes after it (same block).
function orderRecords(recs){ const ids = new Set(recs.map(r => r.txid)); const done = new Set(); const waiting = new Map(); const out = []
  const emit = (r) => { out.push(r); done.add(r.txid); const w = waiting.get(r.txid); if (w){ waiting.delete(r.txid); w.forEach(emit) } }
  for (const r of recs){ const parent = r.spends0 ? r.spends0.split(':')[0] : null
    if (parent && parent !== r.txid && ids.has(parent) && !done.has(parent)){ if (!waiting.has(parent)) waiting.set(parent, []); waiting.get(parent).push(r) } else emit(r) }
  for (const w of waiting.values()) w.forEach(emit)
  return out }
// A page record → {kind:'pub',site} | {kind:'del',site} | null  (DEL = tombstone: owner removed the page)
function pubRecordFromTx(t){ for (const o of (t.vout || [])){ const hex = ((o.scriptPubKey || {}).hex || '').toLowerCase()
  if (!/^(00)?6a/.test(hex)) continue; const p = scriptPushesFromHex(hex).map(hx)
  if (p[0] !== CHOST_PREFIX) continue
  if (p[1] === 'PUB' && p[2] != null) return { kind: 'pub', site: (p[4] || '').toLowerCase() }
  if (p[1] === 'DEL') return { kind: 'del', site: (p[2] || '').toLowerCase() } } return null }

// ---------- raw transactions ----------
const sha256 = (b) => crypto.createHash('sha256').update(b).digest()
const dsha = (b) => sha256(sha256(b))
// Raw tx hex -> { txid, version, vin: [{ txid, vout, script, seq }], vout: [{ sats, script, scriptPubKey: { hex } }], lock }, or null.
// version, seq, sats and lock stay as the raw bytes, ready for the signature check. Raw, because the decoded
// endpoint cuts scripts at 100000 chars (~50 KB), which hides the site tag of a bigger page.
function parseTx(hex){ const b = Buffer.from(String(hex || '').trim(), 'hex'); let i = 0
  const take = (n) => { if (i + n > b.length) throw new Error('short'); i += n; return b.subarray(i - n, i) }
  const vi = () => { const f = take(1)[0]; return f < 0xfd ? f : f === 0xfd ? take(2).readUInt16LE() : f === 0xfe ? take(4).readUInt32LE() : Number(take(8).readBigUInt64LE()) }
  try { const t = { txid: Buffer.from(dsha(b)).reverse().toString('hex'), version: take(4), vin: [], vout: [] }
    for (let n = vi(); n > 0; n--) t.vin.push({ txid: Buffer.from(take(32)).reverse().toString('hex'), vout: take(4).readUInt32LE(), script: take(vi()), seq: take(4) })
    for (let n = vi(); n > 0; n--) t.vout.push({ sats: take(8), script: take(vi()), get scriptPubKey(){ return { hex: this.script.toString('hex') } } })
    t.lock = take(4); return i === b.length ? t : null } catch { return null } }
// Map txid -> parsed tx: 20 per request, then one by one for any the bulk answer left out. An answer counts only if it
// hashes to a txid asked for. What can't be read is left out.
async function readTxs(txids){ const need = new Set(txids); const out = new Map(); const ids = [...need]
  const keep = (hex) => { const t = parseTx(hex); if (t && need.has(t.txid)) out.set(t.txid, t) }
  for (let i = 0; i < ids.length; i += 20){ try { for (const o of (await woc('/txs/hex', { txids: ids.slice(i, i + 20) })) || []) if (o && o.hex) keep(o.hex) } catch {} }
  let failed = 0
  for (const id of ids){ if (out.has(id)) continue
    try { keep(await woc(`/tx/${id}/hex`)); failed = 0 } catch { if (++failed >= 10) break } }   // ten in a row: the reader is down, the next run continues
  return out }
const readDecoded = async (txid) => { try { const t = await woc(`/tx/hash/${txid}`); return t && Array.isArray(t.vout) ? t : null } catch { return null } }

// ---------- who signed ----------
const VERSION = NETWORK === 'test' ? 0x6f : 0x00
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest()
function addressOf(h160){ const p = Buffer.concat([Buffer.from([VERSION]), h160]); const f = Buffer.concat([p, dsha(p).subarray(0, 4)])
  let n = BigInt('0x' + f.toString('hex')); let s = ''; while (n > 0n){ s = B58[Number(n % 58n)] + s; n /= 58n } for (const x of f){ if (x) break; s = '1' + s } return s }
// A P2PKH address with a valid checksum. A claim's owner is free text on-chain, so check it before looking it up.
function isAddress(s){ s = String(s || ''); if (!/^[1-9A-HJ-NP-Za-km-z]{25,35}$/.test(s)) return false
  let n = 0n; for (const c of s) n = n * 58n + BigInt(B58.indexOf(c))
  const h = n.toString(16).padStart(50, '0'); return h.length === 50 && addressOf(Buffer.from(h.slice(2, 42), 'hex')) === s }
// What input i shows: { txid, vout } of the output it spends, its signature, public key and that key's address. Null
// unless it is exactly one signature that covers the whole transaction (SIGHASH_ALL, ANYONECANPAY allowed: sale offers use it) and one key.
function claimOf(t, i){ const v = t.vin[i]; const s = v ? v.script : []; const n = s[0]; if (!(n >= 9 && n <= 73)) return null
  const sig = s.subarray(1, 1 + n); const pub = s.subarray(2 + n)
  if (s[1 + n] !== pub.length || sig[0] !== 0x30 || (sig[n - 1] & 0x7f) !== 0x41) return null
  if (!(pub.length === 33 && (pub[0] === 2 || pub[0] === 3)) && !(pub.length === 65 && pub[0] === 4)) return null
  const h = hash160(pub); return { txid: v.txid, vout: v.vout, sig, pub, address: addressOf(h), lock: `76a914${h.toString('hex')}88ac` } }
const varint = (n) => { if (n < 0xfd) return Buffer.from([n]); const b = Buffer.alloc(n < 0x10000 ? 3 : 5); b[0] = n < 0x10000 ? 0xfd : 0xfe; if (n < 0x10000) b.writeUInt16LE(n, 1); else b.writeUInt32LE(n, 1); return b }
const outpoint = (v) => { const o = Buffer.alloc(4); o.writeUInt32LE(v.vout); return Buffer.concat([Buffer.from(v.txid, 'hex').reverse(), o]) }
const SPKI = { 33: Buffer.from('3036301006072a8648ce3d020106052b8104000a032200', 'hex'), 65: Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex') }
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n
// Did claim c's key sign input i of t, spending output o ({ sats, script })? The site's code asks the SDK the same question.
function signedBy(t, i, c, o){ if (!o || o.script.toString('hex') !== c.lock) return false
  const acp = (c.sig[c.sig.length - 1] & 0x80) !== 0; const zero = Buffer.alloc(32); const type = Buffer.from([c.sig[c.sig.length - 1], 0, 0, 0])
  const outs = Buffer.concat(t.vout.flatMap(x => [x.sats, varint(x.script.length), x.script]))
  const preimage = Buffer.concat([t.version, acp ? zero : dsha(Buffer.concat(t.vin.map(outpoint))), acp ? zero : dsha(Buffer.concat(t.vin.map(v => v.seq))), outpoint(t.vin[i]), varint(o.script.length), o.script, o.sats, t.vin[i].seq, dsha(outs), t.lock, type])
  const der = c.sig.subarray(0, -1)
  try { const at = 4 + der[3]; if (t.version.readUInt32LE() <= 1 && BigInt('0x' + der.subarray(at + 2, at + 2 + der[at + 1]).toString('hex')) > HALF_N) return false   // the network's low-S rule
    return crypto.verify('sha256', sha256(preimage), { key: Buffer.concat([SPKI[c.pub.length], c.pub]), format: 'der', type: 'spki' }, der) } catch { return false } }
// For each [tx, input]: the address that signed it, null if the key it shows did not, or undefined if the output it
// spends can't be read. A parent too big to serve raw is taken from its decoded form: a wrong value there can only make a good
// signature fail, never a bad one pass.
async function signersOf(list){ const claims = list.map(([t, i]) => claimOf(t, i)); const have = new Map(list.map(([t]) => [t.txid, t])); const out = []
  const parents = await readTxs(claims.filter(c => c && !have.has(c.txid)).map(c => c.txid)); const dec = new Map()
  for (const [k, [t, i]] of list.entries()){ const c = claims[k]; if (!c){ out.push(null); continue }
    let src = have.get(c.txid) || parents.get(c.txid)
    if (!src){ if (!dec.has(c.txid)) dec.set(c.txid, await readDecoded(c.txid)); const d = dec.get(c.txid); if (!d){ out.push(undefined); continue }
      src = { vout: d.vout.map(o => { const sats = Buffer.alloc(8); sats.writeBigUInt64LE(BigInt(Math.round((o.value || 0) * 1e8))); return { sats, script: Buffer.from((o.scriptPubKey || {}).hex || '', 'hex') } }) } }
    out.push(signedBy(t, i, c, src.vout[c.vout]) ? c.address : null) }
  return out }
// The address input 0 of a decoded tx shows (a claim, see above).
const shownIn = (d) => { const s = (((d.vin || [])[0] || {}).scriptSig || {}).hex; const c = s && claimOf({ vin: [{ script: Buffer.from(s, 'hex') }] }, 0); return c ? c.address : null }

async function main(){
  const cache = loadCache()
  let prev = {}; try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')) || {} } catch {}
  // Counts a tx that could not be read this run. False once it has failed for MAX_MISS runs: go on without it (it is still tried).
  const waiting = (txid) => (cache.miss[txid] = (cache.miss[txid] || 0) + 1) <= MAX_MISS
  const read = (txid) => { delete cache.miss[txid] }
  // 1) registry records, oldest first. open: records whose signer can't be told yet, never cached.
  //    hold: the block of the first registry tx that can't be read at all. The index stops before it, and clients replay from there.
  const reg = await getHistory(REGISTRY_ADDRESS); reg.sort((a, b) => (a.height || 1e12) - (b.height || 1e12))
  const newReg = reg.filter(h => !(h.txid in cache.reg)); let fetched = 0; const open = {}; let hold = Infinity
  { const txs = await readTxs(newReg.map(h => h.txid)); const ask = []; const recOf = new Map()
    for (const h of newReg){ const t = txs.get(h.txid) || await readDecoded(h.txid)
      if (!t){ if (waiting(h.txid)) hold = Math.min(hold, h.height || 0); continue }
      const rec = registryRecordFromTx(t); fetched++
      if (!rec || rec.kind === 'name'){ cache.reg[h.txid] = rec || false; read(h.txid); continue }   // a claim names its owner: no signer needed
      const v0 = (t.vin || [])[0]; rec.spends0 = (v0 && v0.txid) ? v0.txid + ':' + v0.vout : null
      if (!txs.has(h.txid)){ open[h.txid] = { ...rec, unread: waiting(h.txid), shown: shownIn(t) }; continue }   // decoded only: the signature can't be checked
      read(h.txid); recOf.set(h.txid, rec); ask.push([t, 0]); if (rec.kind === 'sale') ask.push([t, 1]) }
    const by = await signersOf(ask); const signers = new Map()
    ask.forEach(([t, i], k) => { if (!signers.has(t.txid)) signers.set(t.txid, { t, s: [] }); signers.get(t.txid).s[i] = by[k] })
    for (const [txid, rec] of recOf){ const { t, s } = signers.get(txid); const lost = s.findIndex((x, i) => i in s && x === undefined)
      if (lost >= 0){ const c = claimOf(t, 0); open[txid] = { ...rec, unread: waiting(claimOf(t, lost).txid), shown: c && c.address }; continue }
      rec.signer = s[0]; if (rec.kind === 'sale') rec.signer1 = s[1]; cache.reg[txid] = rec
      t.vin.forEach(v => read(v.txid)) } }
  // 2) apply ownership: first NAME = original owner; XFER / LIST / SALE / DELIST only by the current
  //    owner, and while a name is listed only through its lock coin (see applyRecord)
  const names = {}
  const recs = []
  for (const h of reg){ const c = cache.reg[h.txid] || open[h.txid]; if (!c || (h.height || 0) >= hold) continue
    recs.push(Object.assign({}, c, { txid: h.txid, height: h.height || 0, signer0: c.signer })) }
  for (const r of orderRecords(recs)){
    if (r.unread){ const cur = names[r.name]; if (cur && cur.owner === r.shown) cur.unsure = true }   // same rule as mkt-core.js replay
    else if (r.kind === 'offer') attachOffer(names, r); else applyRecord(names, r) }
  for (const rec of Object.values(names)){ if (!rec.lock) delete rec.lock }
  // 3) pages per (current) owner — newest record per site wins; a DEL (tombstone) removes it;
  //    a page counts only if the owner SIGNED the tx (a tx that merely pays the owner — a fee, or
  //    a spoof — can't seed a page pointer). decided[site]: txid (live) | null (removed).
  //    An owner that is not an address can't sign anything, so it has no pages.
  const owners = [...new Set(Object.values(names).map(n => n.owner))].filter(isAddress)
  const ownerDecided = {}; const keep = new Set()   // keep: owners with a newer record that can't be read yet; their last published pages stay
  for (const owner of owners){ const hist = await getHistory(owner)
    hist.sort((a, b) => (b.height || 1e12) - (a.height || 1e12))   // newest first
    const news = hist.filter(h => cache.pub[h.txid] === undefined); const txs = await readTxs(news.map(h => h.txid)); const ask = []
    for (const h of news){ const t = txs.get(h.txid)
      if (t){ read(h.txid); fetched++; const r = pubRecordFromTx(t); if (r) ask.push([t, 0, r]); else cache.pub[h.txid] = false; continue }
      const d = await readDecoded(h.txid); if (d && shownIn(d) !== owner) continue   // not this owner's record, whatever it holds
      if (waiting(h.txid)) keep.add(owner) }
    const by = await signersOf(ask)
    ask.forEach(([t, , r], k) => { const c = claimOf(t, 0)
      if (by[k] !== undefined){ cache.pub[t.txid] = { kind: r.kind, site: r.site, signer: by[k] }; if (c) read(c.txid) } else if (c.address === owner && waiting(c.txid)) keep.add(owner) })
    const decided = {}
    for (const h of hist){ const c = cache.pub[h.txid]
      if (!c || c.signer !== owner) continue                        // only pages this owner actually signed
      const key = c.site || ''
      if (key in decided) continue                                  // newest record for this site already decided
      decided[key] = (c.kind === 'pub') ? h.txid : null             // DEL → removed
    }
    ownerDecided[owner] = decided }
  for (const [name, rec] of Object.entries(names)){ const d = ownerDecided[rec.owner] || {}
    const own = (name in d) ? d[name] : undefined                   // this name's own page (txid) or removal (null)
    rec.page = (own !== undefined) ? own : (('' in d) ? d[''] : null)   // else fall back to the owner's default page
    const was = (prev.names || {})[name]; if (keep.has(rec.owner) && was && was.owner === rec.owner) rec.page = was.page || null }

  // height = newest registry block scanned; clients replay registry txs at >= height to catch up
  const height = Math.min(hold, reg.reduce((m, h) => Math.max(m, h.height || 0), 0))
  const out = { schema: 'bsvkey-names/3', network: NETWORK, registry: REGISTRY_ADDRESS, updated: new Date().toISOString(), height, count: Object.keys(names).length, names }
  // Claims are permanent, so a run that finds fewer names than the live index is a bad read, not news.
  const prevCount = prev.count || 0
  // The cache holds only successful fetches, so keep it even when refusing: the next run retries just the misses.
  if (out.count < prevCount && !process.env.ALLOW_SHRINK){ saveCache(cache); throw new Error(`refusing to publish ${out.count} names (live index has ${prevCount}); set ALLOW_SHRINK=1 to override`) }
  mkdirp(OUT); fs.writeFileSync(OUT, JSON.stringify(out)); saveCache(cache)
  console.log(`wrote ${OUT}: ${out.count} names, ${owners.length} owners, ${fetched} new tx fetched`)
}
module.exports = { parseTx, claimOf, signedBy, isAddress }
if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })
