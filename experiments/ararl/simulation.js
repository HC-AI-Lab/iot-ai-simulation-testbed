// === Agent class ===
var Agent      = Java.type('io.testbed.rl.Agent');
var ByteBuffer = Java.type('java.nio.ByteBuffer');
var ByteOrder  = Java.type('java.nio.ByteOrder');

// === Constants ===
var K = 4;
var INIT_ENERGY = 30780.0;   // 2 x AA, must match INIT_ENERGY_J in node.c
var MASK_PATH = java.lang.System.getenv("MASK_FILE");
if(MASK_PATH === null || (""+MASK_PATH).trim().length === 0) {
  MASK_PATH = "/workspace/masks/baseline/etx.yaml";
}

var RPL_ROOT_RANK      = 256;
var RPL_MIN_HOPRANKINC = 256;
var RPL_INFINITE_RANK  = 0xFFFF; // rpl-const.h -- RPL's own "no valid path" sentinel

// Worst-case hop value substituted when a candidate's live status_rank is
// invalid (0 = no dag joined, or RPL_INFINITE_RANK = no valid path right
// now). Must match Agent.java's HOP_NORM so it scales to exactly 1.0
// (maximally bad) instead of colliding with real hop counts.
var HOP_INVALID_FALLBACK = 16;

// ===================== DEBUG (single node, once per phase) =====================
// This is SAFE: it only prints for one node, once per TRAIN and once per RETRAIN.
var DEBUG_NODE_ID = 5;          // trace only this node
var DEBUG_ON = true;
var END_MS = 6000000; 

var _phase = "NONE";            // "TRAIN" or "RETRAIN"
var _dbgTrainDone = false;
var _dbgRetrainDone = false;

var totalDecisions = 0;
var decisionsByNode = {};         // mid -> count
var _printedDecisionSummary = false;
var _globalStopTriggered = false;
var _globalStopNode = -1;
var _loggedRetrainSkip = false;

function dbgOnce(mid, mats, candIds, candEtx, valid, idxChosen) {
  if (!DEBUG_ON) return;
  if (mid !== DEBUG_NODE_ID) return;

  if (_phase === "TRAIN" && _dbgTrainDone) return;
  if (_phase === "RETRAIN" && _dbgRetrainDone) return;

  var SArr = mats.SArr;
  var row0 = (SArr && SArr.length > 0) ? SArr[0] : null;
  var rowLen = row0 ? row0.length : -1;

  // short row dump (limit 12 vals)
  var row0Str = "";
  if (row0) {
    var lim = Math.min(row0.length, 12);
    var tmp = [];
    for (var i=0; i<lim; i++) tmp.push("" + row0[i]);
    row0Str = tmp.join(",");
  }

  var chosenParent = (idxChosen >= 0 && idxChosen < candIds.length) ? candIds[idxChosen] : 0;

  log.log(
    "DBG node=" + mid +
    " phase=" + _phase +
    " nn=" + candIds.length +
    " candIds=[" + candIds.join(",") + "]" +
    " candEtx=[" + candEtx.map(function(x){return x.toFixed(2)}).join(",") + "]" +
    " valid=[" + valid.map(function(b){return b?1:0}).join("") + "]" +
    " Factive=" + rowLen +
    " row0=[" + row0Str + "]" +
    " idx=" + idxChosen +
    " parent=" + chosenParent +
    "\n"
  );

  if (_phase === "TRAIN") _dbgTrainDone = true;
  if (_phase === "RETRAIN") _dbgRetrainDone = true;
}

function printNNMaxSummaryOnce(){
  if(_printedNNMaxSummary) return;
  if(time < END_MS - 1000) return;   // print in last 1s of sim

  var N = sim.getMotesCount();
  var c0=0,c1=0,c2=0,c3=0,c4=0,c5=0;

  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m || m.getID()===1) continue;
    var mid = m.getID();
    var mx = nnMaxByNode[mid];
    if(mx === undefined) mx = 0;

    if(mx<=0) c0++;
    else if(mx===1) c1++;
    else if(mx===2) c2++;
    else if(mx===3) c3++;
    else if(mx===4) c4++;
    else c5++;
  }

  log.log("NN_MAX_SUMMARY: maxNN=" + globalNNMax + " atNode=" + globalNNMaxNode +
          " perNodeMaxHist{0:" + c0 + ",1:" + c1 + ",2:" + c2 + ",3:" + c3 + ",4:" + c4 + ",5+:" + c5 + "}\n");

  _printedNNMaxSummary = true;
}

// ======================================================================
//  MASK YAML LOADER (supports 12 metrics)
// ======================================================================
function loadMaskYaml(path){
  var Files = Java.type("java.nio.file.Files");
  var Paths = Java.type("java.nio.file.Paths");
  var Charset = Java.type("java.nio.charset.StandardCharsets");

  var text = null;
  try {
    text = new java.lang.String(Files.readAllBytes(Paths.get(path)), Charset.UTF_8);
  } catch(e){
    log.log("MASK: cannot read " + path + ". Using fallback.\n");
    return null;
  }

  var cfg = {
    run:{ id:"unspecified", notes:"" },
    features:{
      all:false,
      // LINK
      etx:false, rssi:false, pfi:false,
      // NODE
      re:false, qo:false, mpiq:false, qlr:false, si:false, cc:false,
      // NETWORK
      hc:false, str:false, sr:false
    }
  };

  var lines = (""+text).split(/\r?\n/);
  var section = null;

  for(var li=0; li<lines.length; li++){
    var L = lines[li].replace(/\t/g,"  ");
    var hash = L.indexOf(" #");
    if(hash>=0) L = L.substring(0,hash);
    L = L.trim();
    if(!L) continue;

    if(L==="run:" || L==="features:"){
      section = L.slice(0,-1);
      continue;
    }

    var m = L.match(/^([A-Za-z0-9_\-]+)\s*:\s*(.*)$/);
    if(!m) continue;

    var key = m[1].toLowerCase();
    var raw = m[2];

    var val = (/^(true|false)$/i.test(raw))
              ? /^true$/i.test(raw)
              : raw.replace(/^"(.*)"$/,"$1").replace(/^'(.*)'$/,"$1");

    if(section==="run"){
      if(key==="id") cfg.run.id = ""+val;
      if(key==="notes") cfg.run.notes = ""+val;
    }
    else if(section==="features"){
      if(cfg.features.hasOwnProperty(key)) cfg.features[key] = !!val;
    }
  }

  return cfg;
}

// ======================================================================
// FIXED FEATURE ORDER (must match node.c + agent.java)
// ======================================================================
var ORDER = [
  "etx","rssi","pfi",                    // LINK (3)
  "re","qo","mpiq","qlr","si","cc",      // NODE (6)
  "hc","str","sr"                        // NETWORK (3)
];

// ======================================================================
// MASK BUILDER
// ======================================================================
function buildMaskFromConfig(cfg){
  var f = {};
  var all = cfg.features.all;

  for(var i=0;i<ORDER.length;i++)
    f[ORDER[i]] = all ? true : false;

  for(var k in cfg.features){
    if(k==="all") continue;
    if(f.hasOwnProperty(k)) f[k] = cfg.features[k];
  }

  var maskArr = [];
  var en = [];

  for(var j=0;j<ORDER.length;j++){
    var on = f[ORDER[j]];
    maskArr.push(on);
    if(on) en.push(ORDER[j]);
  }

  if(DEBUG_ON){
  log.log(
    "MASK_CONFIG run=" + cfg.run.id +
    " enabled={" + en.join(",") + "}\n"
  );
  log.log("MASK_BITS=" + maskArr.map(function(x){return x?1:0;}).join("") + "\n");
  }

  return Java.to(maskArr,"boolean[]");
}

// ======================================================================
// MEMORY HELPERS
// ======================================================================
function symOf(m, name){
  var s = m.getMemory().getSymbolMap().get(name);
  if(!s) throw "Symbol not found: " + name;
  return s;
}

// Safe getters: DO NOT break existing setup.
// If a symbol doesn't exist (because a feature isn't compiled/exported), return 0.
function getInt32(m,n){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getInt();
}
function getInt16(m,n){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getShort() & 0xFFFF;
}
function getInt8(m,n){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  return b[0] & 0xFF;
}
function getDouble(m,n){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getDouble();
}

function getInt320(m,n){ try { return getInt32(m,n); } catch(e){ return 0; } }
function getInt160(m,n){ try { return getInt16(m,n); } catch(e){ return 0; } }
function getInt80(m,n){  try { return getInt8(m,n);  } catch(e){ return 0; } }
function getDouble0(m,n){try { return getDouble(m,n);} catch(e){ return 0.0; } }

function getU8Array(m,n,K){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  var a=[];
  for(var i=0;i<K && i<b.length;i++) a.push(b[i]&0xFF);
  return a;
}
function getU16Array(m,n,K){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  var bb=ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN);
  var a=[];
  for(var i=0;i<K && (i*2+1)<b.length;i++){
    a.push(bb.getShort(i*2)&0xFFFF);
  }
  return a;
}
function getI16Array(m,n,K){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  var bb=ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN);
  var a=[];
  for(var i=0;i<K && (i*2+1)<b.length;i++){
    a.push(bb.getShort(i*2));  // signed int16_t
  }
  return a;
}

// Read contiguous double[] arrays (PFI is typically an array in C, best read this way).
function getDoubleArray(m, n, K){
  var s=symOf(m,n);
  var b=m.getMemory().getMemorySegment(s.addr,s.size);
  var bb=ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN);
  var a=[];
  for(var i=0;i<K && (i*8+7)<b.length;i++){
    a.push(bb.getDouble(i*8));
  }
  return a;
}

function getPFIArray(m){
  try { return getDoubleArray(m, "status_pfi", K); }
  catch(e){ return [0.0,0.0,0.0,0.0]; }
}

function setInt8(m, n, v){
  var s = symOf(m, n);
  var bb = ByteBuffer.allocate(1).order(ByteOrder.LITTLE_ENDIAN);
  bb.put(0, (v & 0xFF));
  m.getMemory().setMemorySegment(s.addr, bb.array());
}

function setInt16(m, n, v){
  var s = symOf(m, n);
  var bb = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN);
  bb.putShort(0, v & 0xFFFF);
  m.getMemory().setMemorySegment(s.addr, bb.array());
}

function u32(x){ return (x>>>0); }

// ======================================================================
// Rank/Hop utilities
// ======================================================================
// Returns -1 (sentinel) for RPL's invalid-rank states instead of silently
// producing a number that looks like a real hop count:
//   rank < RPL_ROOT_RANK    -> dag not joined (status_rank defaults to 0), or
//                               any other value below the root's own rank,
//                               which is never valid for a joined non-root node.
//   rank >= RPL_INFINITE_RANK -> RPL's own "no valid path" sentinel (0xFFFF).
// Without this check, rank=0 mapped to hc=0 ("right next to the root" --
// the opposite of what it means) and rank=RPL_INFINITE_RANK mapped to
// hc=254 (floor((0xFFFF-256)/256)), a plausible-looking but meaningless
// extreme hop count. Confirmed against a real run: ~72% of all HC readings
// were one of these two silently-corrupted values.
function rankToHops(rank){
  if(rank < RPL_ROOT_RANK || rank >= RPL_INFINITE_RANK) return -1;
  return Math.floor((rank - RPL_ROOT_RANK)/RPL_MIN_HOPRANKINC);
}

// Hop count for the HC state feature; invalid ranks map to HOP_INVALID_FALLBACK
function rankToHopsOrWorstCase(rank){
  var hops = rankToHops(rank);
  return (hops < 0) ? HOP_INVALID_FALLBACK : hops;
}

// Continuous path cost from RPL rank, used for the reward rank term (Eq. 11)
function rankToPathCost(rank){
  if(rank < RPL_ROOT_RANK || rank >= RPL_INFINITE_RANK) return -1;
  return (rank - RPL_ROOT_RANK) / RPL_MIN_HOPRANKINC;
}
function rankToPathCostOrWorstCase(rank){
  var cost = rankToPathCost(rank);
  return (cost < 0) ? HOP_INVALID_FALLBACK : cost;
}
// Calibrated to this project's actual UDGM radio config (transmitting_range
// 150m, interference_range 160m -> SS_STRONG=-10dBm .. SS_WEAK=-95dBm, per
// AbstractRadioMedium/UDGM). The old (dbm+100)/7 mapping assumed -100..-30dBm,
// which saturated at 10 for anything within ~35m and lost resolution exactly
// where multiple close candidates need distinguishing.
function rssiTo0to10(dbm){
  if(dbm===0x7fff || dbm===32767) return 0; // unknown sentinel
  var v=(dbm+95)/8.5;
  if(v<0) v=0; if(v>10) v=10;
  return v;
}

function printNNListOnce(){
  if(_printedNNList) return;
  if(_phase !== "RETRAIN") return;

  var N = sim.getMotesCount();
  var out = [];
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m || m.getID()===1) continue;
    var nn = getInt80(m, "status_num_neighbors"); // safe getter you already have
    if(nn >= 2) out.push(m.getID() + ":" + nn);
  }

  log.log("NNGE2 count=" + out.length + " list=[" + out.join(",") + "]\n");
  _printedNNList = true;
}

function printNNHistogramOnce(){
  if(_printedNNList) return;     // reuse same one-time flag
  if(_phase !== "RETRAIN") return;

  var N = sim.getMotesCount();
  var c0=0,c1=0,c2=0,c3=0,c4=0,c5=0;
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m || m.getID()===1) continue;
    var nn = getInt80(m,"status_num_neighbors");
    if(nn<=0) c0++;
    else if(nn===1) c1++;
    else if(nn===2) c2++;
    else if(nn===3) c3++;
    else if(nn===4) c4++;
    else c5++;
  }
  log.log("NN_HIST RETRAIN: nn0=" + c0 + " nn1=" + c1 + " nn2=" + c2 +
          " nn3=" + c3 + " nn4=" + c4 + " nn5p=" + c5 + "\n");
  _printedNNList = true;
}

function updateNNStats(){
  var N = sim.getMotesCount();
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m || m.getID()===1) continue;

    var mid = m.getID();
    var nn = getInt80(m, "status_num_neighbors");

    // per-node max
    var old = nnMaxByNode[mid];
    if(old === undefined || nn > old) nnMaxByNode[mid] = nn;

    // global max
    if(nn > globalNNMax){
      globalNNMax = nn;
      globalNNMaxNode = mid;
    }
  }
}

function printDecisionSummaryOnce(){
  if(_printedDecisionSummary) return;
  if(time < END_MS - 1000) return;   // last 1s

  var keys = Object.keys(decisionsByNode).sort(function(a,b){return (+a)-(+b);});
  var parts = [];
  for(var i=0;i<keys.length;i++){
    var k = keys[i];
    parts.push(k + ":" + decisionsByNode[k]);
  }

  log.log("DECISION_SUMMARY total=" + totalDecisions +
          " nodes=" + keys.length +
          " perNode=[" + parts.join(",") + "]\n");
  _printedDecisionSummary = true;
}

function findFirstDeadNodeByEnergy(){
  var N = sim.getMotesCount();
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m) continue;
    var mid = m.getID();
    if(mid === 1) continue; // sink

    var re = null;
    try { re = getDouble(m, "status_residual_energy"); } catch(e){ re = null; }
    if(re !== null && re <= 0.0) return mid;
  }
  return -1;
}

function maybeTriggerGlobalStopFromEnergy(){
  if(_globalStopTriggered) return;
  var deadNode = findFirstDeadNodeByEnergy();
  if(deadNode > 0) {
    broadcastGlobalStop(deadNode);
  }
}

function broadcastGlobalStop(triggerNodeId){
  if(_globalStopTriggered) return;
  _globalStopTriggered = true;
  _globalStopNode = triggerNodeId;

  var N = sim.getMotesCount();
  var flagged = 0;
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m) continue;
    try{
      setInt8(m, "status_global_stop", 1);
      flagged++;
    } catch(e){
      // Some motes (e.g. sink firmware) may not export this symbol.
    }
  }

  log.log("CTRL: GLOBAL_STOP triggerNode=" + triggerNodeId +
          " flaggedMotes=" + flagged + "\n");
}

// ======================================================================
// BUILD FEATURE MATRIX (12 metrics, masked, PFI per-parent)
// ======================================================================
function buildCandidateMatrixFor(mote, candIds, candEtx){

  var S=[];
  var hcArr=[], reArr=[], qoArr=[];
  var rssiArr = [];
  try { rssiArr = getI16Array(mote,"status_link_rssi_dbm",K); }
  catch(e){ rssiArr = [0x7fff,0x7fff,0x7fff,0x7fff]; }
  var pfiArr  = getPFIArray(mote);

  for(var r=0;r<candIds.length;r++){
    var row=[];
    var pid = candIds[r];
    var pm  = sim.getMoteWithID(pid);

    for(var j=0;j<mask.length;j++){
      if(!mask[j]) continue;

      var val=0;

      switch(j){

        // LINK --------------------------------------
        case 0: val = candEtx[r]; break;                                              // ETX (pure link ETX)
        case 1: val = rssiTo0to10((r < rssiArr.length) ? rssiArr[r] : 0x7fff); break; // RSSI
        case 2: val = (r < pfiArr.length) ? pfiArr[r] : 0.0; break;                  // PFI (windowed)

        // NODE --------------------------------------
        case 3: val = pm ? getDouble0(pm,"status_residual_energy") : 0; break;        // RE
        case 4: val = pm ? getInt320(pm,"status_qo") : 0; break;                      // QO
        case 5: val = pm ? getInt320(pm,"status_mpiq") : 0; break;                    // MPIQ
        case 6: val = pm ? getDouble0(pm,"status_qlr") : 0; break;                    // QLR (windowed)
        case 7: val = pm ? getDouble0(pm,"status_si") : 0; break;                     // SI (windowed)
        case 8: val = pm ? getInt160(pm,"status_cc") : 0; break;                      // CC (was PC)

        // NETWORK -----------------------------------
        case 9:  val = rankToHopsOrWorstCase(pm ? getInt160(pm,"status_rank") : 0); break; // HC
        case 10: val = pm ? getDouble0(pm,"status_str") : 0; break;                    // STR (real stretch)
        case 11: val = pm ? getInt320(pm,"status_sr") : 0; break;                      // SR
      }

      row.push(val);
    }

    S.push(Java.to(row,"double[]"));

    // Reward arrays (hc, re, qo) from parent snapshot.
    // qo = status_qo (live queue occupancy, 0..QUEUEBUF_CONF_NUM), matching
    // the paper's QU(a) = q/Q congestion term (Eq. 12) -- NOT status_qlr,
    // which is a cumulative-since-boot loss ratio the paper doesn't use here.
    // hc for the reward uses the continuous path cost (Eq. 11)
    if(pm){
      hcArr.push(rankToPathCostOrWorstCase(getInt160(pm,"status_rank")));
      reArr.push(getDouble0(pm,"status_residual_energy"));
      qoArr.push(getInt320(pm,"status_qo"));
    } else {
      hcArr.push(HOP_INVALID_FALLBACK); reArr.push(0); qoArr.push(0);
    }
  }

  return {
    SArr  : Java.to(S,"double[][]"),
    hcArr : Java.to(hcArr,"double[]"),
    reArr : Java.to(reArr,"double[]"),
    qoArr : Java.to(qoArr,"double[]")
  };
}

// ======================================================================
// DECISION ROUTINE
// ======================================================================
function decideAndSetParentFor(mote){

  var mid = mote.getID();
  if(mid===1) return;

  var nn = getInt80(mote, "status_num_neighbors");
  if(nn<=0){ setInt8(mote,"agent_waiting",0); return; }

  var ids = getU8Array(mote,"status_neighbor_ids",K);
  // status_link_etx_x100 = pure per-link ETX (the real ETX feature).
  // status_etx_x100 (path-cost proxy) is still exported by node.c for its own
  // internal top-K ranking, but is no longer read here.
  var exs = getU16Array(mote,"status_link_etx_x100",K);

  var candIds=[], candEtx=[];
  for(var i=0;i<nn && i<K;i++){       // safety: never exceed K
    candIds.push(ids[i]);
    candEtx.push(exs[i]/100.0);
  }
  
  if (DEBUG_ON && mid === DEBUG_NODE_ID) {
  log.log("DBG_IN node="+mid+" phase="+_phase+
          " nn="+nn+
          " ids=["+candIds.join(",")+"]"+
          " etx=["+candEtx.map(function(x){return x.toFixed(2)}).join(",")+"]\n");
  }

  if(candIds.length===0){ setInt8(mote,"agent_waiting",0); return; }

  var mats = buildCandidateMatrixFor(mote, candIds, candEtx);

  // valid must be length K, first candIds.length = true, others = false
  var valid = [];
  for (var i=0;i<K;i++){
    valid.push(i < candIds.length);
  }

  var ctrs = new Agent.Counters();
  ctrs.generated      = u32(getInt320(mote,"status_gen_count"));
  ctrs.delivered      = u32(getInt320(mote,"status_fwd_count"));
  ctrs.dropped        = u32(getInt320(mote,"status_qloss_count"));
  ctrs.residualEnergy = getDouble0(mote,"status_residual_energy");
  ctrs.hopCount       = rankToHopsOrWorstCase(getInt160(mote,"status_rank"));
  ctrs.rankViolations = u32(getInt320(mote,"status_parent_switches"));
  ctrs.etx            = (exs && exs.length>0) ? exs[0] : 0; // not used in Agent now, but fine

  totalDecisions++;
  decisionsByNode[mid] = (decisionsByNode[mid] || 0) + 1;

  var choice = agent.decide(
      mid,
      mats.SArr,
      Java.to(valid,"boolean[]"),
      ctrs,
      Java.to(candIds,"int[]"),
      mats.hcArr,
      mats.reArr,
      mats.qoArr
  );

  var idx = (typeof choice==="number") ? (choice|0) : 0;

  // Invalid slot: keep the current parent (Lei & Liu 2024, Algorithm 2)
  if (idx < 0 || idx >= candIds.length) {
    if (DEBUG_ON && mid === DEBUG_NODE_ID) {
      log.log("DBG_CHOICE node="+mid+" phase="+_phase+
              " idx="+idx+" INVALID -- keeping current parent\n");
    }
    dbgOnce(mid, mats, candIds, candEtx, valid, idx);
    setInt8(mote,"agent_waiting",0);
    return;
  }

  if (DEBUG_ON && mid === DEBUG_NODE_ID) {
  log.log("DBG_CHOICE node="+mid+" phase="+_phase+
          " idx="+idx+" parent="+candIds[idx]+"\n");
  }

  dbgOnce(mid, mats, candIds, candEtx, valid, idx);

  setInt16(mote,"agent_parent", candIds[idx]);
  
  var ap = getInt160(mote,"agent_parent");

  if (DEBUG_ON && mid === DEBUG_NODE_ID) {
    log.log("DBG_WB node="+mid+" wrote="+candIds[idx]+" readback="+ap+"\n");
  }
  
  setInt8(mote,"agent_waiting",0);
}

// ======================================================================
// MAIN LOOP
// ======================================================================
function assignParentsAll(){
  var N = sim.getMotesCount();
  for(var i=0;i<N;i++){
    var m = sim.getMote(i);
    if(!m || m.getID()===1) continue;
    try{ decideAndSetParentFor(m); }
    catch(e){ log.log("ERROR node="+m.getID()+" "+e+"\n"); }
  }
}

var cfg  = loadMaskYaml(MASK_PATH);
var mask = cfg ? buildMaskFromConfig(cfg)
               : Java.to([true,false,false,false,false,false,false,false,false,false,false,false],
                         "boolean[]");

var agent = new Agent(K, mask, INIT_ENERGY);

TIMEOUT(6000000, log.testOK());

while(true){
	YIELD();		
	
  if(msg.indexOf("ALL_NODES_TRAIN")>=0){
    _phase = "TRAIN";
    maybeTriggerGlobalStopFromEnergy();
    if(!_globalStopTriggered){
      assignParentsAll();
      log.log("CTRL: INIT_ASSIGN done\n");
    }
    continue;
  }
	if (msg.indexOf("ALL_NODES_RETRAIN") >= 0) {
	  _phase = "RETRAIN";
    maybeTriggerGlobalStopFromEnergy();
    if(_globalStopTriggered){
      if(!_loggedRetrainSkip){
        log.log("CTRL: RETRAIN skipped (global stop active)\n");
        _loggedRetrainSkip = true;
      }
      continue;
    }
    // assignParentsAll() first: decide() closes each mote's previous-phase
    // episode using this phase's fresh metrics (the actual outcome of that
    // decision), then opens a new one for the choice made now. endPhase()
    // must run after, so training samples from those freshly-closed
    // transitions rather than stale ones.
    assignParentsAll();
    agent.endPhase();
    printDecisionSummaryOnce();
	  continue;
	}
	log.log(time+"\t"+id+"\t"+msg+"\n");
}
