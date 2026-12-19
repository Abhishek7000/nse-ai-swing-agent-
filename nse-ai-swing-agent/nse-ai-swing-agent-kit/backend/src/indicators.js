const finite = (x) => Number.isFinite(Number(x));
const avg = (a) => a.length ? a.reduce((s,x)=>s+x,0)/a.length : null;

function sma(values, period) {
  return values.map((_,i)=>i+1<period ? null : avg(values.slice(i+1-period,i+1)));
}
function ema(values, period) {
  const out = Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2/(period+1);
  let prev = avg(values.slice(0,period));
  out[period-1] = prev;
  for(let i=period;i<values.length;i++){ prev = values[i]*k + prev*(1-k); out[i]=prev; }
  return out;
}
function rsi(values, period=14) {
  const out=Array(values.length).fill(null);
  if(values.length<=period) return out;
  let gains=0,losses=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1]; gains+=Math.max(d,0);losses+=Math.max(-d,0);}
  let ag=gains/period, al=losses/period;
  out[period]=al===0?100:100-100/(1+ag/al);
  for(let i=period+1;i<values.length;i++){
    const d=values[i]-values[i-1]; ag=(ag*(period-1)+Math.max(d,0))/period; al=(al*(period-1)+Math.max(-d,0))/period;
    out[i]=al===0?100:100-100/(1+ag/al);
  }
  return out;
}
function macd(values, fast=12, slow=26, signal=9) {
  const e1=ema(values,fast),e2=ema(values,slow);
  const line=values.map((_,i)=>e1[i]===null||e2[i]===null?null:e1[i]-e2[i]);
  const valid=line.filter(x=>x!==null);
  const sigValid=ema(valid,signal);
  let j=0;
  const sig=line.map(x=>x===null?null:sigValid[j++]);
  return {line,signal:sig,histogram:line.map((x,i)=>x===null||sig[i]===null?null:x-sig[i])};
}
function trueRanges(c) {
  return c.map((x,i)=>i===0?x.high-x.low:Math.max(x.high-x.low,Math.abs(x.high-c[i-1].close),Math.abs(x.low-c[i-1].close)));
}
function atr(c,period=14){return sma(trueRanges(c),period);}
function bollinger(v,period=20,mult=2){
 const mid=sma(v,period);
 return {mid,upper:mid.map((m,i)=>m===null?null:m+mult*Math.sqrt(avg(v.slice(i+1-period,i+1).map(x=>(x-avg(v.slice(i+1-period,i+1)))**2)))),lower:mid.map((m,i)=>m===null?null:m-mult*Math.sqrt(avg(v.slice(i+1-period,i+1).map(x=>(x-avg(v.slice(i+1-period,i+1)))**2))))};
}
function vwap(c) {
 let pv=0,vol=0;
 return c.map(x=>{const typical=(x.high+x.low+x.close)/3;pv+=typical*x.volume;vol+=x.volume;return vol?pv/vol:null;});
}
function stochastic(c,kPeriod=14,dPeriod=3){
 const k=c.map((x,i)=>{
  if(i+1<kPeriod)return null;
  const w=c.slice(i+1-kPeriod,i+1),lo=Math.min(...w.map(z=>z.low)),hi=Math.max(...w.map(z=>z.high));
  return hi===lo?50:100*(x.close-lo)/(hi-lo);
 });
 const valid=k.map(x=>x??NaN), d=sma(valid.map(x=>Number.isNaN(x)?0:x),dPeriod).map((x,i)=>i+1<kPeriod+dPeriod-1?null:x);
 return {k,d};
}
function adx(c,period=14){
 const n=c.length,tr=trueRanges(c),pdm=Array(n).fill(0),mdm=Array(n).fill(0);
 for(let i=1;i<n;i++){const up=c[i].high-c[i-1].high,down=c[i-1].low-c[i].low;pdm[i]=up>down&&up>0?up:0;mdm[i]=down>up&&down>0?down:0;}
 const atrS=sma(tr,period),p=sma(pdm,period),m=sma(mdm,period);
 const plus=tr.map((_,i)=>atrS[i]&&p[i]!==null?100*p[i]/atrS[i]:null),minus=tr.map((_,i)=>atrS[i]&&m[i]!==null?100*m[i]/atrS[i]:null);
 const dx=tr.map((_,i)=>plus[i]===null||minus[i]===null||plus[i]+minus[i]===0?null:100*Math.abs(plus[i]-minus[i])/(plus[i]+minus[i]));
 const vals=dx.map(x=>x??NaN), clean=vals.map(x=>Number.isNaN(x)?0:x), raw=sma(clean,period);
 const adxLine=raw.map((x,i)=>i<period*2-2?null:x);
 return {adx:adxLine,plusDI:plus,minusDI:minus};
}
function supertrend(c,period=10,mult=3){
 const a=atr(c,period), upper=Array(c.length).fill(null),lower=Array(c.length).fill(null),trend=Array(c.length).fill(null),direction=Array(c.length).fill(null);
 for(let i=0;i<c.length;i++){
  if(a[i]===null)continue;
  const mid=(c[i].high+c[i].low)/2,bu=mid+mult*a[i],bl=mid-mult*a[i];
  upper[i]=i&&upper[i-1]!==null&&c[i-1].close<=upper[i-1]?Math.min(bu,upper[i-1]):bu;
  lower[i]=i&&lower[i-1]!==null&&c[i-1].close>=lower[i-1]?Math.max(bl,lower[i-1]):bl;
  direction[i]=i&&direction[i-1]!==null?(direction[i-1]===1?(c[i].close<lower[i]?-1:1):(c[i].close>upper[i]?1:-1)):(c[i].close>=mid?1:-1);
  trend[i]=direction[i]===1?lower[i]:upper[i];
 }
 return {value:trend,direction};
}
function pivots(c){
 const x=c.at(-1); if(!x)return null;
 const p=(x.high+x.low+x.close)/3;
 return {pivot:p,r1:2*p-x.low,s1:2*p-x.high,r2:p+(x.high-x.low),s2:p-(x.high-x.low)};
}
function last(a){return a.length?a[a.length-1]:null;}
function calculateIndicators(c){
 const close=c.map(x=>x.close),vol=c.map(x=>x.volume),m=macd(close),bb=bollinger(close),st=stochastic(c),ax=adx(c),su=supertrend(c);
 const v=vwap(c),at=atr(c),rs=rsi(close),vols=sma(vol,20);
 return {
  price:last(close),vwap:last(v),rsi14:last(rs),
  macd:{line:last(m.line),signal:last(m.signal),histogram:last(m.histogram)},
  sma:{20:last(sma(close,20)),50:last(sma(close,50)),100:last(sma(close,100)),200:last(sma(close,200))},
  ema:{9:last(ema(close,9)),21:last(ema(close,21)),50:last(ema(close,50)),200:last(ema(close,200))},
  atr14:last(at),bollinger:{lower:last(bb.lower),middle:last(bb.mid),upper:last(bb.upper)},
  adx14:last(ax.adx),plusDI:last(ax.plusDI),minusDI:last(ax.minusDI),
  supertrend:{value:last(su.value),direction:last(su.direction)},
  stochastic:{k:last(st.k),d:last(st.d)},volume:last(vol),volumeSma20:last(vols),
  pivots:pivots(c)
 };
}
function validateCandles(c){
 if(!Array.isArray(c)||c.length<35)throw new Error("At least 35 chronological OHLCV candles are required; use 200+ for SMA200.");
 for(const x of c) if(!x||!["open","high","low","close","volume"].every(k=>finite(x[k]))||x.high<Math.max(x.open,x.close,x.low)||x.low>Math.min(x.open,x.close)||x.volume<0) throw new Error("Invalid OHLCV candle.");
}
export {sma,ema,rsi,macd,atr,bollinger,vwap,stochastic,adx,supertrend,calculateIndicators,validateCandles};
