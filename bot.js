const { ethers } = require("ethers");
const fs = require("fs");

// --- CONFIG ---
const RPC_URL = "https://mainnet.base.org";
const DRY_RUN = true;
const POLL_INTERVAL_MS = 20000; // 20s interval to respect free RPC rate limits
const LOG_FILE = "arb-hits.log";

// Tokens on Base Mainnet
const TOKENS = {
  USDC:  { addr: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", dec: 6 },
  WETH:  { addr: "0x4200000000000000000000000000000000000006", dec: 18 },
  cbBTC: { addr: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", dec: 8 },
};

// Quoter contracts on Base Mainnet
const UNI_QUOTER_V2   = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const SUSHI_QUOTER_V2 = "0xb1E835Dc2785b52265711e17fCCb0fd018226a6e";
const AERO_QUOTER     = "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0";

const BORROW_SIZES_USDC = [500, 1000, 2500, 5000];
const PAIRS = [
  { name: "WETH",  target: TOKENS.WETH.addr },
  { name: "cbBTC", target: TOKENS.cbBTC.addr },
];

// Uni/Sushi use fee tiers; Aerodrome Slipstream uses tickSpacing
const UNI_FEE_TIERS   = [100, 500, 3000];
const SUSHI_FEE_TIERS = [100, 500, 3000];
const AERO_TICK_SPACINGS = [1, 50, 100, 200];

const MIN_PROFIT_USDC = 0.50;

const V3_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
];

const AERO_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
];

const provider = new ethers.JsonRpcProvider(RPC_URL);
const uniQuoter   = new ethers.Contract(UNI_QUOTER_V2, V3_QUOTER_ABI, provider);
const sushiQuoter = new ethers.Contract(SUSHI_QUOTER_V2, V3_QUOTER_ABI, provider);
const aeroQuoter  = new ethers.Contract(AERO_QUOTER, AERO_QUOTER_ABI, provider);

let totalScans = 0;
let totalHits = 0;

async function quoteV3(quoter, tokenIn, tokenOut, amountIn, fee) {
  try {
    const res = await quoter.quoteExactInputSingle.staticCall({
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

const EST_GAS_UNITS = 350000n; // Balancer flash loan + 2 V3 swaps on Base

async function getGasCostUsd(ethPriceUsd = 3000) {
  try {
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice || 1000000n; // fallback 0.001 gwei
    const ethCost = Number(ethers.formatEther(gasPrice * EST_GAS_UNITS));
    return ethCost * ethPriceUsd;
  } catch {
    return 0.02; // conservative fallback in USD
  }
}

async function scan() {
  totalScans++;
  let blockNumber;
  try {
    blockNumber = await provider.getBlockNumber();
  } catch (err) {
    console.log(`[Error] Could not fetch block: ${err.shortMessage || err.message}`);
    return;
  }

  console.log(`\n[${new Date().toLocaleTimeString()}] Block #${blockNumber} (Scan #${totalScans} | Hits: ${totalHits})`);

  const gasCostUsd = await getGasCostUsd();
  console.log(`  [Gas] Est. flash-arb cost: ${gasCostUsd.toFixed(4)} (${EST_GAS_UNITS.toString()} gas)`);

  for (const pair of PAIRS) {
    let bestSpread = -Infinity;
    let bestLabel = "none";

    for (const size of BORROW_SIZES_USDC) {
      const amountIn = ethers.parseUnits(size.toString(), TOKENS.USDC.dec);

      // 1. Collect all valid BUY legs (USDC -> target)
      const buys = [];
      for (const fee of UNI_FEE_TIERS) {
        const out = await quoteV3(uniQuoter, TOKENS.USDC.addr, pair.target, amountIn, fee);
        if (out) buys.push({ dex: "Uni", tag: `${fee / 10000}%`, out });
      }
      for (const fee of SUSHI_FEE_TIERS) {
        const out = await quoteV3(sushiQuoter, TOKENS.USDC.addr, pair.target, amountIn, fee);
        if (out) buys.push({ dex: "Sushi", tag: `${fee / 10000}%`, out });
      }
      for (const ts of AERO_TICK_SPACINGS) {
        const out = await quoteAero(TOKENS.USDC.addr, pair.target, amountIn, ts);
        if (out) buys.push({ dex: "Aero", tag: `ts${ts}`, out });
      }

      // 2. Test SELL leg (target -> USDC) on every other DEX
      for (const buy of buys) {
        if (buy.dex !== "Uni") {
          for (const fee of UNI_FEE_TIERS) {
            const outUsdc = await quoteV3(uniQuoter, pair.target, TOKENS.USDC.addr, buy.out, fee);
            record(blockNumber, pair.name, size, buy, `Uni(${fee / 10000}%)`, outUsdc, amountIn);
          }
        }
        if (buy.dex !== "Sushi") {
          for (const fee of SUSHI_FEE_TIERS) {
            const outUsdc = await quoteV3(sushiQuoter, pair.target, TOKENS.USDC.addr, buy.out, fee);
            record(blockNumber, pair.name, size, buy, `Sushi(${fee / 10000}%)`, outUsdc, amountIn);
          }
        }
        if (buy.dex !== "Aero") {
          for (const ts of AERO_TICK_SPACINGS) {
            const outUsdc = await quoteAero(pair.target, TOKENS.USDC.addr, buy.out, ts);
            record(blockNumber, pair.name, size, buy, `Aero(ts${ts})`, outUsdc, amountIn);
          }
        }
      }
    }

    function record(block, pairName, size, buy, sellLabel, outUsdc, amountIn) {
      if (!outUsdc) return;
      const gross = Number(ethers.formatUnits(outUsdc - amountIn, 6));
      const net = gross - gasCostUsd;
      const label = `$${size} | ${buy.dex}(${buy.tag})->${sellLabel}`;
      if (net > bestSpread) {
        bestSpread = net;
        bestLabel = label;
      }
      if (net >= MIN_PROFIT_USDC) {
        totalHits++;
        const msg = `[PROFITABLE] Block #${block} | ${pairName} | ${label} | Gross: +${gross.toFixed(4)} | Gas: -${gasCostUsd.toFixed(4)} | Net: +${net.toFixed(4)}`;
        console.log(`  >>> ${msg}`);
        fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
      }
    }

    if (bestSpread > -Infinity) {
      console.log(`  [${pair.name}] Best: ${bestLabel} | Net: ${bestSpread >= 0 ? "+" : ""}$${bestSpread.toFixed(4)}`);
    } else {
      console.log(`  [${pair.name}] No valid quotes returned.`);
    }
  }
}

console.log(`Starting Base scanner (UniV3 + SushiV3 + Aerodrome Slipstream | DRY_RUN=${DRY_RUN})...`);
scan();
setInterval(scan, POLL_INTERVAL_MS);
