// The one setting: what a million context tokens cost, so the report can show money.
// There is no built-in default. Prices differ by model and plan, and a guessed price would
// put an invented amount of money on the page.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataRoot } from "./paths.mjs";
import { DEFAULT_MODELS } from "./router.mjs";

const configFile = (dataDir) => join(dataDir, "config.json");

function readConfig(dataDir) {
  try {
    return JSON.parse(readFileSync(configFile(dataDir), "utf8"));
  } catch {
    return {};
  }
}

/** Model mapping for simple / standard / complex tasks, with user overrides from config.json. */
export function readModels(dataDir = dataRoot()) {
  const custom = readConfig(dataDir).models;
  if (!custom || typeof custom !== "object") return { ...DEFAULT_MODELS };
  return {
    simple: typeof custom.simple === "string" && custom.simple ? custom.simple : DEFAULT_MODELS.simple,
    standard: typeof custom.standard === "string" && custom.standard ? custom.standard : DEFAULT_MODELS.standard,
    complex: typeof custom.complex === "string" && custom.complex ? custom.complex : DEFAULT_MODELS.complex,
  };
}

/** { perMillionTokens, currency }, or null when no price has been set. */
export function readPrice(dataDir = dataRoot()) {
  const { pricePerMillionTokens: amount, currency } = readConfig(dataDir);
  if (typeof amount !== "number" || !(amount >= 0)) return null;
  return { perMillionTokens: amount, currency: typeof currency === "string" ? currency : "USD" };
}

export function writePrice(perMillionTokens, currency = "USD", dataDir = dataRoot()) {
  if (!Number.isFinite(perMillionTokens) || perMillionTokens < 0) throw new Error("the price must be a number, 0 or more");
  try {
    new Intl.NumberFormat("en", { style: "currency", currency });
  } catch {
    throw new Error(`"${currency}" is not a currency code; use one like USD or CNY`);
  }
  mkdirSync(dataDir, { recursive: true });
  const config = { ...readConfig(dataDir), pricePerMillionTokens: perMillionTokens, currency: currency.toUpperCase() };
  writeFileSync(configFile(dataDir), JSON.stringify(config, null, 2) + "\n");
  return readPrice(dataDir);
}
