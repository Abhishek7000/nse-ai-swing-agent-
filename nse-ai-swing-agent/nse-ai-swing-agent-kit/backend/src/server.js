import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import {analyzeCandles} from "./analysis.js";
import {getCandles} from "./marketData.js";
const app=express(),port=Number(process.env.PORT||5000);
app.use(helmet()); app.use(cors({origin:process.env.FRONTEND_ORIGIN?.split(",")||"http://localhost:5173"}));
app.use(express.json({limit:"1mb"}));
app.get("/api/health",(_,res)=>res.json({ok:true,service:"nse-swing-agent-api",marketData:process.env.MARKET_DATA_PROVIDER||"unconfigured"}));
app.get("/api/config",(_,res)=>res.json({manualExecution:true,indicators:["VWAP","RSI14","MACD12-26-9","SMA20/50/100/200","EMA9/21/50/200","ATR14","Bollinger20,2","ADX14","+DI","-DI","Supertrend10,3","Stochastic14,3","VolumeSMA20","Pivot levels"]}));
app.post("/api/analyze",(req,res)=>{
 try{const {candles,capital=50000,riskPercent=0.5}=req.body||{};res.json(analyzeCandles(candles,{capital:Number(capital),riskPercent:Number(riskPercent)}));}
 catch(e){res.status(400).json({error:e.message});}
});
app.post("/api/scan",async(req,res)=>{
 try{
  const {symbols=[],timeframe="1day",capital=50000,riskPercent=0.5}=req.body||{};
  if(!Array.isArray(symbols)||!symbols.length||symbols.length>100)return res.status(400).json({error:"Provide 1–100 NSE symbols."});
  const rows=[];
  for(const symbol of symbols){try{const candles=await getCandles(String(symbol).toUpperCase(),timeframe);rows.push({symbol:String(symbol).toUpperCase(),...analyzeCandles(candles,{capital,riskPercent})});}catch(e){rows.push({symbol:String(symbol).toUpperCase(),error:e.message});}}
  res.json({timeframe,results:rows,generatedAt:new Date().toISOString()});
 }catch(e){res.status(e.status||500).json({error:e.message});}
});
app.use((err,_,res,__)=>(res.status(500).json({error:"Internal server error"})));
app.listen(port,()=>console.log(`NSE Swing Agent API listening on ${port}`));
