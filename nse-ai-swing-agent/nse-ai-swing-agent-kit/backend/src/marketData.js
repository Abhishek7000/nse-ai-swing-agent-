import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAngelOneAdapter } from "./angelOneAdapter.js";
import { InstrumentMaster } from "./instrumentMaster.js";
import { readAngelOneConfig, SmartApiAuth } from "./smartApiAuth.js";
import { FyersAuth, readFyersConfig } from "./fyersAuth.js";
import { createFyersAdapter, FyersInstruments } from "./fyersAdapter.js";
import { FyersStream } from "./fyersStream.js";

const currentDirectory = fileURLToPath(new URL(".", import.meta.url));
let auth;
let instruments;
let adapter;
let stream = null;
let fyersServices;
let fyersStream = null;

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
  if (!["angelone", "fyers"].includes(providerName)) return null;
  try {
    if (providerName === "angelone") return { name: providerName, ...getAngelOneServices(), stream };
    if (!fyersServices) {
      const fyersAuth = new FyersAuth({
        config: readFyersConfig(),
        onLogout: () => {
          fyersStream?.stop();
          fyersStream = null;
        },
      });
      const fyersInstruments = new FyersInstruments();
      fyersServices = {
        auth: fyersAuth,
        instruments: fyersInstruments,
        adapter: createFyersAdapter({ auth: fyersAuth, instruments: fyersInstruments }),
      };
    }
    return { name: providerName, ...fyersServices, stream: fyersStream };
  } catch (error) {
    return { name: providerName, auth: null, instruments: null, adapter: null, stream: null, error: error.message };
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
    lastUpdate: streamStatus?.lastUpdate || null,
    lastSuccessfulRequestAt: configured?.adapter?.getStatus()?.lastSuccessfulRequestAt || null,
    error: configured?.error || configured?.adapter?.getStatus()?.lastError || null,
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
    throw Object.assign(new Error(`${configured.name} is not authenticated. Authenticate the backend session first.`), {
      status: 503,
    });
  }
  return configured.adapter.getCandles(symbol, timeframe, options);
}

function getAngelOneServicesIfConfigured() {
  const provider = getConfiguredProvider();
  return provider?.name === "angelone" ? provider : null;
}

function setAngelOneStream(value) {
  stream = value;
}

function setFyersStream(value) {
  fyersStream = value;
}

export {
  getAngelOneServicesIfConfigured,
  getConfiguredProvider,
  getCandles,
  getMarketDataStatus,
  setAngelOneStream,
  setFyersStream,
};
