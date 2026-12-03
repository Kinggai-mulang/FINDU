import { drawProductTrace, type ProductTrace, type ProductDrawRequest } from './product-series-data';
import { DISPLAY_COLUMNS } from './decimate';

let traces: ProductTrace[] = [];
self.onmessage = ({ data: request }: MessageEvent<ProductDrawRequest>) => {
  if (request.traces) traces = request.traces;
  try {
    const selected = new Set(request.selected);
    const visible = traces.filter((t) => selected.has(t.id));
    const columns = Math.min(DISPLAY_COLUMNS, Math.max(64, Math.floor(40000 / Math.max(1, visible.length))));
    const drawings = visible.map((t) => drawProductTrace(t, request.all, request.range, columns));
    self.postMessage({ id: request.id, drawings }, { transfer: drawings.map((d) => d.data.buffer) });
  } catch (error) {
    self.postMessage({ id: request.id, error: String(error) });
  }
};
