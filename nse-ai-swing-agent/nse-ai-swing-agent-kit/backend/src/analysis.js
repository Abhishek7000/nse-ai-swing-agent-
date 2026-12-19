import {calculateIndicators,validateCandles} from "./indicators.js";
const n=(x)=>Number.isFinite(x)?x:null;
export function analyzeCandles(candles,{capital=50000,riskPercent=0.5}={}){
 validateCandles(candles);
 const x=calculateIndicators(candles),p=x.price;
 let score=50; const reasons=[];
 const add=(ok,points,yes,no)=>{score+=ok?points:-points;reasons.push(ok?yes:no);};
 add(x.ema[9]!==null&&x.ema[21]!==null&&x.ema[9]>x.ema[21],8,"EMA 9 above EMA 21","EMA 9 not above EMA 21");
 add(x.sma[20]!==null&&p>x.sma[20],5,"Price above SMA 20","Price below SMA 20");
 add(x.sma[50]!==null&&p>x.sma[50],5,"Price above SMA 50","Price below SMA 50");
 add(x.sma[200]!==null&&p>x.sma[200],6,"Price above SMA 200","Price below SMA 200");
 add(x.vwap!==null&&p>x.vwap,6,"Price above session VWAP","Price below session VWAP");
 add(x.rsi14!==null&&x.rsi14>=50&&x.rsi14<=70,6,"RSI bullish zone (50–70)","RSI outside bullish zone");
 add(x.macd.histogram!==null&&x.macd.histogram>0,8,"MACD histogram positive","MACD histogram not positive");
 add(x.adx14!==null&&x.adx14>=20&&x.plusDI>x.minusDI,7,"ADX trend strength with +DI leading","ADX/+DI trend confirmation absent");
 add(x.supertrend.direction===1,7,"Supertrend bullish","Supertrend bearish");
 add(x.volumeSma20!==null&&x.volume>x.volumeSma20,4,"Volume above 20-period average","Volume not above average");
 score=Math.max(0,Math.min(100,score));
 const atr=x.atr14;
 const entry=p;
 const stop=atr?Math.max(0,p-1.5*atr):null;
 const target=atr?p+3*atr:null;
 const riskPerShare=stop===null?null:entry-stop;
 const riskAmount=capital*(riskPercent/100);
 const byRisk=riskPerShare>0?Math.floor(riskAmount/riskPerShare):0;
 const byCapital=Math.floor(capital/entry);
 const quantity=Math.max(0,Math.min(byRisk,byCapital));
 const stance=score>=75?"Strong bullish setup":score>=60?"Bullish bias":score<=35?"Bearish / avoid long": "Neutral / wait";
 return {score,stance,price:entry,entry,stopLoss:stop,target,riskReward:stop&&target?(target-entry)/(entry-stop):null,
  position:{capital,riskPercent,riskAmount,quantity,maxExposure:quantity*entry},
  indicators:x,reasons,disclaimer:"Rule-based research only. Verify live quotes, liquidity, spreads and levels; not investment advice."};
}
