import { useEffect, useMemo, useState } from 'react';
import { Calculator, X } from 'lucide-react';
import { fmtInr } from '../utils/format';

export interface RiskCalculatorProps {
  title: string;
  sym: string;
  defaultEntry: number | null;
  defaultStop?: number | null;
  atr?: number | null;
  defaultMode?: 'equity' | 'fno';
  defaultLotSize?: number;
  isOption?: boolean;
  onClose?: () => void;
}

const STORAGE_KEY = 'marketlab_risk_prefs_v1';

// Standard NSE / BSE index F&O lot sizes (editable inside the calculator if exchange revises)
export const FNO_LOT_SIZES: Record<string, number> = {
  NIFTY: 75,
  BANKNIFTY: 30,
  FINNIFTY: 65,
  MIDCPNIFTY: 120,
  SENSEX: 20,
};

function loadSavedPrefs(): { capital: number; riskPct: number } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { capital: 100000, riskPct: 1 };
    const parsed = JSON.parse(raw);
    const capital = Number(parsed?.capital);
    const riskPct = Number(parsed?.riskPct);
    return {
      capital: Number.isFinite(capital) && capital >= 1000 ? capital : 100000,
      riskPct: Number.isFinite(riskPct) && riskPct > 0 && riskPct <= 25 ? riskPct : 1,
    };
  } catch {
    return { capital: 100000, riskPct: 1 };
  }
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function RiskCalculator({
  title,
  sym,
  defaultEntry,
  defaultStop,
  atr,
  defaultMode,
  defaultLotSize,
  isOption = false,
  onClose,
}: RiskCalculatorProps) {
  const saved = useMemo(() => loadSavedPrefs(), []);
  const inferredLot = defaultLotSize || FNO_LOT_SIZES[sym.toUpperCase()] || 1;
  const initialMode: 'equity' | 'fno' =
    defaultMode || (isOption || sym.toUpperCase() in FNO_LOT_SIZES ? 'fno' : 'equity');

  const [mode, setMode] = useState<'equity' | 'fno'>(initialMode);
  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY');
  const [capitalStr, setCapitalStr] = useState<string>(String(saved.capital));
  const [riskPctStr, setRiskPctStr] = useState<string>(String(saved.riskPct));
  const [lotSizeStr, setLotSizeStr] = useState<string>(String(inferredLot > 1 ? inferredLot : 25));

  const computeSmartStop = (entryVal: number, tradeSide: 'BUY' | 'SELL'): number => {
    if (defaultStop && defaultStop > 0) {
      if ((tradeSide === 'BUY' && defaultStop < entryVal) || (tradeSide === 'SELL' && defaultStop > entryVal)) {
        return r2(defaultStop);
      }
    }
    if (isOption) {
      return r2(Math.max(0.05, entryVal * (tradeSide === 'BUY' ? 0.75 : 1.25)));
    }
    if (atr && atr > 0) {
      const dist = atr * 1.5;
      return r2(Math.max(0.05, tradeSide === 'BUY' ? entryVal - dist : entryVal + dist));
    }
    return r2(Math.max(0.05, entryVal * (tradeSide === 'BUY' ? 0.98 : 1.02)));
  };

  const initialEntry = defaultEntry && defaultEntry > 0 ? r2(defaultEntry) : 0;
  const [entryStr, setEntryStr] = useState<string>(initialEntry > 0 ? String(initialEntry) : '');
  const [stopStr, setStopStr] = useState<string>(
    initialEntry > 0 ? String(computeSmartStop(initialEntry, 'BUY')) : ''
  );
  const [customTargetStr, setCustomTargetStr] = useState<string>('');

  // Persist default capital & risk % across sessions
  useEffect(() => {
    const capital = Number(capitalStr);
    const riskPct = Number(riskPctStr);
    if (Number.isFinite(capital) && capital >= 1000 && Number.isFinite(riskPct) && riskPct > 0 && riskPct <= 25) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ capital, riskPct }));
      } catch {
        // ignore storage quota errors
      }
    }
  }, [capitalStr, riskPctStr]);

  // Sync if underlying entry changes on initial async load
  useEffect(() => {
    if (!entryStr && defaultEntry && defaultEntry > 0) {
      const e = r2(defaultEntry);
      setEntryStr(String(e));
      setStopStr(String(computeSmartStop(e, side)));
    }
  }, [defaultEntry]);

  const applyStopPreset = (pctOrAtr: { kind: 'pct'; pct: number } | { kind: 'atr'; mult: number } | { kind: 'price'; price: number }) => {
    const entry = Number(entryStr);
    if (!Number.isFinite(entry) || entry <= 0) return;
    let nextStop = entry;
    if (pctOrAtr.kind === 'price') {
      nextStop = pctOrAtr.price;
    } else if (pctOrAtr.kind === 'atr' && atr && atr > 0) {
      nextStop = side === 'BUY' ? entry - atr * pctOrAtr.mult : entry + atr * pctOrAtr.mult;
    } else if (pctOrAtr.kind === 'pct') {
      nextStop = side === 'BUY' ? entry * (1 - pctOrAtr.pct / 100) : entry * (1 + pctOrAtr.pct / 100);
    }
    setStopStr(String(r2(Math.max(0.05, nextStop))));
  };

  const handleSideChange = (nextSide: 'BUY' | 'SELL') => {
    setSide(nextSide);
    const entry = Number(entryStr);
    if (Number.isFinite(entry) && entry > 0) {
      setStopStr(String(computeSmartStop(entry, nextSide)));
    }
  };

  const calc = useMemo(() => {
    const capital = Number(capitalStr);
    const riskPct = Number(riskPctStr);
    const entry = Number(entryStr);
    const stop = Number(stopStr);
    const lotSize = mode === 'fno' ? Math.max(1, Math.floor(Number(lotSizeStr) || 1)) : 1;
    const customTarget = Number(customTargetStr);

    if (
      !Number.isFinite(capital) ||
      capital <= 0 ||
      !Number.isFinite(riskPct) ||
      riskPct <= 0 ||
      !Number.isFinite(entry) ||
      entry <= 0 ||
      !Number.isFinite(stop) ||
      stop <= 0
    ) {
      return { valid: false as const, reason: 'Enter valid Capital, Risk %, Entry, and Stop-Loss.' };
    }

    const riskPerUnit = side === 'BUY' ? entry - stop : stop - entry;
    if (riskPerUnit <= 0) {
      return {
        valid: false as const,
        reason:
          side === 'BUY'
            ? 'For a BUY trade, Stop-Loss must be below Entry Price.'
            : 'For a SELL trade, Stop-Loss must be above Entry Price.',
      };
    }

    const maxRiskInr = (capital * riskPct) / 100;
    const stopPct = (riskPerUnit / entry) * 100;

    let qty = 0;
    let lots = 0;
    let capitalCapped = false;

    if (mode === 'equity') {
      const riskQty = Math.floor(maxRiskInr / riskPerUnit);
      const maxAffordableQty = Math.floor(capital / entry);
      if (riskQty > maxAffordableQty) {
        qty = maxAffordableQty;
        capitalCapped = true;
      } else {
        qty = riskQty;
      }
    } else {
      const riskPerLot = riskPerUnit * lotSize;
      const riskLots = Math.floor(maxRiskInr / riskPerLot);
      // For option buyers, cap lots by total capital available for premium
      if (isOption && side === 'BUY') {
        const affordableLots = Math.floor(capital / (entry * lotSize));
        if (riskLots > affordableLots) {
          lots = affordableLots;
          capitalCapped = true;
        } else {
          lots = riskLots;
        }
      } else {
        lots = riskLots;
      }
      qty = lots * lotSize;
    }

    const actualRiskInr = qty * riskPerUnit;
    const actualRiskPct = (actualRiskInr / capital) * 100;
    const positionValue = qty * entry;
    const capitalUsedPct = (positionValue / capital) * 100;

    const dir = side === 'BUY' ? 1 : -1;
    const targets = [1, 2, 3].map((mult) => {
      const price = r2(Math.max(0.05, entry + dir * riskPerUnit * mult));
      const movePct = ((price - entry) / entry) * 100 * dir;
      const profitInr = qty * riskPerUnit * mult;
      return { mult, price, movePct, profitInr };
    });

    let customReward: { price: number; rr: number; profitInr: number } | null = null;
    if (Number.isFinite(customTarget) && customTarget > 0) {
      const rewardPerUnit = (customTarget - entry) * dir;
      if (rewardPerUnit > 0) {
        customReward = {
          price: r2(customTarget),
          rr: r2(rewardPerUnit / riskPerUnit),
          profitInr: qty * rewardPerUnit,
        };
      }
    }

    return {
      valid: true as const,
      maxRiskInr,
      riskPerUnit: r2(riskPerUnit),
      stopPct: r2(stopPct),
      lotSize,
      lots,
      qty,
      capitalCapped,
      actualRiskInr,
      actualRiskPct: r2(actualRiskPct),
      positionValue,
      capitalUsedPct: r2(capitalUsedPct),
      targets,
      customReward,
    };
  }, [capitalStr, riskPctStr, entryStr, stopStr, lotSizeStr, customTargetStr, mode, side, isOption]);

  return (
    <div className="rounded-lg border border-[#c7d7f7] bg-white p-3.5 sm:p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
        <div className="flex items-center gap-2">
          <Calculator className="h-4 w-4 text-[#2563eb]" />
          <div>
            <h3 className="font-display text-lg font-bold leading-tight text-[#141a26]">
              Position Size &amp; Risk-Reward · {title}
            </h3>
            <p className="text-[11px] text-[#6b7385]">
              Calculates exact {mode === 'fno' ? 'F&O Lots' : 'Equity Shares'}, ₹ risk &amp; 1R / 2R / 3R targets
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Equity vs F&O Mode Toggle */}
          <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
            {(['equity', 'fno'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`min-h-[32px] rounded px-2.5 text-xs font-semibold ${
                  mode === m ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
                }`}
              >
                {m === 'equity' ? 'Equity' : 'F&O Lots'}
              </button>
            ))}
          </div>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close calculator"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[#6b7385] hover:bg-[#f1f3f7]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Inputs Grid */}
      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        {/* Side */}
        <div>
          <label className="block text-[10.5px] font-semibold text-[#6b7385]">Trade Side</label>
          <div className="mt-1 grid grid-cols-2 gap-1 rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
            {(['BUY', 'SELL'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => handleSideChange(s)}
                className={`min-h-[34px] rounded text-xs font-bold ${
                  side === s
                    ? s === 'BUY'
                      ? 'bg-[#1b8a4b] text-white'
                      : 'bg-[#c93348] text-white'
                    : 'text-[#525b6e]'
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        {/* Capital */}
        <div>
          <label className="block text-[10.5px] font-semibold text-[#6b7385]">Capital (₹)</label>
          <input
            type="number"
            min="1000"
            step="5000"
            value={capitalStr}
            onChange={(e) => setCapitalStr(e.target.value)}
            className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />
          <div className="mt-1 flex gap-1">
            {[
              [50000, '50K'],
              [100000, '1L'],
              [200000, '2L'],
              [500000, '5L'],
            ].map(([val, lbl]) => (
              <button
                key={lbl}
                type="button"
                onClick={() => setCapitalStr(String(val))}
                className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#2563eb] hover:text-[#141a26]"
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {/* Risk % */}
        <div>
          <label className="block text-[10.5px] font-semibold text-[#6b7385]">Risk per Trade (%)</label>
          <input
            type="number"
            min="0.1"
            max="25"
            step="0.25"
            value={riskPctStr}
            onChange={(e) => setRiskPctStr(e.target.value)}
            className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />
          <div className="mt-1 flex gap-1">
            {[0.5, 1, 1.5, 2].map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setRiskPctStr(String(p))}
                className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#2563eb] hover:text-[#141a26]"
              >
                {p}%
              </button>
            ))}
          </div>
        </div>

        {/* Entry Price */}
        <div>
          <label className="block text-[10.5px] font-semibold text-[#6b7385]">Entry Price (₹)</label>
          <input
            type="number"
            step="0.05"
            min="0.05"
            value={entryStr}
            onChange={(e) => setEntryStr(e.target.value)}
            placeholder="LTP"
            className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />
          {defaultEntry && defaultEntry > 0 && (
            <button
              type="button"
              onClick={() => setEntryStr(String(r2(defaultEntry)))}
              className="mt-1 font-mono text-[10px] font-semibold text-[#2563eb] hover:underline"
            >
              Use Live {fmtInr(defaultEntry)}
            </button>
          )}
        </div>

        {/* Stop-Loss */}
        <div>
          <label className="block text-[10.5px] font-semibold text-[#6b7385]">Stop-Loss (₹)</label>
          <input
            type="number"
            step="0.05"
            min="0.05"
            value={stopStr}
            onChange={(e) => setStopStr(e.target.value)}
            placeholder="SL ₹"
            className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#c93348] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />
          <div className="mt-1 flex flex-wrap gap-1">
            {isOption ? (
              [15, 25, 35].map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => applyStopPreset({ kind: 'pct', pct: p })}
                  className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#c93348]"
                >
                  {p}%
                </button>
              ))
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => applyStopPreset({ kind: 'pct', pct: 1 })}
                  className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#c93348]"
                >
                  1%
                </button>
                <button
                  type="button"
                  onClick={() => applyStopPreset({ kind: 'pct', pct: 2 })}
                  className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#c93348]"
                >
                  2%
                </button>
                {atr && atr > 0 && (
                  <button
                    type="button"
                    onClick={() => applyStopPreset({ kind: 'atr', mult: 1.5 })}
                    className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#c93348]"
                  >
                    1.5×ATR
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Lot Size (F&O) or Custom Target (Equity) */}
        {mode === 'fno' ? (
          <div>
            <label className="block text-[10.5px] font-semibold text-[#6b7385]">Lot Size (Qty/Lot)</label>
            <input
              type="number"
              min="1"
              step="1"
              value={lotSizeStr}
              onChange={(e) => setLotSizeStr(e.target.value)}
              className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
            />
            <div className="mt-1 flex gap-1">
              {[
                ['N', 75],
                ['BN', 30],
                ['FN', 65],
                ['SX', 20],
              ].map(([lbl, sz]) => (
                <button
                  key={lbl}
                  type="button"
                  onClick={() => setLotSizeStr(String(sz))}
                  className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e] hover:border-[#2563eb]"
                  title={`Set lot size ${sz}`}
                >
                  {lbl}:{sz}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div>
            <label className="block text-[10.5px] font-semibold text-[#6b7385]">Custom Target (₹)</label>
            <input
              type="number"
              step="0.05"
              min="0.05"
              value={customTargetStr}
              onChange={(e) => setCustomTargetStr(e.target.value)}
              placeholder="Optional"
              className="mt-1 min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#1b8a4b] focus:border-[#2563eb] focus:bg-white focus:outline-none"
            />
            <div className="mt-1 text-[10px] text-[#6b7385]">Auto 1R/2R/3R below</div>
          </div>
        )}
      </div>

      {/* Results Strip */}
      {!calc.valid ? (
        <div className="mt-3 rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs font-medium text-[#92400e]">
          {calc.reason}
        </div>
      ) : (
        <div className="mt-3 space-y-3 border-t border-[#eef1f5] pt-3">
          {/* Primary Outputs */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-md border border-[#b7e0c6] bg-[#f2f9f5] p-2.5">
              <div className="text-[10.5px] font-semibold text-[#17603a]">
                {mode === 'fno' ? 'RECOMMENDED LOTS' : 'RECOMMENDED QTY'}
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#141a26]">
                {mode === 'fno' ? `${calc.lots} ${calc.lots === 1 ? 'Lot' : 'Lots'}` : `${calc.qty.toLocaleString('en-IN')} Sh`}
              </div>
              <div className="font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                {mode === 'fno'
                  ? `${calc.qty.toLocaleString('en-IN')} total qty (${calc.lotSize}/lot)`
                  : calc.capitalCapped
                    ? 'Capped by cash capital'
                    : 'Within risk budget'}
              </div>
            </div>

            <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-2.5">
              <div className="text-[10.5px] font-semibold text-[#6b7385]">MAX RISK (SL HIT)</div>
              <div className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#c93348]">
                {fmtInr(calc.actualRiskInr)}
              </div>
              <div className="font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                {calc.actualRiskPct.toFixed(2)}% of capital (Budget {fmtInr(calc.maxRiskInr)})
              </div>
            </div>

            <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-2.5">
              <div className="text-[10.5px] font-semibold text-[#6b7385]">RISK PER UNIT</div>
              <div className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#141a26]">
                {fmtInr(calc.riskPerUnit)}
              </div>
              <div className="font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                {calc.stopPct.toFixed(2)}% away from Entry
              </div>
            </div>

            <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-2.5">
              <div className="text-[10.5px] font-semibold text-[#6b7385]">
                {isOption && side === 'BUY' ? 'PREMIUM REQUIRED' : 'POSITION VALUE'}
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#141a26]">
                {fmtInr(calc.positionValue)}
              </div>
              <div className="font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                {calc.capitalUsedPct.toFixed(1)}% of capital
              </div>
            </div>
          </div>

          {calc.qty === 0 && (
            <div className="rounded-md border border-[#f5c2c7] bg-[#fdf2f4] px-3 py-2 text-xs text-[#9b1c2c]">
              1 {mode === 'fno' ? `lot (${calc.lotSize} qty)` : 'share'} risks{' '}
              <strong>{fmtInr(calc.riskPerUnit * calc.lotSize)}</strong>, which exceeds your risk budget of{' '}
              <strong>{fmtInr(calc.maxRiskInr)}</strong>. Tighten your Stop-Loss or increase risk %.
            </div>
          )}

          {/* 1R / 2R / 3R Target Ladder */}
          <div className="grid grid-cols-3 gap-2">
            {calc.targets.map((t) => (
              <div key={t.mult} className="rounded-md border border-[#e5e9f0] bg-white px-2.5 py-2">
                <div className="flex items-center justify-between text-[10.5px] font-bold">
                  <span className="text-[#1b8a4b]">1:{t.mult} Target ({t.mult}R)</span>
                  <span className="font-mono text-[#6b7385] tabular-nums">+{t.movePct.toFixed(1)}%</span>
                </div>
                <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-[#141a26]">
                  {fmtInr(t.price)}
                </div>
                <div className="font-mono text-[11px] font-semibold text-[#1b8a4b] tabular-nums">
                  +{fmtInr(t.profitInr)}
                </div>
              </div>
            ))}
          </div>

          {calc.customReward && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#c7d7f7] bg-[#eff5ff] px-3 py-2 text-xs">
              <span className="font-semibold text-[#1d4ed8]">
                Custom Target {fmtInr(calc.customReward.price)} → Risk-Reward <strong>1 : {calc.customReward.rr}</strong>
              </span>
              <span className="font-mono font-bold text-[#1b8a4b] tabular-nums">
                Est. Profit +{fmtInr(calc.customReward.profitInr)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
