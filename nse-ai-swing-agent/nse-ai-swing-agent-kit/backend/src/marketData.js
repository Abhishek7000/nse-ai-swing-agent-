import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAngelOneAdapter } from "./angelOneAdapter.js";
import { InstrumentMaster } from "./instrumentMaster.js";
import { readAngelOneConfig, SmartApiAuth } from "./smartApiAuth.js";

const currentDirectory = fileURLToPath(new URL(".", import.meta.url));
let auth;
let instruments;
let adapter;
let stream = null;

function getAngelOneServices() {
  if (!auth) {
    auth = new SmartApiAuth({
      config: readAngelOneConfig(),
      onSessionExpired: () => {
        stream?.stop();
        stream = null;
      },
    });
    instruments = new InstrumentMaster({
      cachePath: join(currentDirectory, "../data/instrument-master.json"),
    });
    adapter = createAngelOneAdapter({ auth, instruments });
  }
  return { auth, instruments, adapter };
}

function getConfiguredProvider() {
  const providerName = process.env.MARKET_DATA_PROVIDER?.trim();
  if (providerName !== "angelone") return null;
  try {
    const services = getAngelOneServices();
    return { name: providerName, ...services, stream };
  } catch {
    return { name: providerName, auth: null, instruments: null, adapter: null, stream };
  }
}

function getMarketDataStatus() {
  const configured = getConfiguredProvider();
  const authStatus = configured?.auth?.getStatus();
  const streamStatus = configured?.stream?.getStatus();
  return {
    configured: Boolean(configured?.adapter && authStatus?.authenticated),
    provider: configured?.name || "unconfigured",
    providerConfigured: Boolean(configured?.adapter),
    authenticated: authStatus?.authenticated || false,
    sessionExpiresAt: authStatus?.expiresAt || null,
    websocket: streamStatus || { connected: false, status: "disconnected", lastUpdate: null },
  };
}

async function getCandles(symbol, timeframe, options) {
  const configured = getConfiguredProvider();
  if (!configured?.adapter) {
    throw Object.assign(
      new Error("No authorised market-data adapter is configured. Live scanning is disabled."),
      { status: 503 },
    );
  }
  if (!configured.auth.getStatus().authenticated) {
    throw Object.assign(new Error("Angel One is not authenticated. Authenticate the backend session first."), {
      status: 503,
    });
  }
  return configured.adapter.getCandles(symbol, timeframe, options);
}

function getAngelOneServicesIfConfigured() {
  return getConfiguredProvider();
}

function setAngelOneStream(value) {
  stream = value;
}

export {
  getAngelOneServicesIfConfigured,
  getCandles,
  getMarketDataStatus,
  setAngelOneStream,
};
