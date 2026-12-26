const { ethers } = require("ethers");
const fs = require("fs");

// --- CONFIG ---
// Free public Base WebSocket RPC (swap in your Alchemy / Chainstack WSS URL for lower latency)
const WSS_URL = process.env.BASE_WSS_URL || "wss://base-rpc.publicnode.com";
const LOG_FILE = "ws-hits.csv";

// Tokens on Base Mainnet
const TOKENS = {
  USDC:  { addr: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", dec: 6 },
  WETH:  { addr: "0x4200000000000000000000000000000000000006", dec: 18 },
  cbBTC: { addr: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", dec: 8 },
};

// Quoters (SushiV3 dropped — 0 wins across 576 scans)
const UNI_QUOTER_V2 = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const AERO_QUOTER   = "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0";

// Focused borrow ladder & winning fee tiers from 48h data
const BORROW_SIZES_USDC = [500, 1000, 2500, 5000];
const UNI_FEE_TIERS = [100, 500]; // 0.01% and 0.05% only
const AERO_TS = 100;              // ts100 only
const MIN_PROFIT_USDC = 0.25;     // Catch $0.25+ net-after-gas hits
const EST_GAS_UNITS = 350000n;
const THROTTLE_MS = 1000;         // Check at most once per second to respect free WSS limits

const PAIRS = [
  { name: "WETH",  target: TOKENS.WETH.addr },
  { name: "cbBTC", target: TOKENS.cbBTC.addr },
];

const V3_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
];
const AERO_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
];

if (!fs.existsSync(LOG_FILE)) {
  fs.writeFileSync(LOG_FILE, "Timestamp (UTC),Block,Pair,Size USDC,Route,Gross,Gas,Net\n");
}

let wsProvider;
let uniQuoter;
let aeroQuoter;
let isScanning = false;
let lastScanAt = 0;

async function quoteV3(tokenIn, tokenOut, amountIn, fee) {
  try {
    const res = await uniQuoter.quoteExactInputSingle.staticCall({
      tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0,
    });
    return res.amountOut;
  } catch {
    return null;
  }
}

async function quoteAero(tokenIn, tokenOut, amountIn, tickSpacing) {
  try {
    const res = await aeroQuoter.quoteExactInputSingle.staticCall({
      tokenIn, tokenOut, amountIn, tickSpacing, sqrtPriceLimitX96: 0,
    });
    return res.amountOut;
  } catch {
    return null;
  }
}

async function getGasCostUsd(ethPriceUsd = 3000) {
  try {
    const feeData = await wsProvider.getFeeData();
    const gasPrice = feeData.gasPrice || 1000000n;
    return Number(ethers.formatEther(gasPrice * EST_GAS_UNITS)) * ethPriceUsd;
  } catch {
    return 0.02;
  }
}

async function checkBlock(blockNumber) {
  const now = Date.now();
  if (isScanning || now - lastScanAt < THROTTLE_MS) return;
  isScanning = true;
  lastScanAt = now;

  try {
    const gasCostUsd = await getGasCostUsd();

    for (const pair of PAIRS) {
      let bestNet = -Infinity;
      let bestSummary = "";

      for (const size of BORROW_SIZES_USDC) {
        const amountIn = ethers.parseUnits(size.toString(), TOKENS.USDC.dec);

        // Fetch Buy legs in parallel (Aero ts100 + Uni 0.01% / 0.05%)
        const [aeroBuy, ...uniBuys] = await Promise.all([
          quoteAero(TOKENS.USDC.addr, pair.target, amountIn, AERO_TS),
          ...UNI_FEE_TIERS.map(fee => quoteV3(TOKENS.USDC.addr, pair.target, amountIn, fee)),
        ]);

        // Direction 1: Aero(ts100) -> Uni(0.01% / 0.05%)
        if (aeroBuy) {
          const uniSells = await Promise.all(
            UNI_FEE_TIERS.map(fee => quoteV3(pair.target, TOKENS.USDC.addr, aeroBuy, fee))
          );
          uniSells.forEach((outUsdc, i) => {
            if (!outUsdc) return;
            record(blockNumber, pair.name, size, `Aero(ts100)->Uni(${UNI_FEE_TIERS[i] / 10000}%)`, outUsdc, amountIn, gasCostUsd);
          });
        }

        // Direction 2: Uni(0.01% / 0.05%) -> Aero(ts100)
        const aeroSells = await Promise.all(
          uniBuys.map(out => out ? quoteAero(pair.target, TOKENS.USDC.addr, out, AERO_TS) : Promise.resolve(null))
        );
        aeroSells.forEach((outUsdc, i) => {
          if (!outUsdc) return;
          record(blockNumber, pair.name, size, `Uni(${UNI_FEE_TIERS[i] / 10000}%)->Aero(ts100)`, outUsdc, amountIn, gasCostUsd);
        });
      }

      function record(block, pairName, size, route, outUsdc, amountIn, gasUsd) {
        const gross = Number(ethers.formatUnits(outUsdc - amountIn, 6));
        const net = gross - gasUsd;
        if (net > bestNet) {
          bestNet = net;
          bestSummary = `$${size} ${route} Net:${net >= 0 ? "+" : ""}$${net.toFixed(4)}`;
        }
        if (net >= MIN_PROFIT_USDC) {
          const ts = new Date().toISOString();
          console.log(`>>> [HIT] Block #${block} | ${pairName} | $${size} | ${route} | Gross: +$${gross.toFixed(4)} | Gas: -$${gasUsd.toFixed(4)} | Net: +$${net.toFixed(4)}`);
          fs.appendFileSync(LOG_FILE, `${ts},${block},${pairName},${size},${route},${gross.toFixed(4)},${gasUsd.toFixed(4)},${net.toFixed(4)}\n`);
        }
      }

      process.stdout.write(`[#${blockNumber}] ${pair.name}: ${bestSummary} | `);
    }
    process.stdout.write(`Gas: $${gasCostUsd.toFixed(4)}\n`);
  } catch (err) {
    console.error(`[Error] Block #${blockNumber}:`, err.shortMessage || err.message);
  } finally {
    isScanning = false;
  }
}

function start() {
  console.log(`Connecting WebSocket to ${WSS_URL}...`);
  wsProvider = new ethers.WebSocketProvider(WSS_URL);
  uniQuoter = new ethers.Contract(UNI_QUOTER_V2, V3_QUOTER_ABI, wsProvider);
  aeroQuoter = new ethers.Contract(AERO_QUOTER, AERO_QUOTER_ABI, wsProvider);

  wsProvider.on("block", (blockNumber) => {
    checkBlock(blockNumber);
  });

  // Auto-reconnect on disconnect
  wsProvider.websocket.on("close", () => {
    console.log("WebSocket closed. Reconnecting in 3s...");
    setTimeout(start, 3000);
  });

  wsProvider.websocket.on("error", (err) => {
    console.error("WebSocket error:", err.message);
  });
}

start();
