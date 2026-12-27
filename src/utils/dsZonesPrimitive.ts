import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import type { DemandSupplyZone } from '../types/market';

interface RenderedZoneRect {
  x1: number;
  x2: number;
  yTop: number;
  yBottom: number;
  zone: DemandSupplyZone;
}

class DemandSupplyPaneRenderer implements IPrimitivePaneRenderer {
  private rects: RenderedZoneRect[];

  constructor(rects: RenderedZoneRect[]) {
    this.rects = rects;
  }

  draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]) {
    if (!this.rects.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;

      for (const r of this.rects) {
        const left = Math.max(0, Math.min(r.x1, width));
        const right = Math.max(left + 6, Math.min(r.x2, width));
        const top = Math.min(r.yTop, r.yBottom);
        const bottom = Math.max(r.yTop, r.yBottom);
        const h = Math.max(3, bottom - top);

        if (bottom < 0 || top > height) continue;

        const isDemand = r.zone.type === 'demand';
        const isFresh = r.zone.status === 'Fresh';
        const isInvalid = r.zone.status === 'Invalidated';

        const fillAlpha = isInvalid ? 0.04 : isFresh ? 0.16 : r.zone.status === 'Tested' ? 0.11 : 0.07;
        const borderAlpha = isInvalid ? 0.25 : isFresh ? 0.65 : 0.42;

        ctx.save();
        ctx.fillStyle = isDemand
          ? `rgba(27, 138, 75, ${fillAlpha})`
          : `rgba(220, 63, 84, ${fillAlpha})`;
        ctx.fillRect(left, top, right - left, h);

        ctx.strokeStyle = isDemand
          ? `rgba(27, 138, 75, ${borderAlpha})`
          : `rgba(220, 63, 84, ${borderAlpha})`;
        ctx.lineWidth = isFresh && r.zone.score >= 70 ? 1.5 : 1;
        if (isInvalid || r.zone.status === 'Mitigated') {
          ctx.setLineDash([4, 3]);
        }
        ctx.strokeRect(left, top, right - left, h);
        ctx.setLineDash([]);

        // Compact badge label on right-inner edge (only when box is wide enough)
        if (right - left >= 48) {
          const prefix = isDemand ? 'DEM' : 'SUP';
          const statusShort = isInvalid ? 'BRK' : r.zone.status === 'Mitigated' ? 'MIT' : r.zone.status === 'Tested' ? `${r.zone.retests}x` : 'Fresh';
          const label = `${prefix} ${r.zone.score} · ${statusShort}`;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(label).width;
          const labelX = Math.max(left + 4, right - tw - 8);
          const labelY = isDemand ? bottom - 4 : top + 11;
          const safeY = labelY < 11 ? top + 11 : labelY > height - 4 ? height - 4 : labelY;

          ctx.fillStyle = isDemand ? 'rgba(20, 92, 51, 0.9)' : 'rgba(166, 36, 54, 0.9)';
          if (h >= 14) {
            ctx.fillText(label, labelX, safeY);
          } else {
            ctx.fillText(label, labelX, isDemand ? bottom + 11 : Math.max(10, top - 3));
          }
        }
        ctx.restore();
      }
    });
  }
}

class DemandSupplyPaneView implements IPrimitivePaneView {
  private source: DemandSupplyZonesPrimitive;

  constructor(source: DemandSupplyZonesPrimitive) {
    this.source = source;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'bottom';
  }

  renderer(): IPrimitivePaneRenderer | null {
    const rects = this.source.computeRects();
    return rects.length ? new DemandSupplyPaneRenderer(rects) : null;
  }
}

export class DemandSupplyZonesPrimitive implements ISeriesPrimitive<Time> {
  private zones: DemandSupplyZone[];
  private chart: IChartApi | null = null;
  private series: ISeriesApi<'Candlestick'> | null = null;
  private requestUpdate: (() => void) | null = null;
  private paneView: DemandSupplyPaneView;
  private lastBarTime: number;

  constructor(zones: DemandSupplyZone[], lastBarTime: number) {
    this.zones = zones;
    this.lastBarTime = lastBarTime;
    this.paneView = new DemandSupplyPaneView(this);
  }

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart;
    this.series = param.series as ISeriesApi<'Candlestick'>;
    this.requestUpdate = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }

  setZones(zones: DemandSupplyZone[], lastBarTime: number) {
    this.zones = zones;
    this.lastBarTime = lastBarTime;
    this.requestUpdate?.();
  }

  updateAllViews() {
    // Coordinates are computed dynamically in paneView.renderer() for every pan/zoom frame
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.paneView];
  }

  computeRects(): RenderedZoneRect[] {
    if (!this.chart || !this.series || !this.zones.length) return [];
    const timeScale = this.chart.timeScale();
    const width = timeScale.width();
    const out: RenderedZoneRect[] = [];

    for (const z of this.zones) {
      const yTop = this.series.priceToCoordinate(z.type === 'demand' ? z.proximal : z.distal);
      const yBottom = this.series.priceToCoordinate(z.type === 'demand' ? z.distal : z.proximal);
      if (yTop === null || yBottom === null) continue;

      const rawX1 = timeScale.timeToCoordinate(z.t1 as UTCTimestamp);
      const rawEndTime = z.status === 'Invalidated' ? z.t2 : Math.max(z.t2, this.lastBarTime);
      const rawX2 = timeScale.timeToCoordinate(rawEndTime as UTCTimestamp);

      // If origin candle is scrolled off to the left, anchor left edge to 0
      const visibleRange = timeScale.getVisibleRange();
      let x1 = rawX1;
      if (x1 === null) {
        if (visibleRange && Number(visibleRange.from) > z.t1) {
          x1 = 0 as typeof rawX1;
        } else {
          continue;
        }
      }

      let x2 = rawX2;
      if (x2 === null) {
        if (visibleRange && Number(visibleRange.to) < rawEndTime) {
          x2 = width as typeof rawX2;
        } else {
          x2 = (z.status === 'Invalidated' ? Number(x1) + 40 : width) as typeof rawX2;
        }
      }

      if (Number(x2) < 0 || Number(x1) > width) continue;
      out.push({
        x1: Number(x1),
        x2: Number(x2),
        yTop: Number(yTop),
        yBottom: Number(yBottom),
        zone: z,
      });
    }

    return out;
  }
}
