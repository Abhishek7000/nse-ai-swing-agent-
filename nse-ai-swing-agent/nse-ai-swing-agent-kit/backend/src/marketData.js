// Live data adapter contract. Deliberately refuses to fabricate candles.
// Implement this with an authorised provider's current API and instrument-token map.
export async function getCandles(symbol,timeframe){
 const provider=process.env.MARKET_DATA_PROVIDER||"unconfigured";
 if(provider==="unconfigured") throw Object.assign(new Error("Market-data provider is not configured. No demo or fabricated candles are used."),{status:503});
 throw Object.assign(new Error(`Provider '${provider}' has no adapter implemented yet. Add an authorised adapter before scanning.`),{status:503});
}
